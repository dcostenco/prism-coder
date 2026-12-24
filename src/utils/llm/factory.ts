/**
 * LLM Provider Factory (v5 — split text + embedding providers)
 * ─────────────────────────────────────────────────────────────────────────────
 * PURPOSE:
 *   Single point of resolution for the active LLMProvider.
 *   Composes a TEXT adapter and an EMBEDDING adapter independently, returning
 *   a single object that satisfies the LLMProvider interface. Consumers never
 *   know the difference — getLLMProvider() behavior is unchanged.
 *
 * SPLIT PROVIDER ARCHITECTURE:
 *   Two independent settings control text and embedding routing:
 *
 *   text_provider      — "gemini" (default) | "openai" | "anthropic"
 *   embedding_provider — "auto" (default)   | "gemini" | "openai" | "voyage" | "local"
 *
 *   When embedding_provider = "auto":
 *     * If text_provider is gemini or openai → use same provider for embeddings
 *     * If text_provider is anthropic → auto-fallback to gemini for embeddings
 *       (Anthropic has no native embedding API; set embedding_provider=voyage
 *        to use Voyage AI embeddings alongside Claude)
 *
 * EXAMPLE CONFIGURATIONS:
 *   text_provider=gemini,    embedding_provider=auto   → Gemini+Gemini (default)
 *   text_provider=openai,    embedding_provider=auto   → OpenAI+OpenAI
 *   text_provider=anthropic, embedding_provider=auto   → Claude+Gemini (auto-bridge)
 *   text_provider=anthropic, embedding_provider=voyage → Claude + Voyage AI embeddings
 *   text_provider=anthropic, embedding_provider=openai → Claude+Ollama (cost-optimized)
 *   text_provider=gemini,    embedding_provider=voyage → Gemini + Voyage AI embeddings
 *
 * SINGLETON + GRACEFUL DEGRADATION:
 *   Same as before — instance cached per process, errors fall back to Gemini.
 *   Provider switches require an MCP server restart.
 *
 * TESTING:
 *   _resetLLMProvider() clears the singleton for test injection.
 *
 * ADDING NEW PROVIDERS:
 *   1. Implement LLMProvider in src/utils/llm/adapters/<name>.ts
 *   2. Add a case to buildTextAdapter() and/or buildEmbeddingAdapter() below
 *   3. Add the option to the dashboard "AI Providers" tab
 */

import { getSettingSync } from "../../storage/configStorage.js";
import type { LLMProvider } from "./provider.js";
import { GeminiAdapter } from "./adapters/gemini.js";
import { OpenAIAdapter } from "./adapters/openai.js";
import { AnthropicAdapter } from "./adapters/anthropic.js";
import { VoyageAdapter } from "./adapters/voyage.js"; // clean-room rewrite
import { LocalEmbeddingAdapter } from "./adapters/local.js";
import { DisabledTextAdapter } from "./adapters/disabledText.js";
import { TracingLLMProvider } from "./adapters/traced.js";
import { sanitizeForLog } from "../logger.js";
import { SynaluxEmbeddingAdapter } from "./adapters/synalux.js";
import { activeStorageBackend } from "../../storage/index.js";
import { PRISM_FORCE_LOCAL, PRISM_STRICT_LOCAL_MODE } from "../../config.js";

// Module-level singleton — one composed provider per MCP server process.
let providerInstance: LLMProvider | null = null;
let embeddingInstance: {
  backend: string;
  provider: Pick<LLMProvider, "generateEmbedding">;
} | null = null;

// ─── Adapter Builders ─────────────────────────────────────────────────────────
// Separated from getLLMProvider() so they can be called independently for the
// text and embedding halves of the composite provider.

function buildTextAdapter(type: string): LLMProvider {
  switch (type) {
    case "anthropic": return new AnthropicAdapter();
    case "openai":    return new OpenAIAdapter();
    case "none":      return new DisabledTextAdapter();
    case "gemini":
    default:          return new GeminiAdapter();
  }
}

function buildEmbeddingAdapter(type: string): LLMProvider {
  // Note: "anthropic" is intentionally absent from this switch.
  // Anthropic has no embedding API, so it can never be an embedding provider.
  // The factory resolves "auto" away from "anthropic" before calling this.
  // Anthropic users: set embedding_provider=voyage to use Voyage AI.
  switch (type) {
    case "openai": return new OpenAIAdapter();
    case "voyage": return new VoyageAdapter(); // clean-room adapter
    case "local":  return new LocalEmbeddingAdapter();
    case "gemini":
    default:       return new GeminiAdapter();
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Resolution precedence for provider settings:
 *
 *   1. Env var (PRISM_TEXT_PROVIDER, PRISM_EMBEDDING_PROVIDER)
 *      — wins everything; the OSS / self-host story.
 *      Set this in the shell (or the MCP server's env) and you don't
 *      need a dashboard at all. Examples:
 *          export PRISM_TEXT_PROVIDER=openai
 *          export PRISM_EMBEDDING_PROVIDER=voyage
 *   2. Dashboard setting (system_settings table via getSettingSync).
 *   3. Hard-coded default ("gemini" for text, "auto" for embedding).
 *
 * Trim + lowercase the env value and treat empty / whitespace-only as
 * "unset" so a user with `PRISM_TEXT_PROVIDER=` exported gets the
 * dashboard / default path instead of a confusing "no such provider".
 */
function resolveProviderSetting(envKey: string, settingKey: string, defaultValue: string): string {
  const fromEnv = process.env[envKey]?.trim().toLowerCase();
  if (fromEnv) return fromEnv;
  return getSettingSync(settingKey, defaultValue);
}

/** The configured provider as one object: text and image generation need the verified safety policy, as prism_infer does (the S3 route
 *  contract); embeddings generate nothing and stay available. */
function underSafetyPolicy(text: LLMProvider, embed: LLMProvider): LLMProvider {
  const requireSafety = async () => (await import("../inferencePolicy.js")).requireMandatoryPolicies();
  const composed: LLMProvider = {
    generateText: async (...args: Parameters<LLMProvider["generateText"]>) => { await requireSafety(); return text.generateText(...args); },
    generateEmbedding: embed.generateEmbedding.bind(embed),
  };
  if (text.generateImageDescription) {
    const describe = text.generateImageDescription.bind(text);
    composed.generateImageDescription = async (...args: Parameters<typeof describe>) => { await requireSafety(); return describe(...args); };
  }
  return composed;
}

/**
 * Returns the singleton LLM provider, initializing it on first call.
 *
 * The returned object composes two independent adapters:
 *   - generateText()      → text adapter (text_provider setting)
 *   - generateEmbedding() → embedding adapter (embedding_provider setting)
 *
 * Consumers see no difference — the interface is identical to before.
 *
 * Configuration sources (in precedence order): see resolveProviderSetting().
 */
export function getLLMProvider(): LLMProvider {
  // Fast path: return cached composite instance
  if (providerInstance) return providerInstance;

  // ── Resolve text provider ─────────────────────────────────────────────
  const textType = resolveProviderSetting("PRISM_TEXT_PROVIDER", "text_provider", "gemini");

  if (PRISM_FORCE_LOCAL || PRISM_STRICT_LOCAL_MODE) {
    const textDisabled = new DisabledTextAdapter();
    providerInstance = new TracingLLMProvider({
      async generateText(prompt, system, options) {
        if (textType === "none") return textDisabled.generateText(prompt, system);
        if (options?.model) throw new Error("Explicit text model overrides are unavailable in local-only mode.");
        if (options?.json) {
          system = [system, "Return only valid JSON."].filter(Boolean).join("\n\n");
        }
        const { inferText } = await import("../../tools/prismInferHandler.js");
        const text = await inferText(prompt, {
          system,
          maxTokens: options?.maxOutputTokens,
          localOnly: true,
          ...(options?.requireCompleteResponse ? { callerHandlesFallback: true } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        if (!text) throw new Error("No local text model produced an answer.");
        if (options?.json) JSON.parse(text);
        return text;
      },
      async generateEmbedding(text) {
        return getEmbeddingProvider().generateEmbedding(text);
      },
    }, "prism-local");
    return providerInstance;
  }

  // ── Resolve embedding provider ────────────────────────────────────────
  let embedType = resolveProviderSetting("PRISM_EMBEDDING_PROVIDER", "embedding_provider", "auto");

  if (embedType === "auto") {
    // Anthropic has no embedding API — auto-bridge to Gemini.
    // For all other text providers, use the same provider for embeddings.
    embedType = textType === "anthropic" ? "gemini" : textType;

    if (textType === "anthropic") {
      console.error(  // never stdout: that is the channel of the MCP protocol
        "[LLMFactory] text_provider=anthropic with embedding_provider=auto: " +
        "routing embeddings to GeminiAdapter (Anthropic has no native embedding API). " +
        "To use Voyage AI embeddings, set embedding_provider=voyage in the dashboard. " +
        "Alternatively, set embedding_provider=openai for Ollama/OpenAI."
      );
    }
  }

  try {
    const textAdapter  = buildTextAdapter(textType);
    const embedAdapter = buildEmbeddingAdapter(embedType);

    // Compose into a single LLMProvider-compatible object.
    // Methods are bound to their respective adapter instances so `this`
    // resolves correctly inside the adapter methods.
    const composed = underSafetyPolicy(textAdapter, embedAdapter);


    // ── v4.6.0: Wrap with OTel tracing decorator ─────────────────────────
    // TracingLLMProvider is a zero-overhead no-op when otel_enabled=false.
    // The text provider name is used as the primary span attribute label.
    providerInstance = new TracingLLMProvider(composed, textType);

    if (textType !== embedType) {
      console.error(
        `[LLMFactory] Split provider: text=${sanitizeForLog(textType)}, embedding=${sanitizeForLog(embedType)}`
      );
    }
  } catch (err) {
    // Init failure (e.g. missing API key) → fall back to full Gemini provider.
    // A crash here would silently kill the MCP server.
    // Only the text provider falls back: embeddings keep the independently resolved provider (a saved local or BYO choice, or the
    // managed one), so a text adapter that failed never moves memory into another vector space.
    console.error(
      `[LLMFactory] Failed to initialise providers (text=${sanitizeForLog(textType)}, embed=${sanitizeForLog(embedType)}): ${sanitizeForLog(err instanceof Error ? err.message : String(err))}. ` +
      `Falling back to GeminiAdapter for text; embeddings keep their own provider.`
    );
    let fallback: LLMProvider;
    try { fallback = new GeminiAdapter({ savedKey: false }); }
    catch { throw err; }   // no key for it either: the first error names the real cause
    const embeddings = { generateEmbedding: (...args: Parameters<LLMProvider["generateEmbedding"]>) => getEmbeddingProvider().generateEmbedding(...args) } as LLMProvider;
    providerInstance = new TracingLLMProvider(underSafetyPolicy(fallback, embeddings), "gemini");
  }

  return providerInstance;
}

/**
 * Resolve embeddings without constructing an unrelated text/vision provider.
 *
 * Synalux storage keeps Gemini's existing semantic-similarity vector space but
 * moves the provider credential, entitlement check, and metering to Portal.
 * Every explicitly selected non-Gemini provider remains local/direct; silently
 * substituting a different 768-dimensional vector space would corrupt search.
 */
export function getEmbeddingProvider(): Pick<LLMProvider, "generateEmbedding"> {
  const backend = activeStorageBackend;
  if (embeddingInstance?.backend === backend) return embeddingInstance.provider;

  const textType = resolveProviderSetting("PRISM_TEXT_PROVIDER", "text_provider", "gemini");
  let embedType = resolveProviderSetting("PRISM_EMBEDDING_PROVIDER", "embedding_provider", "auto");
  if (embedType === "auto") {
    embedType = textType === "anthropic" ? "gemini" : textType;
  }

  if (PRISM_FORCE_LOCAL && embedType !== "local") {
    throw new Error("Forced local memory requires the Local embedding provider. Select it in Mind Palace settings.");
  }

  // Use the initialized store. The requested backend can differ after an
  // account change or a local override and cannot authorize transmitting text.
  const useSynalux = backend === "synalux" && embedType === "gemini";
  const adapter = useSynalux
    ? new SynaluxEmbeddingAdapter()
    : buildEmbeddingAdapter(embedType);
  const providerName = useSynalux ? "synalux" : embedType;

  const provider = new TracingLLMProvider(adapter, providerName);
  embeddingInstance = { backend, provider };
  return provider;
}

/**
 * Reset the cached singleton.
 * ONLY for unit tests — never call in production code.
 */
export function _resetLLMProvider(): void {
  providerInstance = null;
  embeddingInstance = null;
}

export function _setLLMProviderForTest(mock: LLMProvider): void {
  providerInstance = mock;
  embeddingInstance = { backend: activeStorageBackend, provider: mock };
}
