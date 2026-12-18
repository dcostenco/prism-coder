/**
 * End to end (thin client, commit C): Prism's own loaders, over HTTP, against a local stand-in for the Synalux portal (the JWT exchange,
 * entitlements and the pinned policy route), each scenario in a fresh module graph and an empty home:
 *   1. signed in: every pinned artifact is served, and a request is answered locally;
 *   2. offline with the cache: the portal goes away; the same process keeps answering, and a restart reads every policy it needs,
 *      the routing feature included, from the verified disk cache and keeps answering locally (local first);
 *   3. artifact missing: the portal has no copy of the safety pins; the request is a terminal safety handoff;
 *   4. denial: the account is not entitled to the routing feature (403); safety still loads; the request goes to the host.
 * Synthetic artifacts; fixture model names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinnedArtifactBytes } from "../fixtures/thinPolicySynthetic.js";

/** feature: served; denied (the plan has no multi-turn); refused (the plan lists it, the policy route answers 403). */
type Mode = { policies: "served" | "missing"; feature: "served" | "denied" | "refused"; down?: boolean };
let server: Server, base = "", mode: Mode, gets: string[] = [];
const ARTIFACTS = pinnedArtifactBytes();

beforeEach(async () => {
    gets = [];
    mode = { policies: "served", feature: "served" };
    server = createServer((req, res) => {
        const url = req.url ?? "";
        if (mode.down) { req.socket.destroy(); return; }
        if (req.method === "POST" && url === "/api/v1/auth/jwt") { res.end(JSON.stringify({ jwt: "fixture-jwt", expires_in: 900 })); return; }
        if (url === "/api/v1/prism/entitlements") {
            res.end(JSON.stringify({ plan: "standard", model_ceiling: "27b", daily_infer_limit: 1000, max_tokens: 4096,
                features: { cloud_fallback: false }, multi_turn: { enabled: mode.feature !== "denied", max_turns: 10, max_chars: 20000 },
                permissions: { routing_feature: mode.feature !== "denied", plan_policies: mode.feature !== "denied" } }));
            return;
        }
        const m = /^\/api\/v1\/prism\/inference-policy\/([0-9a-f]{64})$/.exec(url);
        if (m) {
            gets.push(m[1]);
            const bytes = ARTIFACTS.get(m[1]);
            const isFeature = bytes !== undefined && JSON.parse(bytes).evaluator === "routing-feature/1";
            if (!bytes || (isFeature && mode.feature !== "served") || (!isFeature && mode.policies === "missing")) { res.statusCode = isFeature ? 403 : 404; res.end("{}"); return; }
            res.setHeader("content-type", "application/json"); res.end(bytes); return;
        }
        res.statusCode = 404; res.end("{}");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => { await new Promise(resolve => server.close(resolve)); vi.unstubAllEnvs(); vi.resetModules(); await (await import("../fixtures/thinPolicySynthetic.js")).reloadThinPolicies(); });

/** A fresh Prism (a new process, as far as the policy state goes) signed in to the stand-in portal, with an empty or given home. */
async function freshPrism(home = mkdtempSync(join(tmpdir(), "thin-e2e-home-"))) {
    vi.resetModules();
    vi.stubEnv("HOME", home);
    vi.stubEnv("PRISM_SYNALUX_BASE_URL", base);
    vi.stubEnv("PRISM_SYNALUX_API_KEY", "synalux_sk_<fixture-e2e>");
    const handler = await import("../../src/tools/prismInferHandler.js");
    const { callLayer1 } = await import("../../src/utils/layer1.js");
    const { getEntitlements } = await import("../../src/utils/entitlements.js");
    const local = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, text: "A fine answer.", doneReason: "stop" }));
    const classifier = (async () => new Response(JSON.stringify({ message: { content: "OBVIOUS_NOT_RESERVED" } }))) as typeof fetch;
    const ask = async () => handler.runInfer({ prompt: "Write a function that sorts an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false }, {
        entitlements: await getEntitlements(), freemem: () => 30 * 1024 ** 3, ollamaUrl: "http://127.0.0.1:11434",
        listTags: async () => new Set(["fixture-coder:xl", "fixture-coder:lg", "fixture-coder:md"]), listLoaded: async () => new Set<string>(),
        callLocal: local, callCloud: vi.fn(async () => ({ ok: false as const, reason: "no_cloud" })),
        callLayer1: (text, url, model, _f, images, opts) => callLayer1(text, url, model, classifier, images, opts),
        classifierInputPolicy: async () => null, secondReadPolicy: async () => null, answerCheckPolicy: async () => null,
    } as never);
    return { home, ask, local };
}

describe("the thin client against a portal", () => {
    it("1. signed in: every pinned artifact is fetched once and the request is answered locally", async () => {
        const p = await freshPrism();
        const result = await p.ask();
        expect(result.output).toBe("A fine answer.");
        for (const sha of ARTIFACTS.keys()) expect(gets.filter(g => g === sha), sha).toHaveLength(1);   // (the clinical floor and addenda pins are asked for too)
    });

    it("2. offline with the cache: the same process keeps answering; a restart reads every policy from disk and keeps answering locally", async () => {
        const p = await freshPrism();
        expect((await p.ask()).output).toBe("A fine answer.");
        mode.down = true;
        expect((await p.ask()).output).toBe("A fine answer.");                       // same process: everything in memory
        const restarted = await freshPrism(p.home);                                     // a new process, the portal still down
        expect((await restarted.ask()).output).toBe("A fine answer.");
        expect(restarted.local).toHaveBeenCalled();
    });

    it("3. artifact missing: no copy of the safety pins anywhere is a terminal safety handoff, with no model call", async () => {
        mode.policies = "missing";
        const p = await freshPrism();
        const result = await p.ask();
        expect(result).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "safety_policy_absent" }, missing_policy: ["safety_gate", "layer1_rules", "decision_module"] });
        expect(p.local).not.toHaveBeenCalled();
    });

    it("4. denial: an account without the routing feature still gets safety, and its request goes to the host", async () => {
        mode.feature = "denied";
        const p = await freshPrism();
        const result = await p.ask();
        expect(result).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "routing_policy_absent" }, missing_policy: ["routing_feature"] });
        expect(p.local).not.toHaveBeenCalled();
    });

    it("5. denial by the policy route: a plan listing multi-turn whose feature request is refused (403) keeps safety and goes to the host", async () => {
        mode.feature = "refused";
        const featureSha = [...ARTIFACTS].find(([, bytes]) => JSON.parse(bytes).evaluator === "routing-feature/1")![0];
        const p = await freshPrism();
        const result = await p.ask();
        expect(gets).toContain(featureSha);                                              // asked for, and refused
        expect(result).toMatchObject({ backend: "host_handoff_required", gate_outcome: { reason: "routing_policy_absent" }, missing_policy: ["routing_feature"] });
        expect(p.local).not.toHaveBeenCalled();
    });
});
