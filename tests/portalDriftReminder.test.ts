import { afterEach, expect, it, vi } from "vitest";
import { dispatchDriftCheck, hasFreshDriftCredit, resolveDriftReminder } from "../src/session/driftDispatch.js";
import { getDriftGeneration, markContextLoaded, noteDriftSessionStart } from "../src/session/sessionContext.js";

const hour = 60 * 60 * 1000;
const now = Date.parse("2026-11-30T15:00:00Z");

afterEach(() => vi.useRealTimers());

function open(conversation: string, project: string) {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  vi.setSystemTime(now);
  markContextLoaded(conversation, project, "fixture");
  noteDriftSessionStart(conversation);
  vi.advanceTimersByTime(hour + 1);
  return { conversation_id: conversation, project, goal: "Verify a scoped revision" };
}

it("reads current Portal credit rather than caching an obsolete reminder decision", async () => {
  const id = "portal-credit-fixture";
  const project = "fixture";
  const args = open(id, project);
  const legacyResult = () => ({ content: [], driftCredit: true, driftProject: project });
  await dispatchDriftCheck(args, async () => legacyResult());
  expect(await resolveDriftReminder(id)).toBe("");

  const versionedResult = () => ({ content: [], driftPortalManaged: true, driftProject: project });
  await dispatchDriftCheck(args, async () => versionedResult());
  const fresh = vi.fn(async () => ({ checkedAt: new Date().toISOString() }));
  expect(await resolveDriftReminder(id, fresh)).toBe("");
  expect(fresh).toHaveBeenCalledWith(project, id);

  // Goal approval cleared credit in Portal. Neither a late versioned answer
  // nor a legacy reply already in flight can grant local credit.
  await dispatchDriftCheck(args, async () => versionedResult());
  await dispatchDriftCheck(args, async () => legacyResult());
  expect(await resolveDriftReminder(id, async () => ({ checkedAt: null }))).toContain("DRIFT CHECK OVERDUE");
  expect(await resolveDriftReminder(id, async () => { throw new Error("offline"); })).toContain("DRIFT CHECK OVERDUE");
  expect(await resolveDriftReminder(id)).toBe(""); // Non-memory callers do not contact Portal.
});

it("does not use a credit response from a project which was switched while reading", async () => {
  const id = "portal-credit-scope-fixture";
  const args = open(id, "first");
  await dispatchDriftCheck(args, async () => ({ content: [], driftPortalManaged: true, driftProject: "first" }));
  const generation = getDriftGeneration(id);
  let finish!: (state: { checkedAt: string }) => void;
  const pending = resolveDriftReminder(id, () => new Promise(resolve => { finish = resolve; }));
  markContextLoaded(id, "second", "fixture");
  expect(getDriftGeneration(id)).toBe(generation);
  finish({ checkedAt: new Date().toISOString() });
  expect(await pending).toContain('for project "second"');
});

it("accepts only finite nonfuture Portal timestamps inside the reminder interval", () => {
  expect(hasFreshDriftCredit(null, now, hour)).toBe(false);
  expect(hasFreshDriftCredit("invalid", now, hour)).toBe(false);
  expect(hasFreshDriftCredit(new Date(now + 1).toISOString(), now, hour)).toBe(false);
  expect(hasFreshDriftCredit(new Date(now - hour).toISOString(), now, hour)).toBe(false);
  expect(hasFreshDriftCredit(new Date(now - hour + 1).toISOString(), now, hour)).toBe(true);
});
