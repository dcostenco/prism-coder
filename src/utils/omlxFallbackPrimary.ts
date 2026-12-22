/** Gives the saved oMLX primary used for fallback validation and the dashboard; it does not predict which backend a request selects. */
import { resolveLocalCodingModel, type LocalCodingSettings, type LocalCodingRole } from "./localCodingSettings.js";
import type { ExecutionAssignments } from "./executionRoles.js";

export function omlxFallbackPrimary(settings: Pick<LocalCodingSettings, "model" | "models">, assignments: ExecutionAssignments, role: LocalCodingRole): string | null {
    const assignment = assignments[role];
    if (assignment && "runtime" in assignment && assignment.runtime === "omlx") return assignment.model;
    return resolveLocalCodingModel(settings, "omlx", role) ?? null;
}
