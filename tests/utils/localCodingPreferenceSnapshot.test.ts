import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const configured = vi.hoisted(() => vi.fn(async (_model?: string, _options?: unknown) => "configured-model" as string | undefined));
vi.mock("../../src/utils/omlxProvider.js", async importOriginal => ({ ...await importOriginal<object>(), configuredOmlxModel: configured }));

import { closeConfigStorage, setSetting } from "../../src/storage/configStorage.js";
import { LOCAL_CODING_SETTING_KEY } from "../../src/utils/localCodingSettings.js";
import { EXECUTION_ROLES_KEY } from "../../src/utils/executionRoles.js";
import { localCodingBackendOverride, localCodingPreference } from "../../src/utils/localCodingPreference.js";

afterEach(() => { closeConfigStorage(); vi.unstubAllEnvs(); configured.mockClear(); });
async function freshConfig() {
    closeConfigStorage();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "preference-snapshot-")), "config.db"));
}

describe("backend override accessor", () => {
    it("returns a valid override and nothing otherwise", () => {
        vi.stubEnv("PRISM_LOCAL_CODING_BACKEND", "omlx");
        expect(localCodingBackendOverride()).toBe("omlx");
        vi.stubEnv("PRISM_LOCAL_CODING_BACKEND", "auto");
        expect(localCodingBackendOverride()).toBe("auto");
        vi.stubEnv("PRISM_LOCAL_CODING_BACKEND", "cloud");
        expect(localCodingBackendOverride()).toBeNull();
        vi.unstubAllEnvs();
        delete process.env.PRISM_LOCAL_CODING_BACKEND;
        expect(localCodingBackendOverride()).toBeNull();
    });
    it("stays available when preference resolution throws a conflict", async () => {
        await freshConfig();
        await setSetting(LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "ollama", source: "existing", models: { ollama: { coder: "exact:tag" } } }));
        vi.stubEnv("PRISM_LOCAL_CODING_BACKEND", "omlx");
        await expect(localCodingPreference("coder")).rejects.toThrow("execution_assignment_override_conflict");
        expect(localCodingBackendOverride()).toBe("omlx");
    });
});

describe("preference from a supplied snapshot", () => {
    it("uses the snapshot's settings and assignments instead of rereading storage", async () => {
        await freshConfig();
        await setSetting(LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "ollama", source: "existing" }));
        await setSetting(EXECUTION_ROLES_KEY, JSON.stringify({ coder: { runtime: "ollama", model: "stored:tag" } }));
        const snapshot = { settings: { backend: "omlx" as const, source: "managed" as const, models: { omlx: { coder: "snap-coder" } } },
            assignments: { coder: { runtime: "omlx" as const, model: "snap-assigned" } } };
        const preference = await localCodingPreference("coder", undefined, true, undefined, true, snapshot);
        expect(preference).toMatchObject({ saved: "omlx", effective: "omlx", model: "snap-coder",
            assignment: { runtime: "omlx", model: "snap-assigned" } });
    });
    it("passes the snapshot's oMLX connection options to the Auto eligibility check", async () => {
        await freshConfig();
        const omlx = { basePath: "/snapshot/source" };
        const snapshot = { settings: { backend: "auto" as const, source: "managed" as const, models: { omlx: { coder: "snap-coder" } } },
            assignments: {}, omlx };
        const preference = await localCodingPreference("coder", undefined, true, undefined, true, snapshot);
        expect(preference).toMatchObject({ effective: "auto", configured: true });
        expect(configured).toHaveBeenCalledWith("snap-coder", omlx);
    });
    it("reads storage as before when no snapshot is supplied", async () => {
        await freshConfig();
        await setSetting(LOCAL_CODING_SETTING_KEY, JSON.stringify({ backend: "ollama", source: "existing" }));
        expect(await localCodingPreference("coder")).toMatchObject({ saved: "ollama", effective: "ollama" });
    });
});
