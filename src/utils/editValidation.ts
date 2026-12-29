/** Advisory syntax information only. It cannot authorize edits or replace the quality gate. */
const reasons = {
    valid: ["parsed"],
    invalid: ["syntax_error"],
    unchecked: ["parser_unavailable", "parser_error", "timeout", "unsupported", "incomplete_context", "limit", "output_replaced", "not_checked"],
};
type Status = keyof typeof reasons;
export interface TargetCheck { id: number; status: Status; reason: string }
export interface EditValidation { version: 1; status: Status; targets: TargetCheck[] }
export const editValidationSchema = {
    type: "object", additionalProperties: false, required: ["version", "status", "targets"],
    properties: {
        version: { type: "integer", const: 1 },
        status: { type: "string", enum: Object.keys(reasons) },
        targets: { type: "array", items: {
            type: "object", additionalProperties: false, required: ["id", "status", "reason"],
            properties: {
                id: { type: "integer", minimum: 0 },
                status: { type: "string", enum: Object.keys(reasons) },
                reason: { type: "string", enum: Object.values(reasons).flat() },
            },
        } },
    },
};

export function summarizeEdits(checks: readonly TargetCheck[]): EditValidation {
    const targets: TargetCheck[] = [];
    const seen = new Set<number>();
    for (const { id, status, reason } of checks) {
        if (!Number.isSafeInteger(id) || id < 0 || seen.has(id) ||
            typeof status !== "string" || !Object.hasOwn(reasons, status) || !reasons[status].includes(reason)) {
            throw new Error("Invalid edit diagnostics");
        }
        seen.add(id);
        targets.push({ id, status, reason });
    }
    const status = targets.some(t => t.status === "invalid") ? "invalid" :
        !targets.length || targets.some(t => t.status === "unchecked") ? "unchecked" : "valid";
    return { version: 1, status, targets };
}
