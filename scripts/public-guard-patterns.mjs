/**
 * The pre-push public guard's patterns, shared with anything that must keep its
 * own output from tripping that guard (scripts/floor-corpus.mjs). One list, here.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const GENERIC = [
    { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: "private key block" },
    { re: /eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, why: "JWT-shaped token" },
    { re: /\b(sk|rk|pk)-[A-Za-z0-9]{20,}\b/, why: "API-key-shaped token" },
    { re: /\bsynalux_sk_[A-Za-z0-9]+/, why: "Synalux API token" },
    { re: /\b(api[_-]?key|secret|password|access[_-]?token)\b['"]?\s*[:=]\s*['"][^'"\n]{12,}['"]/i,
      why: "credential assignment with a literal value" },
    { re: /\/Users\/[a-z0-9_-]+\//i, why: "home-directory path (machine/context disclosure)" },
    { re: /\bsupabase\.co\/(project|dashboard)\/[a-z]{20}\b/, why: "infrastructure project reference" },
    { re: /https?:\/\/[a-z]{20}\.supabase\.co/, why: "infrastructure project URL" },
];

// ── Machine-local markers: the terms too sensitive to commit here ────────────
export function localMarkers() {
    const path = process.env.PRISM_PRIVATE_MARKERS_FILE ?? join(homedir(), ".prism-mcp", "private-markers.txt");
    if (!existsSync(path)) return { path, markers: [] };
    const markers = readFileSync(path, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
    return { path, markers };
}
