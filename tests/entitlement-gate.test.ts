/**
 * The access gate lives in prism_infer and is driven by the plan tier.
 *
 * clampCeiling must never return the CALLER'S requested tier when the PLAN's
 * ceiling is unrecognised, or the gate silently evaporates for every paid plan
 * and the request decides its own ceiling. An entitlement the client cannot
 * parse must never grant MORE than the free floor.
 */
import { describe, it, expect } from "vitest";
import { clampCeiling, FREE_ENTITLEMENTS } from "../src/utils/entitlements.js";

describe("clampCeiling — plan tier is the gate", () => {
  it("clamps a request down to the plan ceiling", () => {
    expect(clampCeiling("27b", "9b")).toBe("9b");
    expect(clampCeiling("9b", "4b")).toBe("4b");
  });

  it("lets a smaller request through untouched", () => {
    expect(clampCeiling("4b", "27b")).toBe("4b");
  });

  it("uses the plan ceiling when no request is made", () => {
    expect(clampCeiling(undefined, "9b")).toBe("9b");
  });

  it("ignores an unrecognised REQUEST and applies the plan", () => {
    expect(clampCeiling("14b", "9b")).toBe("9b");
  });

  it("an unrecognised plan ceiling takes the smallest ceiling, whatever the caller asks", () => {
    expect(clampCeiling("27b", "14b")).toBe("2b");
    expect(clampCeiling("27b", "32b")).toBe("2b");
    expect(clampCeiling("9b", "8b")).toBe("2b");
    expect(clampCeiling(undefined, "8b")).toBe("2b");
  });
});

// ── End-to-end: the gate must actually stop the ladder ──────────────────
import { runInfer } from "../src/tools/prismInferHandler.js";
import { _setCacheForTest, _resetEntitlementsForTest } from "../src/utils/entitlements.js";

const GB = 1024 ** 3;
const ALL = new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md", "fixture-coder:sm"]);
function ent(ceiling: string): any {
  return {
    plan: "standard", model_ceiling: ceiling, daily_infer_limit: 1e5, max_tokens: 4096, max_seats: 5,
    features: { cloud_fallback: false, grounding_verifier: false, route_guard: false,
                knowledge_search_unlimited: true, session_memory_unlimited: true, analytics_dashboard: false },
    upgrade_url: "https://synalux.ai/pricing",
  };
}
async function tiersTried(planCeiling: string, requested?: string): Promise<string[]> {
  const tried: string[] = [];
  _setCacheForTest(ent(planCeiling), 60_000);
  try {
    await runInfer(
      { prompt: "hi", mode: "chat", ...(requested ? { model_ceiling: requested as any } : {}) },
      {
        freemem: () => 40 * GB, listTags: async () => ALL, listLoaded: async () => new Set<string>(),
        callLocal: async (_u: string, m: string) => { tried.push(m); return { ok: true as const, text: "ok", doneReason: "stop" }; },
        callCloud: async () => ({ ok: false as const, reason: "off" }),
        ollamaUrl: "http://x", callLayer1: async () => "OBVIOUS_NOT_RESERVED",
      } as any);
  } finally { _resetEntitlementsForTest(); }
  return tried;
}

describe("prism_infer enforces the gate end-to-end", () => {
  it("a 9b plan never reaches the 27b, even when the caller asks for it", async () => {
    const tried = await tiersTried("9b", "27b");
    expect(tried.some(m => m.includes(":xl"))).toBe(false);
    expect(tried.some(m => m.includes(":lg"))).toBe(true);
  });

  it("a 4b plan never reaches the 9b", async () => {
    const tried = await tiersTried("4b", "27b");
    expect(tried.some(m => m.includes(":xl") || m.includes(":lg"))).toBe(false);
    expect(tried.some(m => m.includes(":md"))).toBe(true);
  });

  it("a 27b plan does reach the 27b", async () => {
    expect((await tiersTried("27b", "27b")).some(m => m.includes(":xl"))).toBe(true);
  });

  it("a RETIRED plan tier ('14b') gets the smallest ceiling, never the uncapped no-account default", async () => {
    const ladder = ["2b", "4b", "9b", "27b"];
    const floor = 0;
    const tried = await tiersTried("14b", "27b");
    const SIZE: Record<string, string> = { sm: "2b", md: "4b", lg: "9b", xl: "27b" };   // the fixture catalogue's tags by size class
    const tiers = tried.map(m => ladder.indexOf(SIZE[m.split(":")[1]]));
    expect(tiers.length).toBeGreaterThan(0);
    expect(Math.max(...tiers)).toBe(floor);   // up to the free floor, never past it
  });
});
