import { decide } from "./thinPolicy.js";
import type { HostProfile } from "./executionRoles.js";

export const TASK_HOSTS_KEY = "task_hosts_v1";

export const TASK_ROLES = ["complex_coder", "critical_coder", "milestone_reviewer", "second_opinion"] as const;
export type TaskRole = (typeof TASK_ROLES)[number];
export type TaskHosts = Partial<Record<TaskRole, string>>;

const HOST_ID = /^[0-9a-f]{64}$/;

/** Validates stored role assignments. Throws on unknown roles or malformed host IDs. */
export function parseTaskHosts(value: unknown): TaskHosts {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Task hosts must be an object");
  }
  for (const [role, id] of Object.entries(value) as [string, unknown][]) {
    if (!(TASK_ROLES as readonly string[]).includes(role)) throw new Error(`Unknown task role: ${role}`);
    if (typeof id !== "string" || !HOST_ID.test(id)) throw new Error(`Invalid host ID for task role: ${role}`);
  }
  return { ...value } as TaskHosts;
}

export function selectTaskHost(
  assignments: TaskHosts,
  hosts: readonly HostProfile[],
  role: TaskRole,
  author?: string,
): HostProfile | undefined {
  const id = decide<string | null>("taskHostId", assignments,
    hosts.map(({ id, provider }) => ({ id, provider })), role, author);
  if (id === null || !Object.values(assignments).includes(id)) return undefined;
  return hosts.find(host => host.id === id);
}
