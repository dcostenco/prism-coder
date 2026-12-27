/**
 * The background runner's start while the storage is not available (for example
 * while Synalux refuses the sign-in): it must not fail the server, and it must
 * start by itself later. The clock is simulated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../src/storage/index.js", async original => ({
  ...await original<Record<string, unknown>>(), getStorage: storage.get,
}));

import { PRISM_DARK_FACTORY_POLL_MS } from "../../src/config.js";
import { startDarkFactoryRunner, stopDarkFactoryRunner } from "../../src/darkfactory/runner.js";

const refused = () => Promise.reject(new Error("Could not verify the Synalux cloud-memory entitlement"));
const ready = { factoryPollScope: "account", listPipelines: vi.fn(async () => []) };

describe("the start of the background runner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    storage.get.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    stopDarkFactoryRunner();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("tries again with a growing pause until the storage is there, then no more", async () => {
    storage.get.mockImplementation(refused);
    await expect(startDarkFactoryRunner()).resolves.toBeUndefined();
    expect(storage.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PRISM_DARK_FACTORY_POLL_MS - 1);
    expect(storage.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(storage.get).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * PRISM_DARK_FACTORY_POLL_MS - 1);
    expect(storage.get).toHaveBeenCalledTimes(2);

    storage.get.mockImplementation(async () => ready);
    await vi.advanceTimersByTimeAsync(1);
    expect(storage.get).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);                       // only the poll loop, no further start
  });

  it("never waits longer than five minutes between two tries", async () => {
    storage.get.mockImplementation(refused);
    await startDarkFactoryRunner(24 * 60 * 60_000);             // also with a poll interval of a day
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const tries = storage.get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(storage.get).toHaveBeenCalledTimes(tries + 1);
  });

  it("a poll interval that is no positive number means the default, not a loop without a pause", async () => {
    for (const [value, expected] of [["0", 30_000], ["-5", 30_000], ["soon", 30_000], ["2000", 2_000]] as const) {
      vi.resetModules();
      vi.stubEnv("PRISM_DARK_FACTORY_POLL_MS", value);
      expect((await import("../../src/config.js")).PRISM_DARK_FACTORY_POLL_MS, value).toBe(expected);
    }
    vi.unstubAllEnvs();
  });

  it("a stopped server does not start it any more", async () => {
    storage.get.mockImplementation(refused);
    await startDarkFactoryRunner();
    stopDarkFactoryRunner();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(storage.get).toHaveBeenCalledTimes(1);
  });
});
