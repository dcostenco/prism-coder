/**
 * The saved Ollama coder thinking choice (local_coding_thinking_v1): its strict parse, a read that never throws,
 * and the calls it applies to. Real settings storage in a temporary file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let storage: typeof import("../../src/storage/configStorage.js");
let thinking: typeof import("../../src/utils/localCodingThinking.js");
let scope: typeof import("../../src/utils/approvedExecutionScope.js");

beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "coder-thinking-")), "config.db"));
    storage = await import("../../src/storage/configStorage.js");
    thinking = await import("../../src/utils/localCodingThinking.js");
    scope = await import("../../src/utils/approvedExecutionScope.js");
});
afterEach(() => { storage.closeConfigStorage(); vi.unstubAllEnvs(); });

const CODER = { prompt: "Write a function.", mode: "code" as const, local_backend: "ollama" as const, local_model: "fixture-coder:lg" };

describe("parseLocalCodingThinking", () => {
    it("accepts the three choices for the coder, and an empty record", () => {
        for (const choice of ["auto", "on", "off"] as const) expect(thinking.parseLocalCodingThinking({ coder: choice })).toEqual({ coder: choice });
        expect(thinking.parseLocalCodingThinking({})).toEqual({});
    });
    it("rejects anything else", () => {
        for (const bad of [null, [], "off", { coder: "maybe" }, { coder: true }, { reviewer: "off" }, { coder: "off", extra: 1 },
            Object.create({ coder: "off" })]) expect(() => thinking.parseLocalCodingThinking(bad), JSON.stringify(bad)).toThrow();
    });
});

describe("readCoderThinking", () => {
    it("is auto when nothing is stored", async () => {
        expect(await thinking.readCoderThinking()).toBe("auto");
    });
    it("reads a stored choice", async () => {
        await storage.setSetting(thinking.LOCAL_CODING_THINKING_KEY, JSON.stringify({ coder: "off" }));
        expect(await thinking.readCoderThinking()).toBe("off");
    });
    it("never throws: a corrupt or invalid record reads as auto", async () => {
        for (const raw of ["{not json", JSON.stringify({ coder: "sometimes" }), JSON.stringify(["off"])]) {
            await storage.setSetting(thinking.LOCAL_CODING_THINKING_KEY, raw);
            expect(await thinking.readCoderThinking(), raw).toBe("auto");
        }
    });
});

describe("withSavedCoderThinking", () => {
    const off = async () => "off" as const, on = async () => "on" as const, auto = async () => "auto" as const;

    it("sets think from the saved choice on an Ollama coder call that omits it", async () => {
        expect((await thinking.withSavedCoderThinking(CODER, off)).think).toBe(false);
        expect((await thinking.withSavedCoderThinking(CODER, on)).think).toBe(true);
        expect((await thinking.withSavedCoderThinking({ ...CODER, local_role: "coder" as const }, off)).think).toBe(false);
    });
    it("leaves think omitted on auto", async () => {
        expect("think" in await thinking.withSavedCoderThinking(CODER, auto)).toBe(false);
    });
    it("never overrides an explicit think", async () => {
        expect((await thinking.withSavedCoderThinking({ ...CODER, think: true }, off)).think).toBe(true);
        expect((await thinking.withSavedCoderThinking({ ...CODER, think: false }, on)).think).toBe(false);
    });
    it("applies to oMLX coder calls as well as Ollama", async () => {
        expect((await thinking.withSavedCoderThinking({ ...CODER, local_backend: "omlx" as const }, off)).think).toBe(false);
        expect((await thinking.withSavedCoderThinking({ ...CODER, local_backend: "omlx" as const }, on)).think).toBe(true);
    });
    it("applies only to local coder generation in code mode without images", async () => {
        const read = vi.fn(off);
        for (const args of [
            { ...CODER, local_backend: undefined },
            { ...CODER, local_role: "reviewer" as const },
            { ...CODER, mode: "chat" as const },
            { ...CODER, mode: "route" as const },
            { ...CODER, images: ["data:image/png;base64,AA=="] },
        ]) expect("think" in await thinking.withSavedCoderThinking(args, read), JSON.stringify(args)).toBe(false);
        expect(read).not.toHaveBeenCalled();
    });
    it("oMLX On, and a task being prepared, keep the choice without a capability check", async () => {
        const canThink = vi.fn(async () => false), notApplied = vi.fn();
        expect((await thinking.withSavedCoderThinking({ ...CODER, local_backend: "omlx" as const }, on, { canThink, notApplied })).think).toBe(true);
        expect((await thinking.withSavedCoderThinking(CODER, on, { preparing: true })).think).toBe(true);
        expect(canThink).not.toHaveBeenCalled();
        expect(notApplied).not.toHaveBeenCalled();
    });
    it("preparing a task freezes the choice even inside another approved task (a nested packet)", async () => {
        const inside = await scope.runInApprovedExecution(() => thinking.withSavedCoderThinking(CODER, off, { preparing: true }));
        expect(inside.think).toBe(false);
    });
    it("is never re-applied inside an approved host execution, so a prepared task keeps its frozen value", async () => {
        const read = vi.fn(off);
        const inside = await scope.runInApprovedExecution(() => thinking.withSavedCoderThinking(CODER, read));
        expect("think" in inside).toBe(false);
        expect(read).not.toHaveBeenCalled();
    });
});
