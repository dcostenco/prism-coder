/**
 * LLM Provider Factory — Split Provider Tests (v4.5 Voyage AI + v9.5 LocalEmbeddingAdapter)
 *
 * Validates the factory's text_provider + embedding_provider composition logic
 * without making real API calls. Uses _resetLLMProvider() between tests.
 *
 * v4.4 Split Architecture:
 *   text_provider      → governs generateText()
 *   embedding_provider → governs generateEmbedding() ("auto" follows text_provider,
 *                        except anthropic→auto routes embeddings to Gemini)
 *
 * v4.5 Voyage AI:
 *   embedding_provider=voyage → uses VoyageAdapter (Anthropic-recommended pairing)
 *
 * v9.5 Local Embeddings:
 *   embedding_provider=local → uses LocalEmbeddingAdapter (no API key required)
 *   text_provider=none       → uses DisabledTextAdapter (local-only setup)
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { _resetLLMProvider, getEmbeddingProvider, getLLMProvider } from "../../src/utils/llm/factory.js";
import { GeminiAdapter } from "../../src/utils/llm/adapters/gemini.js";
import { OpenAIAdapter } from "../../src/utils/llm/adapters/openai.js";
import { AnthropicAdapter } from "../../src/utils/llm/adapters/anthropic.js";
import { VoyageAdapter } from "../../src/utils/llm/adapters/voyage.js";
import { LocalEmbeddingAdapter } from "../../src/utils/llm/adapters/local.js";
import { DisabledTextAdapter } from "../../src/utils/llm/adapters/disabledText.js";
import { SynaluxEmbeddingAdapter } from "../../src/utils/llm/adapters/synalux.js";

const storageState = vi.hoisted(() => ({ activeStorageBackend: "local" }));
const mockInferText = vi.hoisted(() => vi.fn());
vi.mock("../../src/tools/prismInferHandler.js", () => ({ inferText: mockInferText }));
vi.mock("../../src/storage/index.js", () => storageState);
vi.mock("../../src/utils/llm/adapters/synalux.js", () => ({
  SynaluxEmbeddingAdapter: vi.fn(function (this: any) {
    this.generateEmbedding = vi.fn().mockResolvedValue([1]);
  }),
}));

// ─── Mocks ────────────────────────────────────────────────────────────────────
// We mock getSettingSync so tests don't need a real SQLite DB.
vi.mock("../../src/storage/configStorage.js", () => ({
  getSettingSync: vi.fn((key: string, defaultValue?: string) => defaultValue ?? ""),
}));

// Vitest requires constructor-style mocks (not arrow fns) for `new Class()`.
vi.mock("../../src/utils/llm/adapters/gemini.js", () => ({
  GeminiAdapter: vi.fn(function (this: any) {
    this.generateText = vi.fn();
    this.generateEmbedding = vi.fn();
  }),
}));

vi.mock("../../src/utils/llm/adapters/openai.js", () => ({
  OpenAIAdapter: vi.fn(function (this: any) {
    this.generateText = vi.fn();
    this.generateEmbedding = vi.fn();
  }),
}));

vi.mock("../../src/utils/llm/adapters/anthropic.js", () => ({
  AnthropicAdapter: vi.fn(function (this: any) {
    this.generateText = vi.fn();
    // generateEmbedding intentionally throws in the real adapter;
    // the mock just omits it to test the routing, not the error behavior.
    this.generateEmbedding = vi.fn().mockRejectedValue(
      new Error("Anthropic does not support embeddings")
    );
  }),
}));

vi.mock("../../src/utils/llm/adapters/voyage.js", () => ({
  VoyageAdapter: vi.fn(function (this: any) {
    this.generateEmbedding = vi.fn();
    // generateText intentionally throws in the real adapter;
    // the mock omits it to test routing logic, not the error behavior.
    this.generateText = vi.fn().mockRejectedValue(
      new Error("Voyage AI does not support text generation")
    );
  }),
}));

vi.mock("../../src/utils/llm/adapters/local.js", () => ({
  LocalEmbeddingAdapter: vi.fn(function (this: any) {
    this.generateEmbedding = vi.fn();
    this.generateText = vi.fn().mockRejectedValue(
      new Error("LocalEmbeddingAdapter does not support text generation")
    );
    this.loadPromise = Promise.resolve();
  }),
}));

vi.mock("../../src/utils/llm/adapters/disabledText.js", () => ({
  DisabledTextAdapter: vi.fn(function (this: any) {
    this.generateText = vi.fn().mockRejectedValue(
      new Error("Text generation is not available")
    );
    this.generateEmbedding = vi.fn().mockRejectedValue(
      new Error("[DisabledTextAdapter] Embedding is handled by a separate adapter")
    );
  }),
}));

import { getSettingSync } from "../../src/storage/configStorage.js";
const mockGetSettingSync = vi.mocked(getSettingSync);
const mockVoyageAdapter = vi.mocked(VoyageAdapter);
const mockLocalEmbeddingAdapter = vi.mocked(LocalEmbeddingAdapter);
const mockDisabledTextAdapter = vi.mocked(DisabledTextAdapter);

// Helper: mock both text_provider and embedding_provider together
function mockProviders(text: string, embedding = "auto", extras: Record<string, string> = {}) {
  mockGetSettingSync.mockImplementation((key: string, def?: string) => {
    if (key === "text_provider") return text;
    if (key === "embedding_provider") return embedding;
    return extras[key] ?? def ?? "";
  });
}

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe("LLM Provider Factory — Split Architecture", () => {
  beforeEach(() => {
    _resetLLMProvider();
    vi.clearAllMocks();
    storageState.activeStorageBackend = "local";
  });

  it("routes Synalux Gemini-space embeddings without constructing a local Google client", async () => {
    storageState.activeStorageBackend = "synalux";
    mockProviders("gemini");

    const provider = getEmbeddingProvider();

    await expect(provider.generateEmbedding("pos")).resolves.toEqual([1]);
    expect(SynaluxEmbeddingAdapter).toHaveBeenCalledOnce();
    expect(GeminiAdapter).not.toHaveBeenCalled();
  });

  it.each(["openai", "voyage", "local"])(
    "keeps an explicit %s embedding provider independent from every text adapter",
    (embeddingType) => {
      storageState.activeStorageBackend = "synalux";
      mockProviders("gemini", embeddingType);

      const provider = getEmbeddingProvider();
      const selected = {
        openai: OpenAIAdapter,
        voyage: VoyageAdapter,
        local: LocalEmbeddingAdapter,
      }[embeddingType as "openai" | "voyage" | "local"];

      expect(provider.generateEmbedding).toBeTypeOf("function");
      expect(selected).toHaveBeenCalledOnce();
      expect(getEmbeddingProvider()).toBe(provider);
      expect(selected).toHaveBeenCalledOnce();
      expect(SynaluxEmbeddingAdapter).not.toHaveBeenCalled();
      expect(GeminiAdapter).not.toHaveBeenCalled();
      expect(AnthropicAdapter).not.toHaveBeenCalled();
      expect(DisabledTextAdapter).not.toHaveBeenCalled();
    },
  );

  it("does not replace a failed explicit embedding provider with Gemini", () => {
    storageState.activeStorageBackend = "synalux";
    mockProviders("none", "openai");
    vi.mocked(OpenAIAdapter).mockImplementationOnce(function () {
      throw new Error("Missing explicit OpenAI embedding credential");
    });

    expect(() => getEmbeddingProvider()).toThrow("Missing explicit OpenAI embedding credential");
    expect(GeminiAdapter).not.toHaveBeenCalled();
    expect(DisabledTextAdapter).not.toHaveBeenCalled();
  });

  // ── Default behavior ──────────────────────────────────────────────────────

  it("defaults to Gemini+Gemini when no settings are configured", () => {
    // Both settings return their defaults ("gemini" and "auto")
    mockGetSettingSync.mockImplementation((_k, def) => def ?? "");
    const provider = getLLMProvider();
    // Factory creates two GeminiAdapter instances: one for text, one for embeddings
    expect(GeminiAdapter).toHaveBeenCalledTimes(2);
    expect(OpenAIAdapter).not.toHaveBeenCalled();
    expect(AnthropicAdapter).not.toHaveBeenCalled();
    expect(provider).toBeDefined();
    expect(typeof provider.generateText).toBe("function");
    expect(typeof provider.generateEmbedding).toBe("function");
  });

  // ── Matched providers ─────────────────────────────────────────────────────

  it("Gemini + auto → both methods use GeminiAdapter", () => {
    mockProviders("gemini", "auto");
    getLLMProvider();
    // Two GeminiAdapter instances: one for text, one for embeddings
    expect(GeminiAdapter).toHaveBeenCalledTimes(2);
    expect(OpenAIAdapter).not.toHaveBeenCalled();
  });

  it("OpenAI + auto → both methods use OpenAIAdapter", () => {
    mockProviders("openai", "auto", { openai_api_key: "sk-test", openai_base_url: "https://api.openai.com/v1" });
    getLLMProvider();
    // Two OpenAIAdapter instances: one for text, one for embeddings
    expect(OpenAIAdapter).toHaveBeenCalledTimes(2);
    expect(GeminiAdapter).not.toHaveBeenCalled();
  });

  // ── Anthropic split (auto-bridge) ─────────────────────────────────────────

  it("Anthropic + auto → AnthropicAdapter for text, GeminiAdapter for embeddings", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("anthropic", "auto", { anthropic_api_key: "sk-ant-test" });
    getLLMProvider();
    expect(AnthropicAdapter).toHaveBeenCalledOnce(); // text
    expect(GeminiAdapter).toHaveBeenCalledOnce();    // embedding fallback
    expect(OpenAIAdapter).not.toHaveBeenCalled();
    // Should log the auto-bridge info message
    expect(noteSpy).toHaveBeenCalledWith(expect.stringContaining("routing embeddings to GeminiAdapter"));
    noteSpy.mockRestore();
  });

  // ── Explicit split provider ───────────────────────────────────────────────

  it("Anthropic text + OpenAI embeddings → AnthropicAdapter + OpenAIAdapter", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("anthropic", "openai", {
      anthropic_api_key: "sk-ant-test",
      openai_base_url: "http://localhost:11434/v1", // Ollama
    });
    getLLMProvider();
    expect(AnthropicAdapter).toHaveBeenCalledOnce(); // text
    expect(OpenAIAdapter).toHaveBeenCalledOnce();    // embedding
    expect(GeminiAdapter).not.toHaveBeenCalled();
    // Should log the split info message
    expect(noteSpy).toHaveBeenCalledWith(expect.stringContaining("Split provider: text=anthropic, embedding=openai"));
    noteSpy.mockRestore();
  });

  it("Gemini text + explicit OpenAI embeddings → split adapter", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("gemini", "openai", { openai_base_url: "http://localhost:11434/v1" });
    getLLMProvider();
    expect(GeminiAdapter).toHaveBeenCalledOnce();  // text
    expect(OpenAIAdapter).toHaveBeenCalledOnce();  // embedding
    expect(noteSpy).toHaveBeenCalledWith(expect.stringContaining("Split provider: text=gemini, embedding=openai"));
    noteSpy.mockRestore();
  });

  it.each(["gemini", "openai", "anthropic"].flatMap(text => ["auto", "gemini", "openai", "voyage"].map(embedding => [text, embedding])))(
    "%s text + %s embeddings: nothing goes to stdout, the channel of the MCP protocol", (text, embedding) => {
      const stdout = (["log", "info", "debug"] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
      const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockProviders(text, embedding, { anthropic_api_key: "sk-ant-test", openai_api_key: "sk-test", voyage_api_key: "pa-test" });
      getLLMProvider();
      const written = stdout.flatMap(spy => spy.mock.calls);
      for (const spy of [...stdout, noteSpy]) spy.mockRestore();
      expect(written).toEqual([]);
    });

  // ── Voyage AI embedding provider ─────────────────────────────────────────

  it("Anthropic text + Voyage embeddings → AnthropicAdapter + VoyageAdapter", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("anthropic", "voyage", {
      anthropic_api_key: "sk-ant-test",
      voyage_api_key: "pa-test",
    });
    getLLMProvider();
    expect(AnthropicAdapter).toHaveBeenCalledOnce(); // text
    expect(mockVoyageAdapter).toHaveBeenCalledOnce(); // embedding
    expect(GeminiAdapter).not.toHaveBeenCalled();
    expect(OpenAIAdapter).not.toHaveBeenCalled();
    expect(noteSpy).toHaveBeenCalledWith(
      expect.stringContaining("Split provider: text=anthropic, embedding=voyage")
    );
    noteSpy.mockRestore();
  });

  it("Gemini text + Voyage embeddings → GeminiAdapter + VoyageAdapter", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("gemini", "voyage", { voyage_api_key: "pa-test" });
    getLLMProvider();
    expect(GeminiAdapter).toHaveBeenCalledOnce();     // text
    expect(mockVoyageAdapter).toHaveBeenCalledOnce(); // embedding
    expect(OpenAIAdapter).not.toHaveBeenCalled();
    expect(noteSpy).toHaveBeenCalledWith(
      expect.stringContaining("Split provider: text=gemini, embedding=voyage")
    );
    noteSpy.mockRestore();
  });

  it("Anthropic + auto auto-bridge message mentions Voyage as recommended option", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("anthropic", "auto", { anthropic_api_key: "sk-ant-test" });
    getLLMProvider();
    expect(noteSpy).toHaveBeenCalledWith(
      expect.stringContaining("embedding_provider=voyage")
    );
    noteSpy.mockRestore();
  });

  // ── Local embedding provider ──────────────────────────────────────────────

  it("embedding_provider=local → LocalEmbeddingAdapter for embeddings", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("gemini", "local");
    getLLMProvider();
    expect(mockLocalEmbeddingAdapter).toHaveBeenCalledOnce();
    expect(GeminiAdapter).toHaveBeenCalledOnce(); // text only
    expect(noteSpy).toHaveBeenCalledWith(
      expect.stringContaining("Split provider: text=gemini, embedding=local")
    );
    noteSpy.mockRestore();
  });

  it("text_provider=none, embedding_provider=local → DisabledTextAdapter + LocalEmbeddingAdapter", () => {
    const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProviders("none", "local");
    getLLMProvider();
    expect(mockDisabledTextAdapter).toHaveBeenCalledOnce();
    expect(mockLocalEmbeddingAdapter).toHaveBeenCalledOnce();
    expect(GeminiAdapter).not.toHaveBeenCalled();
    noteSpy.mockRestore();
  });

  // ── Singleton ─────────────────────────────────────────────────────────────

  it("returns the same singleton on repeated calls", () => {
    mockProviders("gemini");
    const a = getLLMProvider();
    const b = getLLMProvider();
    expect(a).toBe(b);
    expect(GeminiAdapter).toHaveBeenCalledTimes(2); // two inits (text + embed), but only once total across both getLLMProvider() calls
  });

  // ── Graceful fallback ─────────────────────────────────────────────────────

  it("falls back to Gemini for text only when the text adapter throws on init", () => {
    mockProviders("openai", "auto", { openai_api_key: "" }); // missing key
    vi.mocked(OpenAIAdapter).mockImplementationOnce(() => {
      throw new Error("Missing API key");
    });

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = getLLMProvider();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("Falling back to GeminiAdapter for text; embeddings keep their own provider"));
    expect(GeminiAdapter).toHaveBeenCalledOnce();
    expect(provider).toBeDefined();
    consoleSpy.mockRestore();
  });

  it("a saved local embedding choice survives a text adapter that fails to start (local first)", async () => {
    mockProviders("openai", "local", { openai_api_key: "" });
    vi.mocked(OpenAIAdapter).mockImplementationOnce(() => { throw new Error("Missing API key"); });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = getLLMProvider();
    mockLocalEmbeddingAdapter.mockClear();
    const SENTINEL = [0.125, -0.5, 0.75];
    mockLocalEmbeddingAdapter.mockImplementationOnce(function (this: any) {
      this.generateEmbedding = vi.fn().mockResolvedValue(SENTINEL);
      this.loadPromise = Promise.resolve();
    } as any);
    expect(await provider.generateEmbedding("some memory")).toEqual(SENTINEL);
    expect(mockLocalEmbeddingAdapter).toHaveBeenCalled();
    const gemini = vi.mocked(GeminiAdapter).mock.instances.at(-1) as unknown as { generateEmbedding: ReturnType<typeof vi.fn> };
    expect(gemini.generateEmbedding).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  // ── Reset ─────────────────────────────────────────────────────────────────

  it("_resetLLMProvider() forces re-initialisation on next call", () => {
    mockProviders("gemini");
    getLLMProvider();
    _resetLLMProvider();
    getLLMProvider();
    // Each call creates 2 GeminiAdapters (text + embed) ⇒ 4 total across two inits
    expect(GeminiAdapter).toHaveBeenCalledTimes(4);
  });

  // ── Env-var overrides (CUSTOMER_FEEDBACK § #9) ───────────────────────────
  //
  // Self-host story: a user installs prism-mcp-server, exports
  //   PRISM_TEXT_PROVIDER=openai
  //   PRISM_EMBEDDING_PROVIDER=voyage
  // and runs. No dashboard required. The env var beats whatever the
  // dashboard says — useful for OSS / containerized deploys where
  // env injection is the natural config path.
  //
  // These tests pin the precedence rules so a future refactor can't
  // silently drop env-var support.

  describe("env-var overrides", () => {
    const ORIGINAL_ENV = process.env;
    beforeEach(() => {
      process.env = { ...ORIGINAL_ENV };
      delete process.env.PRISM_TEXT_PROVIDER;
      delete process.env.PRISM_EMBEDDING_PROVIDER;
    });

    it("PRISM_TEXT_PROVIDER beats dashboard setting", () => {
      // Dashboard says gemini; env says openai → env wins.
      mockProviders("gemini", "auto");
      process.env.PRISM_TEXT_PROVIDER = "openai";
      getLLMProvider();
      expect(OpenAIAdapter).toHaveBeenCalled();
    });

    it("PRISM_EMBEDDING_PROVIDER beats dashboard setting", () => {
      mockProviders("gemini", "gemini");
      process.env.PRISM_EMBEDDING_PROVIDER = "voyage";
      getLLMProvider();
      expect(mockVoyageAdapter).toHaveBeenCalled();
    });

    it("env value is lowercased + trimmed before matching", () => {
      // 'OpenAI ' (mixed case + trailing space) should still resolve
      // to the openai adapter — small thing that prevents a frustrating
      // "why doesn't my env var work" debugging session.
      mockProviders("gemini", "auto");
      process.env.PRISM_TEXT_PROVIDER = "  OpenAI ";
      getLLMProvider();
      expect(OpenAIAdapter).toHaveBeenCalled();
    });

    it("empty / whitespace-only env value falls back to dashboard setting", () => {
      // PRISM_TEXT_PROVIDER='' (or '   ') is treated as unset, NOT as
      // "use the empty-string provider" (which would fall to default
      // gemini, but only by accident). We want explicit "no env set"
      // semantics so users with stale shells don't get unexpected behavior.
      mockProviders("anthropic", "auto", { anthropic_api_key: "sk-ant-test" });
      process.env.PRISM_TEXT_PROVIDER = "   ";
      const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      getLLMProvider();
      expect(AnthropicAdapter).toHaveBeenCalled();
      noteSpy.mockRestore();
    });

    it("both env vars together compose split providers", () => {
      mockProviders("gemini", "auto");
      process.env.PRISM_TEXT_PROVIDER = "anthropic";
      process.env.PRISM_EMBEDDING_PROVIDER = "voyage";
      const noteSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      getLLMProvider();
      expect(AnthropicAdapter).toHaveBeenCalled();
      expect(mockVoyageAdapter).toHaveBeenCalled();
      // Should log the split-provider info line
      expect(noteSpy).toHaveBeenCalledWith(expect.stringContaining("Split provider: text=anthropic"));
      noteSpy.mockRestore();
    });

    it("PRISM_TEXT_PROVIDER unset → dashboard wins", () => {
      mockProviders("openai", "auto", { openai_api_key: "sk-test" });
      // Env not set
      getLLMProvider();
      expect(OpenAIAdapter).toHaveBeenCalled();
    });
  });
});

describe('local-first release assertions', () => {
  it('routes a forced local generic provider through Prism without a remote vision adapter', async () => {
    vi.clearAllMocks();
    vi.stubEnv('PRISM_FORCE_LOCAL', 'true');
    mockProviders('gemini');
    mockInferText.mockResolvedValueOnce('local summary');
    try {
      vi.resetModules();
      const factory = await import('../../src/utils/llm/factory.js');
      const provider = factory.getLLMProvider();
      await expect(provider.generateText('synthetic local note', 'system', { maxOutputTokens: 256 })).resolves.toEqual('local summary');
      expect(mockInferText).toHaveBeenCalledWith('synthetic local note', {
        system: 'system', maxTokens: 256, localOnly: true,
      });
      mockInferText.mockResolvedValueOnce(null);
      await expect(provider.generateText('synthetic local note')).rejects.toThrow('No local text model produced an answer.');
      expect(provider.generateImageDescription).toBeUndefined();
      expect(GeminiAdapter).not.toHaveBeenCalled();
      expect(OpenAIAdapter).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('does not send local memory to the configured Portal when force local won', async () => {
    _resetLLMProvider();
    vi.clearAllMocks();
    storageState.activeStorageBackend = 'local';
    vi.stubEnv('PRISM_STORAGE', 'synalux');
    vi.stubEnv('PRISM_FORCE_LOCAL', 'true');
    mockProviders('gemini');
    try {
      vi.resetModules();
      const factory = await import('../../src/utils/llm/factory.js');
      expect(() => factory.getEmbeddingProvider()).toThrow('Forced local memory requires the Local embedding provider');
      expect(SynaluxEmbeddingAdapter).not.toHaveBeenCalled();
      expect(GeminiAdapter).not.toHaveBeenCalled();
      mockProviders('none', 'local');
      expect(factory.getEmbeddingProvider().generateEmbedding).toBeTypeOf('function');
      expect(LocalEmbeddingAdapter).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });

  it('resolves embeddings again when a signed-out local backend replaces Portal', async () => {
    _resetLLMProvider();
    vi.clearAllMocks();
    storageState.activeStorageBackend = 'synalux';
    mockProviders('gemini');
    const previous = getEmbeddingProvider();
    await expect(previous.generateEmbedding('synthetic shared note')).resolves.toEqual([1]);
    storageState.activeStorageBackend = 'local';
    mockProviders('none', 'local');
    expect(getEmbeddingProvider()).not.toBe(previous);
    expect(LocalEmbeddingAdapter).toHaveBeenCalledOnce();
  });
});
