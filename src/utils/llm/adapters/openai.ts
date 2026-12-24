/**
 * OpenAI Adapter (v4.5)
 * ─────────────────────────────────────────────────────────────────────────────
 * PURPOSE:
 *   Implements LLMProvider using the official `openai` Node.js SDK.
 *   A single adapter that covers FOUR deployment scenarios:
 *
 *   1. Cloud OpenAI (default)
 *      apiKey  = OPENAI_API_KEY env var or dashboard setting
 *      baseURL = https://api.openai.com/v1  (default)
 *      Models: the defaults in config/local-defaults.json (text.openai, embedding.openai)
 *
 *   2. Ollama (local, open-source)
 *      apiKey  = (not needed — leave blank)
 *      baseURL = http://localhost:11434/v1
 *      Models: any model you've pulled (e.g. llama3.2, nomic-embed-text)
 *
 *   3. LM Studio (local GUI)
 *      apiKey  = (not needed — leave blank)
 *      baseURL = http://localhost:1234/v1
 *
 *   4. vLLM / custom OpenAI-compatible server
 *      apiKey  = (server-specific)
 *      baseURL = http://<host>:<port>/v1
 *
 * EMBEDDING DIMENSION PARITY (768 dims):
 *   Prism's SQLite (sqlite-vec) and Supabase (pgvector) schemas define
 *   embedding columns as EXACTLY 768 dimensions. This was chosen to match
 *   Gemini's native output size. All adapters MUST return 768-dim vectors.
 *
 *   OpenAI solution: text-embedding-3-* models support the `dimensions`
 *   parameter via Matryoshka Representation Learning (MRL), which produces
 *   a shorter but still high-quality vector. text-embedding-3-small at 768
 *   dims outperforms text-embedding-ada-002 at its native 1536 dims.
 *
 *   WARNING for local models (Ollama / LM Studio):
 *   Many locally-served models do NOT support the `dimensions` parameter.
 *   We log a warning but do NOT throw — the error will surface at the DB
 *   write boundary, which is the right place to enforce the constraint.
 *   Choose a local embedding model that natively outputs 768 dims
 *   (e.g. nomic-embed-text = 768, mxbai-embed-large = 1024 — avoid latter).
 *
 * CONFIG KEYS (Prism dashboard "AI Providers" tab OR environment variables):
 *   openai_api_key         — API key (empty = localhost/Ollama mode)
 *   openai_base_url        — Base URL (default: https://api.openai.com/v1)
 *   openai_model           — Chat model (default: config/local-defaults.json text.openai)
 *   openai_embedding_model — Embedding model (default: config/local-defaults.json embedding.openai)
 */

import OpenAI from "openai";
import { getSettingSync } from "../../../storage/configStorage.js";
import { debugLog } from "../../logger.js";
import { redactUrl } from "../../redactUrl.js";
import { explainMissingModel, THINKING_ROOM, type LLMProvider, type TextGenerationOptions } from "../provider.js";
import { localDefaults } from "../../localDefaults.js";

// ─── Constants ────────────────────────────────────────────────────────────────

// Must match Prism's DB schema (sqlite-vec and pgvector column sizes).
// Changing this requires a DB migration — do not adjust casually.
const EMBEDDING_DIMS = 768;

// text-embedding-3-small has an 8191-token context window.
// We use a conservative character-based cap to avoid needing a tokenizer.
// 8000 chars ≈ 1500-2000 tokens for typical session summaries.
const MAX_EMBEDDING_CHARS = 8000;

export class OpenAIAdapter implements LLMProvider {
  // The OpenAI SDK client — stateful, holds the API key + base URL.
  // One instance per factory singleton = one instance per MCP server process.
  private client: OpenAI;
  private openAIItself: boolean;
  private local: boolean;
  private providerName: string;   // for messages: "OpenAI", else the server's host

  constructor({ localOnly = false } = {}) {
    // Priority: dashboard setting → environment variable → empty string.
    // This lets users configure keys via the dashboard without touching .env.
    let baseURL = getSettingSync("openai_base_url", "").trim() || "https://api.openai.com/v1";
    const endpoint = new URL(baseURL);
    const isLocal = ["http:", "https:"].includes(endpoint.protocol)
      && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
    this.openAIItself = endpoint.protocol === "https:" && /(^|\.)api\.openai\.com$/.test(endpoint.hostname);
    // For OpenAI an emptied key field means the environment's key. Somebody who emptied it for another server wants no key there.
    const environmentKey = process.env.OPENAI_API_KEY ?? "";
    const savedKey = getSettingSync("openai_api_key", environmentKey);
    const apiKey = this.openAIItself ? savedKey.trim() || environmentKey : savedKey;
    this.local = isLocal;
    this.providerName = this.openAIItself ? "OpenAI" : endpoint.host;
    if (localOnly && (!isLocal || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)) {
      throw new Error("Local-only model overrides require a loopback endpoint.");
    }
    // Older versions could save a name and a password in the address. No request can carry them: it goes to the chosen server without.
    if (endpoint.username || endpoint.password) {
      endpoint.username = endpoint.password = "";
      baseURL = endpoint.href;
    }

    // Fail construction if no key AND we're pointing at a real API endpoint.
    // The factory will catch this and fall back to GeminiAdapter gracefully.
    if (!apiKey && !isLocal) {
      throw new Error(
        "OpenAI API key is not set and base URL is not a local endpoint. " +
        "Set OPENAI_API_KEY or configure a local base URL (e.g. http://localhost:11434/v1)."
      );
    }

    this.client = new OpenAI({
      // Ollama requires a non-empty string for apiKey even though it ignores it.
      // "ollama" is the conventional placeholder in the Ollama docs.
      apiKey:  apiKey || "ollama",
      baseURL,
      ...(localOnly ? { fetch: (input, init) => globalThis.fetch(input, { ...init, redirect: "error" }) } : {}),
    });

    debugLog(`[OpenAIAdapter] Initialized — baseURL=${redactUrl(baseURL)}, keyless=${!apiKey}`);
  }

  // OpenAI's current models refuse max_tokens and count reasoning in the limit; other servers know max_tokens.
  // The packaged default is such a model, also when a gateway leads to it. A server on this computer has models of its own.
  private limit(model: string, tokens: number) {
    return this.openAIItself || (!this.local && model === localDefaults().text.openai)
      ? { max_completion_tokens: tokens + THINKING_ROOM } : { max_tokens: tokens };
  }

  private missing(model: string) {
    return (error: unknown): never => { throw explainMissingModel(error, this.providerName, model); };
  }

  // ─── Text Generation ─────────────────────────────────────────────────────

  async generateText(prompt: string, systemInstruction?: string, options?: TextGenerationOptions): Promise<string> {
    // Read model at call time (not constructor) so the user can hot-swap
    // the model setting without restarting the server.
    const model = options?.model || getSettingSync("openai_model", "").trim() || localDefaults().text.openai;

    // Build message array: optional system message first, then user prompt.
    // This maps cleanly to Gemini's systemInstruction + user prompt pattern.
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    if (systemInstruction) {
      messages.push({ role: "system", content: systemInstruction });
    }
    messages.push({ role: "user", content: prompt });

    debugLog(`[OpenAIAdapter] generateText — model=${model}, messages=${messages.length}`);

    const request = { model, messages, ...(options?.json ? { response_format: { type: "json_object" as const } } : {}),
      ...(options?.maxOutputTokens ? this.limit(model, options.maxOutputTokens) : {}) };
    const response = await (options?.signal
      ? this.client.chat.completions.create(request, { signal: options.signal })
      : this.client.chat.completions.create(request)).catch(this.missing(model));

    const choice = response.choices[0];
    if (options?.requireCompleteResponse && (choice?.finish_reason !== "stop" || choice.message?.refusal != null)) {
      throw new Error("[OpenAIAdapter] Text generation did not complete.");
    }
    // choices[0] is always the primary completion. ?? "" returns empty string
    // on null content (e.g. if the model returned a function call instead).
    return choice?.message?.content ?? "";
  }

  // ─── Embedding Generation ────────────────────────────────────────────────

  private static _embeddingCache = new Map<string, { embedding: number[]; ts: number }>();
  private static _inflight = new Map<string, Promise<number[]>>();
  private static readonly EMBED_CACHE_MAX = 256;
  private static readonly EMBED_CACHE_TTL_MS = 5 * 60 * 1000;

  async generateEmbedding(text: string): Promise<number[]> {
    // Guard: empty input produces a degenerate embedding — fail loudly.
    if (!text || !text.trim()) {
      throw new Error("Cannot generate embedding for empty text.");
    }

    const trimmedText = text.trim();
    const model = getSettingSync("openai_embedding_model", "").trim() || localDefaults().embedding.openai;
    const cacheKey = `${model}|${trimmedText.substring(0, 500)}|L${trimmedText.length}`;
    const entry = OpenAIAdapter._embeddingCache.get(cacheKey);
    if (entry && Date.now() - entry.ts < OpenAIAdapter.EMBED_CACHE_TTL_MS) {
      debugLog(`[OpenAIAdapter] Embedding cache HIT`);
      // Move to tail for LRU on read
      OpenAIAdapter._embeddingCache.delete(cacheKey);
      OpenAIAdapter._embeddingCache.set(cacheKey, entry);
      return entry.embedding;
    }

    // In-flight dedup
    const inflight = OpenAIAdapter._inflight.get(cacheKey);
    if (inflight) {
      debugLog(`[OpenAIAdapter] Embedding in-flight dedup HIT`);
      return inflight;
    }

    const promise = this._generateEmbeddingImpl(trimmedText, cacheKey, model);
    OpenAIAdapter._inflight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      OpenAIAdapter._inflight.delete(cacheKey);
    }
  }

  private async _generateEmbeddingImpl(inputTextRaw: string, cacheKey: string, model: string): Promise<number[]> {

    // ── Truncation Guard ───────────────────────────────────────────────────
    // text-embedding-3-small accepts up to 8191 tokens.
    // We apply the same preventive truncation as GeminiAdapter so behavior
    // is consistent regardless of which provider is active.
    let inputText = inputTextRaw;
    if (inputText.length > MAX_EMBEDDING_CHARS) {
      debugLog(
        `[OpenAIAdapter] Embedding input truncated from ${inputText.length}` +
        ` to ~${MAX_EMBEDDING_CHARS} chars (word-safe)`
      );
      // Hard cut, then snap back to last word boundary (avoids mid-word splits)
      inputText = inputText.substring(0, MAX_EMBEDDING_CHARS);
      const lastSpace = inputText.lastIndexOf(" ");
      if (lastSpace > 0) inputText = inputText.substring(0, lastSpace);
    }

    debugLog(`[OpenAIAdapter] generateEmbedding — model=${model}, dims=${EMBEDDING_DIMS}`);

    const response = await this.client.embeddings.create({
      model,
      input: inputText,
      // `dimensions` triggers Matryoshka truncation — produces a 768-dim vector
      // without the full 1536-dim generation + local truncation overhead.
      // ONLY works with text-embedding-3-* models. ada-002 ignores this field.
      dimensions: EMBEDDING_DIMS,
      // Without it the library asks for base64 and unpacks the answer unchecked. A server that sends plain
      // numbers whatever is asked then becomes a wrong vector of 192 values.
      encoding_format: "float",
    }).catch(this.missing(model));

    const embedding = response.data[0]?.embedding;

    // Hard check: null/empty response means the API returned nothing useful.
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error(`[OpenAIAdapter] Embedding response is empty for model "${model}"`);
    }

    // ── Dimension Warning (soft — not a hard throw) ────────────────────────
    // Why soft? Local models (Ollama) may ignore `dimensions` and return their
    // native size. A hard throw here would make Ollama completely unusable.
    // The mismatch will be caught at the DB write boundary (pgvector/sqlite-vec
    // will reject mismatched vector sizes with a clear error message).
    if (embedding.length !== EMBEDDING_DIMS) {
      console.warn(
        `[OpenAIAdapter] Embedding dimension mismatch: expected ${EMBEDDING_DIMS}, ` +
        `got ${embedding.length}. ` +
        `If using a local model, use one that natively outputs ${EMBEDDING_DIMS} dims ` +
        `or supports the Matryoshka 'dimensions' parameter.`
      );
    }

    OpenAIAdapter._embeddingCache.delete(cacheKey);
    if (OpenAIAdapter._embeddingCache.size >= OpenAIAdapter.EMBED_CACHE_MAX) {
      const oldest = OpenAIAdapter._embeddingCache.keys().next().value;
      if (oldest !== undefined) OpenAIAdapter._embeddingCache.delete(oldest);
    }
    OpenAIAdapter._embeddingCache.set(cacheKey, { embedding, ts: Date.now() });
    return embedding;
  }

  // ─── Image Description (VLM) ─────────────────────────────────────────────

  /**
   * Describe an image via the OpenAI Chat Completions vision API.
   * Uses the chat model (the configured default) since OpenAI embeds vision
   * into their chat API rather than a separate endpoint.
   * Works with any OpenAI-compatible server that supports vision
   * (Ollama with llava, LM Studio with vision models, etc.).
   */
  async generateImageDescription(
    imageBase64: string,
    mimeType: string,
    context?: string,
  ): Promise<string> {
    const model = getSettingSync("openai_model", "").trim() || localDefaults().text.openai;
    const prompt = context
      ? `Describe this image in rich detail for a developer knowledge base. User context: "${context}"`
      : "Describe this image in rich detail for a developer knowledge base. Include: UI elements, visible text, architectural components, and key observations.";

    const response = await this.client.chat.completions.create({
      model,
      ...this.limit(model, 1024),
      messages: [{
        role: "user",
        content: [
          {
            type: "image_url",
            // OpenAI vision requires the data-URI prefix
            image_url: { url: `data:${mimeType};base64,${imageBase64}` },
          },
          { type: "text", text: prompt },
        ],
      }],
    }).catch(this.missing(model));

    return response.choices[0]?.message?.content ?? "";
  }
}
