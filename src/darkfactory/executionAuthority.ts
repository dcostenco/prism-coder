import {
  registerFactoryAuthority,
  isFactoryAuthorized,
  claimFactoryLease,
  readFactoryRecord,
  stopFactoryRecord,
  DEFAULT_FACTORY_LEASE_MS,
  FACTORY_LEASE_RENEW_MS,
  type FactoryAuthorityPipeline,
  type FactoryRecord,
} from "../storage/configStorage.js";
import { PRISM_USER_ID } from "../config.js";
import { debugLog } from "../utils/logger.js";
import type { PipelineState, PipelineStatus, StorageBackend } from "../storage/interface.js";

export { DEFAULT_FACTORY_LEASE_MS, FACTORY_LEASE_RENEW_MS };
export type ExecutionAuthorityPipeline = FactoryAuthorityPipeline;
export type PipelineRecord = FactoryRecord;
export const STOPPED_ON_SERVER = 'The server reports that this job was stopped.';

export async function registerPipelineAuthority(pipeline: ExecutionAuthorityPipeline): Promise<string> {
  return registerFactoryAuthority(pipeline);
}
export async function isPipelineAuthorized(pipeline: ExecutionAuthorityPipeline): Promise<boolean> {
  return isFactoryAuthorized(pipeline);
}
export async function claimPipelineLease(pipeline: ExecutionAuthorityPipeline) {
  return claimFactoryLease(pipeline);
}
export async function readPipelineRecord(id: string): Promise<PipelineRecord | null> {
  return readFactoryRecord(id);
}

/** The server's row as a status answer shows it: how far the job is comes from the record on this computer. */
export async function withLocalRecord(id: string, row: PipelineState): Promise<PipelineState & { status_note?: string }> {
  // The note is this computer's: one that the server sends along is not shown.
  const asSent = { ...row, status_note: undefined };
  let record: PipelineRecord | null;
  let changed: boolean;
  try {
    record = await readPipelineRecord(id);
    if (!record) return asSent;
    // An unreadable start time has no fingerprint to compare.
    changed = row.id !== id || !Number.isFinite(Date.parse(row.started_at)) || !(await isPipelineAuthorized(row));
  } catch (error) {
    debugLog(`[DarkFactory] Could not read the record of pipeline ${id}: ${error instanceof Error ? error.message : String(error)}`);
    return asSent;
  }
  const endedHere = ['COMPLETED', 'FAILED', 'ABORTED'].includes(record.status);
  // A job that runs while its record is still PENDING is run by a window with an older version, which keeps no record.
  const progress = record.status === 'PENDING' && row.status !== 'PENDING' && !changed ? row : record;
  // A stop from the server keeps the server's reason, also after this computer has recorded it.
  const serverStop = ['ABORTED', 'FAILED'].includes(row.status)
    && (!endedHere || (record.status === row.status && record.error === STOPPED_ON_SERVER));
  const notes = [
    changed && "The server's copy of this job was changed after it was approved. This computer does not run it.",
    endedHere && row.status !== record.status && `This job has ended on this computer. The server still shows ${row.status}.`,
    !endedHere && row.status === 'COMPLETED' && 'This computer has no record of a passed final test. A window with an older Prism version may have finished the job; if not, check the result yourself.',
  ];
  return {
    ...row,
    status: endedHere ? record.status : row.status,
    current_step: progress.current_step,
    iteration: progress.iteration,
    error: serverStop ? row.error : progress.error,
    status_note: notes.filter(Boolean).join(' ') || undefined,
  };
}

export type StopOutcome =
  | { kind: "aborted" | "stopped-here" | "not-found" | "not-ready" }
  | { kind: "ended"; status: PipelineStatus };

/** Stop from the tool or the dashboard: this computer first, which needs no server, then the server. */
export async function stopPipeline(id: string, reason: string, openStorage: () => Promise<StorageBackend | null>): Promise<StopOutcome> {
  const report = (what: string) => (error: unknown) => {
    console.error(`[DarkFactory] ${what} for pipeline ${id}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  };
  const here = await stopFactoryRecord(id, reason).catch(report("Could not record the stop"));
  const record = here?.record;

  async function tellServer(): Promise<StopOutcome> {
    const storage = await openStorage();
    if (!storage) return { kind: "not-ready" };
    const row = await storage.getPipeline(id, PRISM_USER_ID);
    // Nothing is saved for a missing row, which the store would insert again, or on the row of another job.
    if (!row || row.id !== id) return { kind: "not-found" };
    if (["COMPLETED", "FAILED", "ABORTED"].includes(row.status)) return { kind: "ended", status: row.status };
    await storage.savePipeline({
      ...row,
      status: record?.status ?? "ABORTED",
      current_step: record?.current_step ?? row.current_step,
      error: record ? record.error : reason,
    });
    return { kind: "aborted" };
  }

  if (!record) return tellServer();
  const told = await tellServer().catch(report("Could not tell the server about the stop"));
  if (!here.endedNow) return { kind: "ended", status: record.status };
  return told?.kind === "aborted" || told?.kind === "ended" ? told : { kind: "stopped-here" };
}
