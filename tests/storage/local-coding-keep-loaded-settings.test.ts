/**
 * The keep-loaded setting: a per-model boolean, off by default, so a model that served a request is unloaded
 * after it unless it is named here. Real settings storage in a temporary file; the other local-coding records
 * are never touched by these saves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let storage = await import("../../src/storage/configStorage.js");
let actions = await import("../../src/dashboard/localAiActions.js");
let records = await import("../../src/utils/localCodingFallbacks.js");
let keys = await import("../../src/utils/localCodingTuning.js");
import { LOCAL_CODING_SETTING_KEY } from "../../src/utils/localCodingSettings.js";

const [ONE, TWO, THREE] = ["synthetic-keep-one", "synthetic-keep-two", "synthetic-keep-three"];
const V2 = JSON.stringify({ backend: "omlx", source: "existing", models: { omlx: { coder: ONE, reviewer: ONE } } });

beforeEach(async () => {
    storage.closeConfigStorage();
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "local-keep-loaded-")), "config.db"));
    storage = await import("../../src/storage/configStorage.js");
    actions = await import("../../src/dashboard/localAiActions.js");
    records = await import("../../src/utils/localCodingFallbacks.js");
    keys = await import("../../src/utils/localCodingTuning.js");
    await storage.setSetting(LOCAL_CODING_SETTING_KEY, V2);
});
afterEach(() => { storage.closeConfigStorage(); vi.unstubAllEnvs(); });
const raw = (key: string) => storage.getSetting(key, "<absent>", { fresh: true });
// The models the synthetic server lists.
const listed = [ONE, TWO, THREE, ...Array.from({ length: 80 }, (_v, i) => "synthetic-model-" + i), ...Array.from({ length: 70 }, (_v, i) => "synthetic-other-" + i)]
    .map(id => ({ id, loaded: false }));
const save = async (value: unknown, inventory = listed) => actions.saveLocalAiKeepLoaded(value, (await actions.localAiSnapshot()).revisions.keepLoaded, async () => inventory);

describe("the default", () => {
    it("is off: with nothing stored no model is kept, so every served model is unloaded", async () => {
        expect(keys.LOCAL_CODING_KEEP_LOADED_DEFAULT).toBe(false);
        const stored = await records.readLocalCodingKeepLoaded();
        expect(stored).toEqual({ keepLoaded: {}, raw: "", invalid: false });
        for (const model of [ONE, TWO, "any-other-model"]) expect(records.keepsLoaded(stored, model)).toBe(false);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
    it("a model named with keepLoaded true stays loaded; every other does not", async () => {
        await save({ omlx: { [ONE]: { keepLoaded: true } } });
        const stored = await records.readLocalCodingKeepLoaded();
        expect(records.keepsLoaded(stored, ONE)).toBe(true);
        expect(records.keepsLoaded(stored, TWO)).toBe(false);
    });
});

describe("saving", () => {
    it("round-trips through storage, the snapshot and the reader", async () => {
        await save({ omlx: { [ONE]: { keepLoaded: true }, [TWO]: { keepLoaded: true } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ omlx: { [ONE]: { keepLoaded: true }, [TWO]: { keepLoaded: true } } });
        expect(await actions.localAiSnapshot()).toMatchObject({ keepLoadedInvalid: false, keepLoaded: { omlx: { [ONE]: { keepLoaded: true }, [TWO]: { keepLoaded: true } } } });
        expect((await records.readLocalCodingKeepLoaded()).keepLoaded.omlx).toEqual({ [ONE]: { keepLoaded: true }, [TWO]: { keepLoaded: true } });
    });
    it("a save names the models it changes and merges onto the stored record; false returns a model to the default", async () => {
        await save({ omlx: { [ONE]: { keepLoaded: true }, [TWO]: { keepLoaded: true } } });
        await save({ omlx: { [THREE]: { keepLoaded: true } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).omlx).toEqual({ [ONE]: { keepLoaded: true }, [TWO]: { keepLoaded: true }, [THREE]: { keepLoaded: true } });
        await save({ omlx: { [TWO]: { keepLoaded: false } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).omlx).toEqual({ [ONE]: { keepLoaded: true }, [THREE]: { keepLoaded: true } });
        await save({ omlx: { [ONE]: { keepLoaded: false }, [THREE]: { keepLoaded: false } } });
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("{}");
        expect(records.keepsLoaded(await records.readLocalCodingKeepLoaded(), ONE)).toBe(false);
    });
    it("leaves the coding, fallback and tuning records byte-identical", async () => {
        await storage.setSetting(keys.LOCAL_CODING_FALLBACKS_KEY, '{"omlx":{"coder":["synthetic-keep-two"]}}');
        await storage.setSetting(keys.LOCAL_CODING_TUNING_KEY, '{"maxFallbacks":2}');
        await save({ omlx: { [ONE]: { keepLoaded: true } } });
        expect(await raw(LOCAL_CODING_SETTING_KEY)).toBe(V2);
        expect(await raw(keys.LOCAL_CODING_FALLBACKS_KEY)).toBe('{"omlx":{"coder":["synthetic-keep-two"]}}');
        expect(await raw(keys.LOCAL_CODING_TUNING_KEY)).toBe('{"maxFallbacks":2}');
    });
    it.each([
        ["an invalid model ID", { omlx: { "bad id": { keepLoaded: true } } }],
        ["a non-boolean value", { omlx: { [ONE]: { keepLoaded: "yes" } } }],
        ["a missing keepLoaded", { omlx: { [ONE]: {} } }],
        ["an unknown field", { omlx: { [ONE]: { keepLoaded: true, mode: "keep" } } }],
        ["a bare boolean", { omlx: { [ONE]: true } }],
        ["an unknown backend", { ollama: { [ONE]: { keepLoaded: true } } }],
        ["an array at the top", [ONE]],
    ])("refuses %s and writes nothing", async (_name, value) => {
        await expect(save(value)).rejects.toBeInstanceOf(actions.LocalAiInputError);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
    it("is bounded by the models kept loaded: more ticked models than the cap are refused", async () => {
        const many = Object.fromEntries(Array.from({ length: keys.LOCAL_CODING_KEEP_LOADED_STORED_MAX + 1 }, (_v, i) => ["synthetic-model-" + i, { keepLoaded: true }]));
        await expect(save({ omlx: many })).rejects.toBeInstanceOf(actions.LocalAiInputError);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
    it("a page that lists more models than the cap, with one ticked, saves; unticked entries do not count", async () => {
        const listed = Object.fromEntries(Array.from({ length: keys.LOCAL_CODING_KEEP_LOADED_STORED_MAX + 1 }, (_v, i) => ["synthetic-model-" + i, { keepLoaded: i === 7 }]));
        expect(Object.keys(listed)).toHaveLength(65);
        await save({ omlx: listed });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ omlx: { "synthetic-model-7": { keepLoaded: true } } });
        // The stored cap still applies after the merge.
        const ticked = Object.fromEntries(Array.from({ length: keys.LOCAL_CODING_KEEP_LOADED_STORED_MAX }, (_v, i) => ["synthetic-other-" + i, { keepLoaded: true }]));
        await expect(save({ omlx: ticked })).rejects.toBeInstanceOf(actions.LocalAiInputError);
    });
    it("a submitted record is still bounded in size", async () => {
        const huge = Object.fromEntries(Array.from({ length: keys.LOCAL_CODING_KEEP_LOADED_INPUT_MAX + 1 }, (_v, i) => ["synthetic-model-" + i, { keepLoaded: false }]));
        await expect(save({ omlx: huge })).rejects.toBeInstanceOf(actions.LocalAiInputError);
    });
});

describe("models are chosen from those the server lists", () => {
    it("a model the server does not list cannot be newly kept loaded, and nothing is written", async () => {
        await expect(save({ omlx: { "synthetic-never-listed": { keepLoaded: true } } })).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await expect(save({ omlx: { [ONE]: { keepLoaded: true } } }, [])).rejects.toBeInstanceOf(actions.LocalAiInputError);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
    it("a model kept earlier that the server no longer lists can still be released, and stays when the page saves it unchanged", async () => {
        await storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, '{"omlx":{"synthetic-gone":{"keepLoaded":true}}}');
        await save({ omlx: { "synthetic-gone": { keepLoaded: true }, [ONE]: { keepLoaded: true } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).omlx).toEqual({ "synthetic-gone": { keepLoaded: true }, [ONE]: { keepLoaded: true } });
        await save({ omlx: { "synthetic-gone": { keepLoaded: false } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).omlx).toEqual({ [ONE]: { keepLoaded: true } });
    });
});

describe("Ollama models, under their own namespace", () => {
    const installed = [{ id: "synthetic-ollama-a-7b" }, { id: "synthetic-ollama-b-7b" }];
    const saveBoth = async (value: unknown, ollama = installed) => actions.saveLocalAiKeepLoaded(value, (await actions.localAiSnapshot()).revisions.keepLoaded, async () => listed, ollama);
    it("keeps the two backends apart in one record, and a save of one never changes the other", async () => {
        await saveBoth({ omlx: { [ONE]: { keepLoaded: true } }, ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ omlx: { [ONE]: { keepLoaded: true } }, ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } });
        await saveBoth({ ollama: { "synthetic-ollama-b-7b": { keepLoaded: true } } });
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ omlx: { [ONE]: { keepLoaded: true } },
            ollama: { "synthetic-ollama-a-7b": { keepLoaded: true }, "synthetic-ollama-b-7b": { keepLoaded: true } } });
        await saveBoth({ omlx: { [ONE]: { keepLoaded: false } } });
        const stored = await records.readLocalCodingKeepLoaded();
        expect(records.keepsLoaded(stored, ONE, "omlx")).toBe(false);
        expect(records.keepsLoaded(stored, "synthetic-ollama-a-7b", "ollama")).toBe(true);
        // The same name on the other backend is another model.
        expect(records.keepsLoaded(stored, "synthetic-ollama-a-7b", "omlx")).toBe(false);
        expect(records.keepsLoaded(stored, ONE, "ollama")).toBe(false);
    });
    it("the default is the same: an Ollama model with no entry is unloaded, and a record that cannot be read keeps none", async () => {
        const empty = await records.readLocalCodingKeepLoaded();
        expect(records.keepsLoaded(empty, "synthetic-ollama-a-7b", "ollama")).toBe(false);
        await storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, "{broken");
        expect(records.keepsLoaded(await records.readLocalCodingKeepLoaded(), "synthetic-ollama-a-7b", "ollama")).toBe(false);
    });
    it("a model Ollama does not list as installed cannot be newly kept loaded; one kept earlier can be released", async () => {
        await expect(saveBoth({ ollama: { "synthetic-not-installed-1b": { keepLoaded: true } } })).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, '{"ollama":{"synthetic-gone-1b":{"keepLoaded":true}}}');
        await saveBoth({ ollama: { "synthetic-gone-1b": { keepLoaded: false } } }, []);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("{}");
    });
    it("the cap on models kept loaded applies to each backend, and an unknown backend is refused", async () => {
        const many = Object.fromEntries(Array.from({ length: keys.LOCAL_CODING_KEEP_LOADED_STORED_MAX + 1 }, (_v, i) => ["synthetic-ollama-" + i + ":1b", { keepLoaded: true }]));
        await expect(saveBoth({ ollama: many }, Object.keys(many).map(id => ({ id })))).rejects.toBeInstanceOf(actions.LocalAiInputError);
        await expect(saveBoth({ llamacpp: { x: { keepLoaded: true } } })).rejects.toBeInstanceOf(actions.LocalAiInputError);
    });
});

describe("a stored value that cannot be read", () => {
    it("keeps the page usable, is shown as invalid, keeps no model at use, and a save repairs it", async () => {
        await storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, "{not json");
        const snapshot = await actions.localAiSnapshot();
        expect(snapshot).toMatchObject({ keepLoadedInvalid: true, keepLoaded: {} });
        const stored = await records.readLocalCodingKeepLoaded();
        expect(stored.invalid).toBe(true);
        expect(records.keepsLoaded(stored, ONE)).toBe(false);
        await actions.saveLocalAiKeepLoaded({ omlx: { [ONE]: { keepLoaded: true } } }, snapshot.revisions.keepLoaded, async () => listed);
        expect(await actions.localAiSnapshot()).toMatchObject({ keepLoadedInvalid: false, keepLoaded: { omlx: { [ONE]: { keepLoaded: true } } } });
    });
});

describe("the revision covers the record", () => {
    it("a change of the record refuses a save made against the older revision", async () => {
        const stale = await actions.localAiSnapshot();
        await storage.setSetting(keys.LOCAL_CODING_KEEP_LOADED_KEY, '{"omlx":{"synthetic-other":{"keepLoaded":true}}}');
        await expect(actions.saveLocalAiKeepLoaded({ omlx: { [ONE]: { keepLoaded: true } } }, stale.revisions.keepLoaded, async () => listed)).rejects.toBeInstanceOf(actions.LocalAiConflict);
        // Another section's record did not change, so its save made from the same page succeeds.
        await expect(actions.saveLocalAiTuning({ maxFallbacks: 1 }, stale.revisions.tuning)).resolves.toBeUndefined();
    });
    it("a save with no revision is refused", async () => {
        await expect(actions.saveLocalAiKeepLoaded({ omlx: { [ONE]: { keepLoaded: true } } }, undefined, async () => listed)).rejects.toBeInstanceOf(actions.LocalAiConflict);
    });
});

describe("validation dependencies", () => {
    it("ids that are also object property names are not treated as already kept", async () => {
        for (const id of ["constructor", "toString", "hasOwnProperty"]) {
            await expect(save({ omlx: { [id]: { keepLoaded: true } } })).rejects.toThrow("Choose models the oMLX server lists.");
            await expect(save({ ollama: { [id]: { keepLoaded: true } } })).rejects.toThrow("Choose models Ollama lists as installed.");
        }
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
    it("a connection switch while a newly kept oMLX model is checked refuses the save and stores nothing", async () => {
        const start = await actions.localAiSnapshot();
        const during = async () => { await storage.setSetting(LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "omlx", source: "managed" })); return listed; };
        await expect(actions.saveLocalAiKeepLoaded({ omlx: { [TWO]: { keepLoaded: true } } }, start.revisions.keepLoaded, during as never))
            .rejects.toBeInstanceOf(actions.LocalAiConflict);
        expect(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY)).toBe("<absent>");
    });
    it("an Ollama-only or release-only save does not read the oMLX inventory, and a coding change before its write does not conflict", async () => {
        await save({ omlx: { [ONE]: { keepLoaded: true } } });
        const unread = async () => { throw new Error("the oMLX inventory was read"); }, write = storage.compareAndSetSetting;
        let source = "existing";
        const cas = vi.spyOn(storage, "compareAndSetSetting").mockImplementation(async (...args) => {
            source = source === "existing" ? "managed" : "existing";
            await storage.setSetting(LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "omlx", source }));
            return write(...args);
        });
        await actions.saveLocalAiKeepLoaded({ ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } }, (await actions.localAiSnapshot()).revisions.keepLoaded, unread, [{ id: "synthetic-ollama-a-7b" }]);
        await actions.saveLocalAiKeepLoaded({ omlx: { [ONE]: { keepLoaded: false } } }, (await actions.localAiSnapshot()).revisions.keepLoaded, unread);
        expect(cas).toHaveBeenCalledTimes(2);
        cas.mockRestore();
        expect(JSON.parse(await raw(keys.LOCAL_CODING_KEEP_LOADED_KEY))).toEqual({ ollama: { "synthetic-ollama-a-7b": { keepLoaded: true } } });
    });
});
