/** A fresh managed install selects the catalogue classifier, once, and never overwrites a choice. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let storage: typeof import("../../src/storage/configStorage.js");
let setup: typeof import("../../src/utils/omlxSetup.js");
let keys: typeof import("../../src/utils/localCodingTuning.js");
beforeEach(async () => {
    storage?.closeConfigStorage();
    vi.resetModules();
    vi.stubEnv("PRISM_CONFIG_PATH", join(await mkdtemp(join(tmpdir(), "omlx-setup-classifier-")), "config.db"));
    storage = await import("../../src/storage/configStorage.js");
    setup = await import("../../src/utils/omlxSetup.js");
    keys = await import("../../src/utils/localCodingTuning.js");
});
afterEach(() => { storage.closeConfigStorage(); vi.unstubAllEnvs(); });

async function manager() {
    const home = await mkdtemp(join(tmpdir(), "prism-omlx-classifier-"));
    const run = vi.fn(async (program: string, args: string[]) => {
        if (args[0] === "-c" && args[1].startsWith("import sys")) return "3.12\n";
        if (args[1] === "venv") { await mkdir(join(args[2], "bin"), { recursive: true }); await writeFile(join(args[2], "bin", "omlx"), "synthetic executable marker"); }
        if (args[0] === "download") {
            const destination = args[args.indexOf("--local-dir") + 1];
            await mkdir(destination, { recursive: true });
            await writeFile(join(destination, "config.json"), "{}"); await writeFile(join(destination, "model.safetensors"), "synthetic weights");
        }
        void program;
        return "";
    });
    return new setup.OmlxSetupManager({ home, platform: "darwin", arch: "arm64", release: "24.0.0", totalmem: 48 * 1024 ** 3, freeDisk: async () => 60 * 1024 ** 3,
        leasePort: 0, run, acquireDevice: async () => async () => {}, inspect: async () => { throw new Error("not serving"); } });
}
const saved = () => storage.getSetting(keys.OMLX_CLASSIFIER_MODEL_KEY, "<absent>", { fresh: true });

describe("managed install and the safety model", () => {
    it("selects the catalogue classifier when the classifier model is installed", async () => {
        const m = await manager();
        await m.install(); await m.waitForInstall();
        expect((await m.status()).job?.state).toBe("complete");
        expect(await saved()).toBe(setup.OMLX_CLASSIFIER_CATALOGUE()[0].id);
    });
    it("never overwrites a choice already made", async () => {
        await storage.setSetting(keys.OMLX_CLASSIFIER_MODEL_KEY, "synthetic-chosen-earlier");
        const m = await manager();
        await m.install(); await m.waitForInstall();
        expect(await saved()).toBe("synthetic-chosen-earlier");
    });
    it("a server-only install installs no classifier, so selects none", async () => {
        const m = await manager();
        await m.install({ models: false }); await m.waitForInstall();
        expect(await saved()).toBe("<absent>");
    });
});
