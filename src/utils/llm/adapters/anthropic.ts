/**
 * Anthropic Adapter (v4.5)
 * ─────────────────────────────────────────────────────────────────────────────
 * PURPOSE:
 *   Implements LLMProvider using Anthropic's official @anthropic-ai/sdk.
 *   Covers the Claude models of the Messages API.
 *
 * EMBEDDING LIMITATION:
 *   Anthropic does NOT offer a native text embedding API.
 *   Their official recommendation is Voyage AI's embedding models.
 *   `generateEmbedding()` throws an explicit, actionable error rather than
 *   silently returning garbage — the factory's auto-resolution logic means
 *   this should never be called in practice (see factory.ts).
 *
 * VLM CAPABILITY:
 *   Claude models support vision natively via the Messages API `image`
 *   content block. This adapter implements
 *   `generateImageDescription` (5MB base64 payload limit enforced in
 *   imageCaptioner.ts before the API call reaches this adapter).
 *
 * FACTORY RESOLUTION:
 *   When `text_provider = "anthropic"` and `embedding_provider = "auto"`,
 *   the factory automatically routes embeddings to the Gemini adapter.
 *   Users who want explicit control set `embedding_provider = "gemini"` or
 *   `embedding_provider = "openai"` in the Mind Palace dashboard.
 *
 * CONFIG KEYS (Prism dashboard "AI Providers" tab):
 *   anthropic_api_key  — Required. Claude API key (sk-ant-...)
 *   anthropic_model    — Chat model (default: config/local-defaults.json text.anthropic)
 */

import Anthropic from "@anthropic-ai/sdk";
import { getSettingSync } from "../../../storage/configStorage.js";
import { debugLog } from "../../logger.js";
import { explainMissingModel, THINKING_ROOM, type LLMProvider, type TextGenerationOptions } from "../provider.js";
import { localDefaults } from "../../localDefaults.js";

// ─── Constants ────────────────────────────────────────────────────────────────

let _maxTokens: number | null = null;

// An empty saved value or variable counts as not set: a dashboard field can be cleared.
function getDefaultModel(): string {
  return getSettingSync("anthropic_model", "").trim() || process.env.PRISM_ANTHROPIC_MODEL || localDefaults().text.anthropic;
}

function getMaxTokens(): number {
  if (!_maxTokens) _maxTokens = parseInt(getSettingSync("anthropic_max_tokens", process.env.PRISM_ANTHROPIC_MAX_TOKENS ?? "16000"), 10);
  return _maxTokens;
}

// Asked for in words: current models refuse a forced tool.
const JSON_ONLY = "Reply with exactly one JSON object, with no text around it and no code fence.";

/** A thinking model puts other blocks before the text, so every text block counts, wherever it stands. */
const textOf = (response: Anthropic.Message): string =>
  response.content.map(block => block.type === "text" ? block.text : "").join("");

/** The JSON object in the answer, from the first brace to the last: a sentence or a code fence may stand around it. */
function jsonObjectText(answer: string): string | null {
  const text = answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1);
  try {
    JSON.parse(text);
    return text;
  } catch {
    return null;
  }
}

const missing = (model: string) => (error: unknown): never => { throw explainMissingModel(error, "Anthropic", model); };

export class AnthropicAdapter implements LLMProvider {
  private client: Anthropic;

  constructor() {
    const apiKey = getSettingSync("anthropic_api_key", "").trim() || process.env.ANTHROPIC_API_KEY || "";

    if (!apiKey) {
      throw new Error(
        "AnthropicAdapter requires an API key. " +
        "Set ANTHROPIC_API_KEY or configure it in the Mind Palace dashboard."
      );
    }

    // With a set timeout the SDK sends every request: without one it refuses some names by their limit, unsent.
    this.client = new Anthropic({ apiKey, timeout: 600_000 });
    debugLog("[AnthropicAdapter] Initialized");
  }

  // ─── Text Generation ─────────────────────────────────────────────────────

  async generateText(prompt: string, systemInstruction?: string, options?: TextGenerationOptions): Promise<string> {
    const model = options?.model || getDefaultModel();

    debugLog(`[AnthropicAdapter] generateText — model=${model}`);

    // Anthropic's Messages API uses system as a top-level field (not a message role).
    // This maps cleanly to LLMProvider's systemInstruction parameter.
    const system = [systemInstruction, options?.json ? JSON_ONLY : ""].filter(Boolean).join("\n\n");
    const request: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: options?.maxOutputTokens ? options.maxOutputTokens + THINKING_ROOM : getMaxTokens(),
      ...(system ? { system } : {}),
      messages: [{ role: "user", content: prompt }],
    };
    const response = await (options?.signal
      ? this.client.messages.create(request, { signal: options.signal })
      : this.client.messages.create(request)).catch(missing(model));

    if (options?.requireCompleteResponse && response.stop_reason !== "end_turn" && response.stop_reason !== "stop_sequence") {
      throw new Error("[AnthropicAdapter] Text generation did not complete.");
    }

    const text = textOf(response);
    const stopped = `stop reason: ${response.stop_reason}${response.stop_reason === "refusal" ? ", the model declined the request" : ""}`;
    if (options?.json) {
      const object = jsonObjectText(text);
      if (!object) throw new Error(`[AnthropicAdapter] Structured response missing: not a JSON object (${stopped}).`);
      return object;
    }
    if (!text) throw new Error(`[AnthropicAdapter] The answer has no text (${stopped}).`);
    return text;
  }

  // ─── Embedding Generation (Not Supported) ────────────────────────────────

  async generateEmbedding(_text: string): Promise<number[]> {
    // This method should never be reached in normal operation:
    //   - factory.ts auto-resolves embedding_provider away from "anthropic"
    //   - The dashboard UI warns users if they select anthropic + auto
    //
    // If a user somehow bypasses the factory (e.g. by constructing this class
    // directly in a test), they get a clear, actionable error rather than a
    // silent zero-vector or crash.
    throw new Error(
      "AnthropicAdapter does not support text embeddings. " +
      "Anthropic has no native embedding API. " +
      "Their official recommendation is Voyage AI's embedding models. " +
      "In the Mind Palace dashboard, set 'Embedding Provider' to: " +
      "'voyage' (Anthropic-recommended, set VOYAGE_API_KEY), " +
      "'openai' (OpenAI cloud or a local Ollama embedding model), " +
      "or 'gemini' (Google AI, set GOOGLE_API_KEY)."
    );
  }

  // ─── Image Description (VLM) ─────────────────────────────────────────────

  /**
   * Describe an image using the Anthropic Messages API vision capability.
   * Claude models accept `image` content blocks with a
   * base64 `source`. imageCaptioner.ts enforces the 5MB payload limit before
   * this method is ever called.
   */
  async generateImageDescription(
    imageBase64: string,
    mimeType: string,
    context?: string,
  ): Promise<string> {
    const model = getDefaultModel();
    const prompt = context
      ? `Describe this image in rich detail for a developer knowledge base. User context: "${context}"`
      : "Describe this image in rich detail for a developer knowledge base. Include: UI elements, visible text, architectural components, and key observations.";

    debugLog(`[AnthropicAdapter] generateImageDescription — model=${model}`);

    const response = await this.client.messages.create({
      model,
      max_tokens: 1024 + THINKING_ROOM,
      messages: [{
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              // Anthropic requires the media_type to be a specific union type;
              // cast to `any` since mimeType is validated to be a supported
              // image format by imageCaptioner.ts before reaching here.
              media_type: mimeType as any,
              data: imageBase64,
            },
          },
          { type: "text", text: prompt },
        ],
      }],
    }).catch(missing(model));

    return textOf(response);
  }
}
