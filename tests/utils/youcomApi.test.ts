/**
 * @file youcomApi.test.ts
 * @purpose Unit-test suite for the You.com Search API client (performYouComSearch)
 *
 * Tests cover:
 *   1. Request shape — POST to ydc-index.io/v1/search with X-API-Key header
 *   2. Response parsing — { web: [...], news: [...] }
 *   3. HTTP-error, invalid-JSON and API-error paths
 *   4. News fallback when web results are empty
 *   5. No results path
 *   6. Missing API key
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// We need to mock fetch at the global level since youcomApi uses it directly.
const mockFetch = vi.fn();

// Save original fetch to restore after
const originalFetch = globalThis.fetch;

// Mock config module — must include all exports used by the tested module
// (youcomApi imports config for YDC_API_KEY; logger imports PRISM_DEBUG_LOGGING)
vi.mock("../../src/config.js", () => ({
  YDC_API_KEY: "test-api-key-12345",
  PRISM_DEBUG_LOGGING: false,
  BRAVE_API_KEY: "mock-brave-key",
  BRAVE_ANSWERS_API_KEY: "",
  GOOGLE_API_KEY: "",
  SERVER_CONFIG: { name: "prism-test", version: "1.0.0" },
  PRISM_USER_ID: "test-user",
  SESSION_MEMORY_ENABLED: true,
  PRISM_ENABLE_HIVEMIND: false,
  PRISM_AUTO_CAPTURE: false,
  PRISM_CAPTURE_PORTS: [],
  PRISM_HDC_ENABLED: false,
  PRISM_DARK_FACTORY_ENABLED: false,
  PRISM_TASK_ROUTER_ENABLED_ENV: false,
  PRISM_SCHEDULER_ENABLED: false,
  PRISM_SCHOLAR_ENABLED: false,
  PRISM_FORCE_LOCAL: false,
  SUPABASE_URL: undefined,
  SUPABASE_KEY: undefined,
  SUPABASE_CONFIGURED: false,
  SYNALUX_CONFIGURED: false,
  PRISM_SYNALUX_BASE_URL: undefined,
  PRISM_SYNALUX_API_KEY: undefined,
  PRISM_STORAGE: "local",
  PRISM_HDC_POLICY_FALLBACK_THRESHOLD: 0.85,
  PRISM_HDC_POLICY_CLARIFY_THRESHOLD: 0.95,
  PRISM_GRAPH_PRUNING_ENABLED: false,
  PRISM_GRAPH_PRUNE_MIN_STRENGTH: 0.15,
  PRISM_GRAPH_PRUNE_PROJECT_COOLDOWN_MS: 600000,
  PRISM_GRAPH_PRUNE_SWEEP_BUDGET_MS: 30000,
  PRISM_GRAPH_PRUNE_MAX_PROJECTS_PER_SWEEP: 25,
  PRISM_ACTR_ENABLED: false,
  PRISM_ACTR_DECAY: 0.5,
  PRISM_ACTR_WEIGHT_SIMILARITY: 0.7,
  PRISM_ACTR_WEIGHT_ACTIVATION: 0.3,
  PRISM_ACTR_SIGMOID_MIDPOINT: -2.0,
  PRISM_ACTR_SIGMOID_STEEPNESS: 1.0,
  PRISM_ACTR_MAX_ACCESSES_PER_ENTRY: 50,
  PRISM_ACTR_BUFFER_FLUSH_MS: 5000,
  PRISM_ACTR_ACCESS_LOG_RETENTION_DAYS: 90,
  PRISM_TURBOQUANT_TIEBREAKER_EPSILON: 0,
  PRISM_LOCAL_LLM_ENABLED: false,
  PRISM_LOCAL_LLM_MODEL: "fixture-coder:lg",
  PRISM_LOCAL_LLM_URL: "http://localhost:11434",
  PRISM_SCHEDULER_INTERVAL_MS: 43200000,
  PRISM_SCHOLAR_INTERVAL_MS: 0,
  PRISM_SCHOLAR_MAX_ARTICLES_PER_RUN: 3,
  PRISM_SCHOLAR_SCRAPE_BUDGET_MS: 60000,
  PRISM_SCHOLAR_TOPICS: ["ai"],
  PRISM_LINK_DECAY_DAYS: 30,
  PRISM_VERIFICATION_HARNESS_ENABLED: false,
  PRISM_VERIFICATION_LAYERS: ["data"],
  PRISM_VERIFICATION_DEFAULT_SEVERITY: "warn",
  WATCHDOG_INTERVAL_MS: 60000,
  WATCHDOG_STALE_MIN: 5,
  WATCHDOG_FROZEN_MIN: 15,
  WATCHDOG_OFFLINE_MIN: 30,
  WATCHDOG_LOOP_THRESHOLD: 5,
  FIRECRAWL_API_KEY: "",
  VOYAGE_API_KEY: "",
  SEMANTIC_SCHOLAR_API_KEY: "",
  PRISM_AUTOLOAD_PROJECTS: undefined,
}));

// Dynamic import so mocks are in place first
async function getModule() {
  return import("../../src/utils/youcomApi.js");
}

// Every test in this file runs against the fake fetch: none may reach You.com.
// (A block added outside the one that installed it once sent real requests.)
beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url: unknown) => { throw new Error(`unmocked fetch to ${String(url)}`); });
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Build a fake You.com API response in the documented shape */
function fakeSuccessResponse(webResults: number = 3, newsResults: number = 0) {
  const web = Array.from({ length: webResults }, (_, i) => ({
    title: `Web Result ${i + 1}`,
    url: `https://example.com/web-${i + 1}`,
    description: `Description for web result ${i + 1}`,
  }));
  const news = Array.from({ length: newsResults }, (_, i) => ({
    title: `News Result ${i + 1}`,
    url: `https://news.example.com/news-${i + 1}`,
    description: `Description for news result ${i + 1}`,
  }));
  return { results: { web, news }, metadata: {} };
}

/** The docs example response verbatim (from the Search API reference). */
const DOCS_EXAMPLE_RESPONSE = {
  results: {
    web: [
      {
        title: "India: Latest News, Breaking News Today | India.com",
        url: "https://www.india.com/",
        description:
          "Get all the latest news and updates on India including politics, entertainment, sports, business and technology news only at India.com.",
        snippets: [
          "India.com brings Latest News & Breaking News from India & World. Get news updates on Politics, Sports, Business, Entertainment & more.",
        ],
      },
      {
        title: "India News | Today's Top Stories | Reuters.com",
        url: "https://www.reuters.com/world/india/",
        description:
          "Reuters.com is your online source for the latest India news stories and current events, ensuring our readers up to date with any breaking news developments.",
        snippets: [
          "The latest news on India, including coverage of the Adani Group, politics, social media developments and analysis.",
        ],
      },
    ],
    news: [
      {
        title: "India News | Latest India News | The Indian Express",
        url: "https://indianexpress.com/",
        description:
          "Indian Express gives you latest India News, today news in India, news from India.",
        snippets: [
          "Read the latest news India and get the latest news and updates from India. The Indian Express covers all the latest news headlines from India.",
        ],
      },
      {
        title: "Latest India News | Today's Headlines | NDTV.com",
        url: "https://www.ndtv.com/india",
        description:
          "NDTV.com provides latest India news, breaking news from India.",
        snippets: [
          "NDTV.com provides the latest India news, top headlines from India and around the world.",
        ],
      },
    ],
  },
  metadata: { search_id: "abc123" },
};

describe("performYouComSearch", () => {
  beforeEach(() => {
    globalThis.fetch = mockFetch as unknown as typeof fetch;
    mockFetch.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends POST to ydc-index.io/v1/search with X-API-Key header and JSON body", async () => {
    const resp = fakeSuccessResponse(2);
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(resp), { status: 200 }));

    const { performYouComSearch } = await getModule();
    const result = await performYouComSearch("test query", 5);

    expect(result).toContain("test query");
    expect(result).toContain("Web Result 1");
    expect(result).toContain("Web Result 2");

    // Verify request shape
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://ydc-index.io/v1/search");
    expect(opts.method).toBe("POST");
    expect(opts.headers["X-API-Key"]).toBe("test-api-key-12345");
    expect(opts.headers["Content-Type"]).toBe("application/json");
    const parsedBody = JSON.parse(opts.body);
    expect(parsedBody.query).toBe("test query");
    expect(parsedBody.count).toBe(5);
  });

  it("parses { results: { web, news } } response correctly", async () => {
    const resp = fakeSuccessResponse(3);
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(resp), { status: 200 }));

    const { performYouComSearch } = await getModule();
    const result = await performYouComSearch("query", 10);

    // Should list all 3 web results
    expect(result).toContain("Web Result 1");
    expect(result).toContain("Web Result 2");
    expect(result).toContain("Web Result 3");
    expect(result).toContain("https://example.com/web-1");
    expect(result).toContain("search results");
  });

  it("falls back to news when web results are empty", async () => {
    const resp = fakeSuccessResponse(0, 2);
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(resp), { status: 200 }));

    const { performYouComSearch } = await getModule();
    const result = await performYouComSearch("news query");

    expect(result).toContain("news results");
    expect(result).toContain("News Result 1");
    expect(result).toContain("News Result 2");
    expect(result).toContain("https://news.example.com/news-1");
  });

  it("returns no-results message when both web and news are empty", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ results: { web: [], news: [] }, metadata: {} }), { status: 200 })
    );

    const { performYouComSearch } = await getModule();
    const result = await performYouComSearch("nothing");

    expect(result).toContain("No results found");
    expect(result).toContain("nothing");
  });

  it("throws on HTTP error with message from response body", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: "payment_required", message: "Your prepaid credit balance has been depleted." }),
        { status: 402, statusText: "Payment Required" }
      )
    );

    const { performYouComSearch } = await getModule();
    await expect(performYouComSearch("paid query")).rejects.toThrow(
      /You.com search returned HTTP 402/
    );
  });

  it("throws on HTTP error without JSON body (uses statusText)", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" })
    );

    const { performYouComSearch } = await getModule();
    await expect(performYouComSearch("error query")).rejects.toThrow(
      /You.com search returned HTTP 500/
    );
  });

  it("throws on invalid JSON response", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("not json", { status: 200 })
    );

    const { performYouComSearch } = await getModule();
    await expect(performYouComSearch("bad json")).rejects.toThrow(
      /You.com search returned invalid JSON/
    );
  });

  it("throws on API-level error field", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "rate_limited" }), { status: 200 })
    );

    const { performYouComSearch } = await getModule();
    await expect(performYouComSearch("rate limited")).rejects.toThrow(
      /You.com search API error: rate_limited/
    );
  });

  it("throws on network error", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

    const { performYouComSearch } = await getModule();
    await expect(performYouComSearch("network fail")).rejects.toThrow(
      /You.com search failed \(network\)/
    );
  });

  it("caps count at 20", async () => {
    const resp = fakeSuccessResponse(1);
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(resp), { status: 200 }));

    const { performYouComSearch } = await getModule();
    await performYouComSearch("lots", 50);

    const [, opts] = mockFetch.mock.calls[0];
    const parsedBody = JSON.parse(opts.body);
    expect(parsedBody.count).toBe(20);
  });

  it("clamps count of 0 to 1", async () => {
    const resp = fakeSuccessResponse(1);
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(resp), { status: 200 }));

    const { performYouComSearch } = await getModule();
    await performYouComSearch("clamp zero", 0);

    const [, opts] = mockFetch.mock.calls[0];
    const parsedBody = JSON.parse(opts.body);
    expect(parsedBody.count).toBe(1);
  });

  it("clamps count of -5 to 1", async () => {
    const resp = fakeSuccessResponse(1);
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(resp), { status: 200 }));

    const { performYouComSearch } = await getModule();
    await performYouComSearch("clamp neg", -5);

    const [, opts] = mockFetch.mock.calls[0];
    const parsedBody = JSON.parse(opts.body);
    expect(parsedBody.count).toBe(1);
  });

  it("sends an integer count from 1 to 20 whatever the host passes: non-numbers become 10, fractions truncate", async () => {
    const cases: Array<[unknown, number]> = [
      [Number.NaN, 10], [Number.POSITIVE_INFINITY, 10], [Number.NEGATIVE_INFINITY, 10],
      ["abc", 10], ["", 10], ["   ", 10], [null, 10], [undefined, 10], [true, 10], [{}, 10],
      ["7", 7], [" 12 ", 12], ["25", 20], ["-3", 1],
      [5.9, 5], [0.4, 1], [19.99, 19], [20.5, 20],
    ];
    const { performYouComSearch, normalizeCount } = await getModule();
    for (const [input, want] of cases) {
      expect(normalizeCount(input), String(input)).toBe(want);
      mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(fakeSuccessResponse(1)), { status: 200 }));
      await performYouComSearch("count check", input as number);
      const [, opts] = mockFetch.mock.calls.at(-1)!;
      const sent = JSON.parse(opts.body).count;
      expect(sent, String(input)).toBe(want);
      expect(Number.isInteger(sent), String(input)).toBe(true);
    }
  });

  it("parses the docs example response verbatim", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(DOCS_EXAMPLE_RESPONSE), { status: 200 })
    );

    const { performYouComSearch } = await getModule();
    const result = await performYouComSearch("What are the latest geopolitical updates from India");

    // Should return web results from the documented shape
    expect(result).toContain("India: Latest News, Breaking News Today | India.com");
    expect(result).toContain("https://www.india.com/");
    expect(result).toContain("Reuters.com");
    expect(result).toContain("https://www.reuters.com/world/india/");
    // Should not fall through to "No results found"
    expect(result).not.toContain("No results found");
  });

  it("returns no-results when response has no results field (optional schema)", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ metadata: { search_id: "empty" } }), { status: 200 })
    );

    const { performYouComSearch } = await getModule();
    const result = await performYouComSearch("empty response");

    expect(result).toContain("No results found");
    expect(result).toContain("empty response");
  });
});

describe("hardening", () => {
  const KEY = "test-api-key-12345";
  const lastOpts = () => mockFetch.mock.calls.at(-1)![1];

  it("refuses redirects: the key and the query go to the fixed endpoint only", async () => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(fakeSuccessResponse(1)), { status: 200 }));
    const { performYouComSearch } = await getModule();
    await performYouComSearch("redirect check");
    expect(lastOpts().redirect).toBe("error");
    expect(JSON.parse(lastOpts().body)).toEqual({ query: "redirect check", count: 10 });
  });

  it("a transport error carrying the key is scrubbed and bounded", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError(`Headers.append: "${KEY}\n" is an invalid header value.` + "x".repeat(500)));
    const { performYouComSearch } = await getModule();
    const err = await performYouComSearch("leak check").then(() => null, e => e as Error);
    expect(err?.message).toMatch(/^You\.com search failed \(network\): /);
    expect(err?.message).not.toContain(KEY);
    expect(err?.message).toContain("[redacted]");
    expect(err!.message.length).toBeLessThan(260);
  });

  it("a timeout is named, not reported as a network or JSON error", async () => {
    mockFetch.mockRejectedValueOnce(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
    const { performYouComSearch } = await getModule();
    await expect(performYouComSearch("slow")).rejects.toThrow("You.com search failed (network): timed out");
    const slowBody = new Response("{}", { status: 200 });
    Object.defineProperty(slowBody, "json", { value: async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); } });
    mockFetch.mockResolvedValueOnce(slowBody);
    await expect(performYouComSearch("slow body")).rejects.toThrow("You.com search timed out reading the response");
  });

  it("HTTP errors keep the status and a readable reason, from any body shape", async () => {
    const { performYouComSearch } = await getModule();
    mockFetch.mockResolvedValueOnce(new Response("upstream gateway fault", { status: 502, statusText: "Bad Gateway" }));
    await expect(performYouComSearch("q")).rejects.toThrow("You.com search returned HTTP 502: upstream gateway fault");
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 }));
    await expect(performYouComSearch("q")).rejects.toThrow("You.com search returned HTTP 429: rate limited");
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: `bad key ${KEY}` }), { status: 401 }));
    const err = await performYouComSearch("q").then(() => null, e => e as Error);
    expect(err?.message).toContain("HTTP 401");
    expect(err?.message).not.toContain(KEY);
  });

  it("the key is scrubbed before the message is shortened: a key at the cut does not leak in part", async () => {
    const { performYouComSearch } = await getModule();
    for (const pad of [185, 190, 195]) {
      mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ message: "x".repeat(pad) + KEY }), { status: 500 }));
      const err = await performYouComSearch("q").then(() => null, e => e as Error);
      expect(err?.message, String(pad)).toContain("HTTP 500");
      expect(err?.message, String(pad)).not.toContain(KEY.slice(0, 6));
    }
  });

  it("an error field in a successful response is scrubbed too", async () => {
    const { performYouComSearch } = await getModule();
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: `quota for ${KEY} exhausted` }), { status: 200 }));
    const err = await performYouComSearch("q").then(() => null, e => e as Error);
    expect(err?.message).toMatch(/^You\.com search API error: quota for \[redacted\] exhausted$/);
    expect(err?.message).not.toContain(KEY);
  });

  it("malformed successful responses are errors, not 'no results'; unusable entries are skipped", async () => {
    const { performYouComSearch } = await getModule();
    mockFetch.mockResolvedValueOnce(new Response("null", { status: 200 }));
    await expect(performYouComSearch("q")).rejects.toThrow("unexpected response");
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ results: { web: {} } }), { status: 200 }));
    await expect(performYouComSearch("q")).rejects.toThrow("unexpected response shape");
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ results: "nope" }), { status: 200 }));
    await expect(performYouComSearch("q")).rejects.toThrow("unexpected response shape");
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ url: "https://example.org" }] }), { status: 200 }));
    await expect(performYouComSearch("q")).rejects.toThrow("unexpected response shape");
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ results: { web: [
      { title: null, url: null, snippets: "hello" },
      { title: "", url: "https://example.org/a", snippets: "not-a-list", description: "Kept." },
    ] } }), { status: 200 }));
    const out = await performYouComSearch("q");
    expect(out).toContain("1. https://example.org/a");        // a missing title falls back to the url
    expect(out).toContain("Description: Kept.");
    expect(out).not.toContain("null");
    expect(out).not.toMatch(/Description: h\b/);
  });

  it("the handler returns and logs the scrubbed message, never the key", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError(`invalid header value ${KEY}`));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { youcomWebSearchHandler } = await import("../../src/tools/handlers.js");
    const r = await youcomWebSearchHandler({ query: "handler leak check" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toContain(KEY);
    expect(spy.mock.calls.flat().map(String).join(" ")).not.toContain(KEY);
    spy.mockRestore();
  });
});

describe("youcomSearchAvailable", () => {
  it("returns true when YDC_API_KEY is set", async () => {
    const { youcomSearchAvailable } = await getModule();
    expect(youcomSearchAvailable()).toBe(true);
  });
});