/**
 * The fallback, tuning and classifier settings. Real settings storage in a
 * temporary file; the v2 coding record is never touched by these saves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let storage = await import("../../src/storage/configStorage.js");
let actions = await import("../../src/dashboard/localAiActions.js");
let fallbacks = await import("../../src/utils/localCodingFallbacks.js");
let tuning = await import("../../src/utils/localCodingTuning.js");
import { LOCAL_CODING_SETTING_KEY, LEGACY_LOCAL_CODING_SETTING_KEY } from "../../src/utils/localCodingSettings.js";

const GIB = 1024 ** 3;
const PRIMARY = "synthetic-saved-primary";
const [ONE, TWO, THREE, FOUR] = ["synthetic-list-one", "synthetic-list-two", "synthetic-list-three", "synthetic-list-four"];
const inventory = [PRIMARY, ONE, TWO, THREE, FOUR].map(id => ({ id, loaded: false, weightBytes: 4 * GIB, contextTokens: 32_768 }));
const V2 = JSON.stringify({ backend: "omlx", source: "existing", models: { omlx: { coder: PRIMARY, reviewer: PRIMARY } } });
const LEGACY = JSON.stringify({ backend: "auto", source: "existing", model: "legacy-model" });

beforeEach(async () => {
    storage.closeConfigStorage();
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "local-fallback-settings-")), "config.db"));
    storage = await import("../../src/storage/configStorage.js");
    actions = await import("../../src/dashboard/localAiActions.js");
    fallbacks = await import("../../src/utils/localCodingFallbacks.js");
    tuning = await import("../../src/utils/localCodingTuning.js");
    await storage.setSetting(LOCAL_CODING_SETTING_KEY, V2);
    await storage.setSetting(LEGACY_LOCAL_CODING_SETTING_KEY, LEGACY);
});
afterEach(() => { storage.closeConfigStorage(); vi.unstubAllEnvs(); });
const raw = (key: string) => storage.getSetting(key, "<absent>", { fresh: true });

describe("fallback lists", () => {
    it("saves the lists in order and leaves the v2 and legacy records byte-identical", async () => {
        const start = await actions.localAiSnapshot();
        await actions.saveLocalAiFallbacks({ omlx: { coder: [TWO, ONE], reviewer: [THREE] } }, start.revision, inventory);
        expect(JSON.parse(await raw(tuning.LOCAL_CODING_FALLBACKS_KEY))).toEqual({ omlx: { coder: [TWO, ONE], reviewer: [THREE] } });
        expect((await actions.localAiSnapshot()).fallbacks.omlx?.coder).toEqual([TWO, ONE]);
        const mid = await actions.localAiSnapshot();
        await actions.saveLocalAiTuning({ maxFallbacks: 2, reserveBytes: 4 * GIB }, mid.revision);
        expect(await raw(LOCAL_CODING_SETTING_KEY)).toBe(V2);
        expect(await raw(LEGACY_LOCAL_CODING_SETTING_KEY)).toBe(LEGACY);
    });
    it.each([
        ["an invalid ID", { omlx: { coder: ["bad id"] } }],
        ["a duplicate", { omlx: { coder: [ONE, ONE] } }],
        ["an unknown role", { omlx: { router: [ONE] } }],
        ["an unknown backend", { ollama: { coder: [ONE] } }],
        ["an over-limit list", { omlx: { coder: [ONE, TWO, THREE, FOUR] } }],
        ["a non-array", { omlx: { coder: ONE } }],
        ["an array at the top", [ONE]],
    ])("refuses %s and writes nothing", async (_name, value) => {
        const start = await actions.localAiSnapshot();
        await expect(actions.saveLocalAiFallbacks(value, start.revision, inventory)).rejects.toBeInstanceOf(actions.LocalAiInputError);
        expect(await raw(tuning.LOCAL_CODING_FALLBACKS_KEY)).toBe("<absent>");
    });
    it("the limit in force is the saved tuning value, and a model must be listed by the server with a known size and context", async () => {
        let snapshot = await actions.localAiSnapshot();
        await actions.saveLocalAiTuning({ maxFallbacks: 1 }, snapshot.revision);
        snapshot = await actions.localAiSnapshot();
        await expect(actions.saveLocalAiFallbacks({ omlx: { coder: [ONE, TWO] } }, snapshot.revision, inventory)).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await expect(actions.saveLocalAiFallbacks({ omlx: { coder: ["synthetic-unlisted"] } }, snapshot.revision, inventory)).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await expect(actions.saveLocalAiFallbacks({ omlx: { coder: [ONE] } }, snapshot.revision, [{ id: ONE, loaded: false, weightBytes: 4 * GIB }])).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await expect(actions.saveLocalAiFallbacks({ omlx: { coder: [ONE] } }, snapshot.revision, [{ id: ONE, loaded: false, contextTokens: 8192 }])).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await actions.saveLocalAiFallbacks({ omlx: { coder: [ONE] } }, snapshot.revision, inventory);
    });
    it("drops an entry equal to the role's own primary at save, and at use", async () => {
        const start = await actions.localAiSnapshot();
        await actions.saveLocalAiFallbacks({ omlx: { coder: [PRIMARY, ONE] } }, start.revision, inventory);
        expect(JSON.parse(await raw(tuning.LOCAL_CODING_FALLBACKS_KEY))).toEqual({ omlx: { coder: [ONE] } });
        const stored = { fallbacks: { omlx: { coder: [PRIMARY, ONE, TWO] } }, raw: "x", invalid: false };
        expect(fallbacks.fallbackCandidates(stored, "coder", PRIMARY, 3).models).toEqual([ONE, TWO]);
    });
    it("truncates a saved list at use when the limit is later lowered, instead of treating it as corrupt", async () => {
        await storage.setSetting(tuning.LOCAL_CODING_FALLBACKS_KEY, JSON.stringify({ omlx: { coder: [ONE, TWO, THREE] } }));
        await storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, JSON.stringify({ maxFallbacks: 1 }));
        const stored = await fallbacks.readLocalCodingFallbacks();
        expect(stored.invalid).toBe(false);
        expect(fallbacks.fallbackCandidates(stored, "coder", PRIMARY, (await fallbacks.readLocalCodingTuning()).tuning.maxFallbacks))
            .toEqual({ models: [ONE], truncated: true, invalid: false });
    });
    it("a corrupt stored value keeps the page usable, is shown as invalid, and a save repairs it", async () => {
        await storage.setSetting(tuning.LOCAL_CODING_FALLBACKS_KEY, "{not json");
        const snapshot = await actions.localAiSnapshot();
        expect(snapshot).toMatchObject({ fallbacksInvalid: true, fallbacks: {} });
        expect((await fallbacks.readLocalCodingFallbacks()).invalid).toBe(true);
        await actions.saveLocalAiFallbacks({ omlx: { coder: [ONE] } }, snapshot.revision, inventory);
        const repaired = await actions.localAiSnapshot();
        expect(repaired).toMatchObject({ fallbacksInvalid: false, fallbacks: { omlx: { coder: [ONE] } } });
    });
    it("saves an empty choice as an empty record", async () => {
        const start = await actions.localAiSnapshot();
        await actions.saveLocalAiFallbacks({}, start.revision, inventory);
        expect(await raw(tuning.LOCAL_CODING_FALLBACKS_KEY)).toBe("{}");
    });
});

describe("tuning", () => {
    it("starts from the defaults module and saves only what was chosen", async () => {
        const start = await actions.localAiSnapshot();
        expect(start.tuning).toEqual(tuning.LOCAL_CODING_TUNING_DEFAULTS);
        await actions.saveLocalAiTuning({ primaryRetryCount: 0 }, start.revision);
        expect(await raw(tuning.LOCAL_CODING_TUNING_KEY)).toBe('{"primaryRetryCount":0}');
        expect((await actions.localAiSnapshot()).tuning).toEqual({ ...tuning.LOCAL_CODING_TUNING_DEFAULTS, primaryRetryCount: 0 });
    });
    it.each(Object.keys(tuning.LOCAL_CODING_TUNING_BOUNDS) as Array<keyof typeof tuning.LOCAL_CODING_TUNING_BOUNDS>)("enforces the bounds of %s on save and on read", async field => {
        const { min, max } = tuning.LOCAL_CODING_TUNING_BOUNDS[field];
        const snapshot = await actions.localAiSnapshot();
        for (const bad of [min - 1, max + 1, 1.5, "3", null, Number.NaN]) {
            await expect(actions.saveLocalAiTuning({ [field]: bad }, snapshot.revision)).rejects.toBeInstanceOf(actions.LocalAiInputError);
            await storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, JSON.stringify({ [field]: bad }));
            const read = await fallbacks.readLocalCodingTuning();
            expect(read.invalid).toBe(true);
            expect(read.tuning).toEqual(tuning.LOCAL_CODING_TUNING_DEFAULTS);
        }
        await storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, "");
        for (const good of [min, max]) {
            const fresh = await actions.localAiSnapshot();
            await actions.saveLocalAiTuning({ [field]: good }, fresh.revision);
            expect((await fallbacks.readLocalCodingTuning()).tuning[field]).toBe(good);
        }
    });
    it("refuses an unknown key, and the reserve can never go below its 2 GiB floor", async () => {
        const snapshot = await actions.localAiSnapshot();
        await expect(actions.saveLocalAiTuning({ unknown: 1 }, snapshot.revision)).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await expect(actions.saveLocalAiTuning({ reserveBytes: 2 * GIB - 1 }, snapshot.revision)).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, JSON.stringify({ reserveBytes: 1 }));
        expect((await fallbacks.readLocalCodingTuning()).tuning.reserveBytes).toBe(2 * GIB);
        expect(tuning.effectiveReserveBytes(1)).toBe(2 * GIB);
        expect(tuning.effectiveReserveBytes(undefined)).toBe(2 * GIB);
        expect(tuning.effectiveReserveBytes(Number.NaN)).toBe(2 * GIB);
        expect(tuning.effectiveReserveBytes(8 * GIB)).toBe(8 * GIB);
    });
    it("a corrupt stored value reads as defaults and is repaired by a save", async () => {
        await storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, "{not json");
        const snapshot = await actions.localAiSnapshot();
        expect(snapshot).toMatchObject({ tuningInvalid: true, tuning: tuning.LOCAL_CODING_TUNING_DEFAULTS });
        await actions.saveLocalAiTuning({ maxFallbacks: 2 }, snapshot.revision);
        expect(await actions.localAiSnapshot()).toMatchObject({ tuningInvalid: false, tuning: { maxFallbacks: 2 } });
    });
    it("a partial save merges onto the stored record and never resets the other values", async () => {
        let snapshot = await actions.localAiSnapshot();
        await actions.saveLocalAiTuning({ maxFallbacks: 2, reserveBytes: 4 * GIB }, snapshot.revision);
        snapshot = await actions.localAiSnapshot();
        await actions.saveLocalAiTuning({ primaryRetryCount: 0 }, snapshot.revision);
        expect(JSON.parse(await raw(tuning.LOCAL_CODING_TUNING_KEY))).toEqual({ maxFallbacks: 2, reserveBytes: 4 * GIB, primaryRetryCount: 0 });
        snapshot = await actions.localAiSnapshot();
        await actions.saveLocalAiTuning({ maxFallbacks: 3 }, snapshot.revision);
        expect((await fallbacks.readLocalCodingTuning()).tuning).toEqual({ ...tuning.LOCAL_CODING_TUNING_DEFAULTS, maxFallbacks: 3, reserveBytes: 4 * GIB, primaryRetryCount: 0 });
    });
    it("a partial save over an unreadable stored record replaces it", async () => {
        await storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, "{broken");
        const snapshot = await actions.localAiSnapshot();
        await actions.saveLocalAiTuning({ primaryRetryCount: 2 }, snapshot.revision);
        expect(await raw(tuning.LOCAL_CODING_TUNING_KEY)).toBe('{"primaryRetryCount":2}');
    });
});

describe("the revision covers every new key", () => {
    it.each([
        ["fallbacks", () => storage.setSetting(tuning.LOCAL_CODING_FALLBACKS_KEY, '{"omlx":{"coder":["synthetic-other"]}}')],
        ["tuning", () => storage.setSetting(tuning.LOCAL_CODING_TUNING_KEY, '{"maxFallbacks":2}')],
        ["classifier", () => storage.setSetting(tuning.OMLX_CLASSIFIER_MODEL_KEY, "synthetic-classifier-choice")],
    ])("a change of the %s record refuses a save made against the older revision", async (_name, change) => {
        const stale = await actions.localAiSnapshot();
        await change();
        await expect(actions.saveLocalAiFallbacks({ omlx: { coder: [ONE] } }, stale.revision, inventory)).rejects.toBeInstanceOf(actions.LocalAiConflict);
        await expect(actions.saveLocalAiTuning({ maxFallbacks: 1 }, stale.revision)).rejects.toBeInstanceOf(actions.LocalAiConflict);
        await expect(actions.saveLocalAiModels({ backend: "auto", source: "existing" }, stale.revision)).rejects.toBeInstanceOf(actions.LocalAiConflict);
        expect((await actions.localAiSnapshot()).revision).not.toBe(stale.revision);
    });
    it("a save with no revision at all is refused", async () => {
        await expect(actions.saveLocalAiTuning({ maxFallbacks: 1 }, undefined)).rejects.toBeInstanceOf(actions.LocalAiConflict);
    });
});
