/**
 * Local-first defaults shipped with Prism as data (config/local-defaults.json): the local embedding model, the default
 * model of each bring-your-own-key provider, and the managed hosts' economy subagent models. Read once from the package; saved settings and
 * environment overrides always take precedence where each default is used. A missing or malformed file is a packaging error and throws at
 * first use, naming the file.
 */
import { readFileSync } from "node:fs";

export interface LocalDefaults {
    version: 1;
    embedding: { local: { model: string; revision: string }; gemini: string; openai: string; voyage: string };
    text: { anthropic: string; gemini: string; openai: string };
    managed_hosts: { codex_economy_subagent: string; gemini_economy_subagent: string };
}

const FILE = new URL("../../config/local-defaults.json", import.meta.url);
let held: Readonly<LocalDefaults> | null = null;

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

export function parseLocalDefaults(text: string): Readonly<LocalDefaults> {
    const d = JSON.parse(text) as LocalDefaults;
    const ok = d?.version === 1
        && nonEmpty(d.embedding?.local?.model) && nonEmpty(d.embedding?.local?.revision)
        && [d.embedding.gemini, d.embedding.openai, d.embedding.voyage, d.text?.anthropic, d.text?.gemini, d.text?.openai,
            d.managed_hosts?.codex_economy_subagent, d.managed_hosts?.gemini_economy_subagent].every(nonEmpty);
    if (!ok) throw new Error("config/local-defaults.json is malformed");
    return Object.freeze(d);
}

/** The packaged defaults (read on first use). */
export function localDefaults(): Readonly<LocalDefaults> {
    if (held) return held;
    let text: string;
    try { text = readFileSync(FILE, "utf8"); }
    catch { throw new Error("config/local-defaults.json is missing from the Prism package"); }
    held = parseLocalDefaults(text);
    return held;
}
