/**
 * With no served policy at all (never signed in, or offline with no cache): settings, the sign-in reset, memory and the behaviour
 * prompt keep working, and inference is a clear handoff rather than an error. Thin client, commit C.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRoutingFeature, reloadThinPolicies, unloadThinPolicy } from "../fixtures/thinPolicySynthetic.js";
import { unloadFloor, loadSyntheticFloor } from "../fixtures/clinicalFloorSynthetic.js";
import { capturePolicySnapshot, clearInferencePolicies, startSafetyPolicyLoads } from "../../src/utils/inferencePolicy.js";

const KINDS = ["layer1_rules", "safety_gate", "behaviour_protocol", "routing_safety", "model_catalogue"] as const;
beforeEach(async () => { for (const k of KINDS) unloadThinPolicy(k); await loadRoutingFeature(null); unloadFloor(); });
afterEach(async () => { await reloadThinPolicies(); loadSyntheticFloor(); });

describe("no served policy", () => {
    it("is the state under test: every kind absent", () => {
        const s = capturePolicySnapshot();
        expect([s.layer1_rules, s.safety_gate, s.behaviour_protocol, s.routing_safety, s.model_catalogue, s.routing_feature]).toEqual([null, null, null, null, null, null]);
    });

    it("settings read and write", async () => {
        const { getSetting, setSetting } = await import("../../src/storage/configStorage.js");
        await setSetting("thin_policy_probe", "kept");
        expect(await getSetting("thin_policy_probe", "", { fresh: true })).toBe("kept");
    });

    it("sign-in and sign-out: the account reset and the background loads run without a portal and change nothing", () => {
        expect(() => { clearInferencePolicies(); startSafetyPolicyLoads(); }).not.toThrow();
        expect(capturePolicySnapshot().layer1_rules).toBeNull();
    });

    it("memory keeps every entry (no greeting filter without the routing feature)", async () => {
        const { isGreetingOnlyMemoryEntry } = await import("../../src/utils/memoryQuality.js");
        expect(isGreetingOnlyMemoryEntry({ summary: "Hello! How can I help you today?", event_type: "session" })).toBe(false);
    });

    it("the behaviour prompt says it is unavailable instead of inventing one", async () => {
        const { buildVSCodePrompt } = await import("../../src/aba-protocol.js");
        expect(buildVSCodePrompt("You are a test.", capturePolicySnapshot().behaviour_protocol)).toBeNull();
    });

    it("the model lists are empty and the installer offers nothing, without an error", async () => {
        const { OMLX_SETUP_MODELS, OMLX_CLASSIFIER_CATALOGUE } = await import("../../src/utils/omlxSetup.js");
        const { MODEL_TIERS } = await import("../../src/utils/modelPicker.js");
        expect([OMLX_SETUP_MODELS().length, OMLX_CLASSIFIER_CATALOGUE().length, MODEL_TIERS().length]).toEqual([0, 0, 0]);
    });

    it("inference is a terminal handoff naming every missing mandatory kind", async () => {
        const { prismInferHandler } = await import("../../src/tools/prismInferHandler.js");
        const reply = await prismInferHandler({ prompt: "Sort an array.", mode: "chat", escalation: "report", cloud_fallback: false, verify: false });
        expect(reply.structuredContent).toMatchObject({ backend: "host_handoff_required", missing_policy: ["safety_gate", "layer1_rules"],
            gate_outcome: { status: "refused", reason: "safety_policy_absent" } });
    });
});
