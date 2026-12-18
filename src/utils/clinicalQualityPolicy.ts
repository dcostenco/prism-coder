/**
 * The clinical quality check on a local answer and the plan scaffold. Both decisions run in the pinned decision module, reading the served
 * clinical-quality values; this client formats the section count. Raise only: a pass, or a full section count, is never a clinical
 * endorsement, and a credentialed BCBA decides whether a plan is adequate.
 */
import { decide, served } from "./thinPolicy.js";

export interface ClinicalSectionReport {
    /** Sections the request called for. */
    required: number;
    /** Sections detected in the output. */
    present: number;
    /** Names of the sections not detected, stable order. */
    missing: string[];
}

export interface ClinicalQualityResult {
    pass: boolean;
    reason?: string;
    /** Present whenever the gate RAN, pass or fail. A count, never a verdict. */
    sections?: ClinicalSectionReport;
}

const safetyValue = (key: string): unknown => served<unknown>("routing-safety", key);

/** The clinical quality check of `output` for `prompt` (decision module). `pass: true` means nothing was detected, never an endorsement. */
export function passesClinicalQualityGate(prompt: string, output: string): ClinicalQualityResult {
    return decide<ClinicalQualityResult>("clinicalQualityGate", safetyValue, prompt, output);
}

/** Compact, raise-only header fragment. Counts only — never a verdict word. */
export function formatClinicalSections(s: ClinicalSectionReport): string {
    const base = `clinical_sections=${s.present}/${s.required}`;
    return s.missing.length ? `${base} missing:${s.missing.join(",")}` : base;
}

/** The plan scaffold for `prompt`, or undefined when no plan was requested (decision module). */
export function clinicalPlanScaffold(prompt: string): string | undefined {
    return decide<string | undefined>("clinicalPlanScaffold", safetyValue, prompt);
}
