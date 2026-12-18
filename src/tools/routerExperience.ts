
import type { StorageBackend } from "../storage/interface.js";
import { debugLog } from "../utils/logger.js";
import { decide, served } from "../utils/thinPolicy.js";

/** Max bias adjustment allowed from experience (±) */
export interface ExperienceBiasResult {
  bias: number;
  sampleCount: number;
  rationale: string;
}

/** The routing bias from this project's recent ledger entries. The client reads the entries (as many, in the order, the decision module
 *  asks); the module computes the bias. A ledger that cannot be read gives no bias. */
export async function getExperienceBias(
  project: string,
  taskKeywords: string[],
  storageBackend: StorageBackend
): Promise<ExperienceBiasResult> {
  const featureValue = (key: string): unknown => served<unknown>("routing-feature", key);
  // Nothing to read or nothing to match: the module's no-data answer (no entries, no keywords), the RC's zero result.
  if (!project || taskKeywords.length === 0) return decide<ExperienceBiasResult>("taskExperienceBias", featureValue, [], []);
  const shape = decide<{ order: string; limit: number }>("taskExperienceFetch", featureValue);
  let entries: Array<Record<string, unknown>>;
  try {
    entries = await storageBackend.getLedgerEntries({ project: `eq.${project}`, order: shape.order, limit: shape.limit }) as Array<Record<string, unknown>>;
  } catch (error) {
    debugLog(`[task_router] Error reading experience entries: ${error}`);
    entries = [];
  }
  return decide<ExperienceBiasResult>("taskExperienceBias", featureValue, entries, taskKeywords);
}
