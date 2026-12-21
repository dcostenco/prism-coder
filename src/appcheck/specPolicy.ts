/**
 * prism_app_check input policy: what may be checked and how. Refusals happen here,
 * before any browser or request exists. The first supported case is a plain-HTTP application on one loopback origin;
 * spec paths are same-origin absolute paths. Returns a normalized spec containing only known fields, ready for
 * specDigest.
 */
export const ROLES = ["button", "link", "heading", "checkbox", "radio", "textbox", "tab", "menuitem", "listitem", "dialog", "region", "img", "navigation", "main", "complementary", "banner", "contentinfo", "alert"] as const;
export type Role = (typeof ROLES)[number];
export type Locator =
    | { by: "role"; role: Role; name: string }
    | { by: "label"; label: string }
    | { by: "text"; text: string }
    | { by: "testid"; testid: string };
export type Expectation =
    | { kind: "visible" | "hidden"; locator: Locator }
    | { kind: "path_is"; path: string }
    | { kind: "text_contains"; locator: Locator; text: string }
    | { kind: "count"; locator: Locator; n: number };
export type Step =
    | { op: "goto"; path: string }
    | { op: "check"; expect: Expectation }
    | { op: "activate"; locator: Locator }
    | { op: "wait_for"; locator: Locator; deadline_ms: number }
    | { op: "wait_for"; path: string; deadline_ms: number };
export interface Spec { steps: Step[] }

export const MAX_STEPS = 50;
export const MAX_TEXT = 200;
export const MAX_COUNT = 1000;
export const MAX_DEADLINE_MS = 30_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Operations in the vocabulary that are not implemented until a frozen pilot case needs them. */
const DEFERRED_OPS = new Set(["fill", "press"]);

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every(k => keys.includes(k));
const text = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT;

/** A same-origin absolute path with optional query: "/…", no scheme, no protocol-relative "//", no fragment, no backslashes, no dot
 *  segments, no control characters, and already in URL-serialized form (e.g. "%20", not a space). Paths compare as pathname plus search everywhere (navigation, path_is, wait_for). */
export function validPath(p: unknown): p is string {
    if (typeof p !== "string" || p.length === 0 || p.length > 512 || !p.startsWith("/") || p.startsWith("//")) return false;
    if (/[#\\\u0000-\u001f\u007f]/.test(p)) return false;
    const pathOnly = p.split("?")[0];
    if (pathOnly.split("/").some(seg => seg === "." || seg === ".." || /^%2e(%2e)?$/i.test(seg) || seg === ".%2e" || seg === "%2e.")) return false;
    // Only the browser's own serialization is accepted, so validation, navigation and observation compare the same string.
    const u = new URL(p, "http://127.0.0.1");
    return u.pathname + u.search === p;
}

/** The bound target: an exact http origin on a loopback host (scheme + host + effective port) and a start path. */
export function validateTarget(origin: unknown, start: unknown): Result<{ origin: string; start: string }> {
    if (typeof origin !== "string") return fail("origin_not_string");
    let u: URL;
    try { u = new URL(origin); } catch { return fail("origin_unparseable"); }
    if (u.protocol !== "http:") return fail("origin_not_http");
    if (!LOOPBACK.has(u.hostname)) return fail("origin_not_loopback");
    if (u.username || u.password) return fail("origin_has_credentials");
    if (origin.replace(/\/$/, "") !== u.origin) return fail("origin_has_path");
    if (!validPath(start)) return fail("start_invalid");
    return { ok: true, value: { origin: u.origin, start } };
}

function locator(v: unknown): Locator | null {
    if (!isObj(v)) return null;
    if (v.by === "role" && onlyKeys(v, ["by", "role", "name"]) && (ROLES as readonly unknown[]).includes(v.role) && text(v.name)) return { by: "role", role: v.role as Role, name: v.name as string };
    if (v.by === "label" && onlyKeys(v, ["by", "label"]) && text(v.label)) return { by: "label", label: v.label as string };
    if (v.by === "text" && onlyKeys(v, ["by", "text"]) && text(v.text)) return { by: "text", text: v.text as string };
    if (v.by === "testid" && onlyKeys(v, ["by", "testid"]) && text(v.testid)) return { by: "testid", testid: v.testid as string };
    return null;
}

function expectation(v: unknown): Expectation | null {
    if (!isObj(v)) return null;
    if ((v.kind === "visible" || v.kind === "hidden") && onlyKeys(v, ["kind", "locator"])) { const l = locator(v.locator); return l && { kind: v.kind, locator: l }; }
    if (v.kind === "path_is" && onlyKeys(v, ["kind", "path"]) && validPath(v.path)) return { kind: "path_is", path: v.path };
    if (v.kind === "text_contains" && onlyKeys(v, ["kind", "locator", "text"]) && text(v.text)) { const l = locator(v.locator); return l && { kind: "text_contains", locator: l, text: v.text as string }; }
    if (v.kind === "count" && onlyKeys(v, ["kind", "locator", "n"]) && Number.isInteger(v.n) && (v.n as number) >= 0 && (v.n as number) <= MAX_COUNT) { const l = locator(v.locator); return l && { kind: "count", locator: l, n: v.n as number }; }
    return null;
}

export function validateSpec(input: unknown): Result<Spec> {
    if (!isObj(input) || !onlyKeys(input, ["steps"]) || !Array.isArray(input.steps)) return fail("spec_shape");
    const raw = input.steps;
    if (raw.length === 0 || raw.length > MAX_STEPS) return fail("spec_step_count");
    const steps: Step[] = [];
    for (const [i, s] of raw.entries()) {
        if (!isObj(s)) return fail(`step_${i}_shape`);
        if (typeof s.op === "string" && DEFERRED_OPS.has(s.op)) return fail(`step_${i}_op_not_implemented`);
        if (s.op === "goto" && onlyKeys(s, ["op", "path"]) && validPath(s.path)) { steps.push({ op: "goto", path: s.path }); continue; }
        if (s.op === "check" && onlyKeys(s, ["op", "expect"])) { const e = expectation(s.expect); if (e) { steps.push({ op: "check", expect: e }); continue; } }
        if (s.op === "activate" && onlyKeys(s, ["op", "locator"])) { const l = locator(s.locator); if (l) { steps.push({ op: "activate", locator: l }); continue; } }
        const deadlineOk = Number.isInteger(s.deadline_ms) && (s.deadline_ms as number) >= 1 && (s.deadline_ms as number) <= MAX_DEADLINE_MS;
        if (s.op === "wait_for" && deadlineOk && onlyKeys(s, ["op", "locator", "deadline_ms"])) {
            const l = locator(s.locator); if (l) { steps.push({ op: "wait_for", locator: l, deadline_ms: s.deadline_ms as number }); continue; }
        }
        if (s.op === "wait_for" && deadlineOk && onlyKeys(s, ["op", "path", "deadline_ms"]) && validPath(s.path)) { steps.push({ op: "wait_for", path: s.path, deadline_ms: s.deadline_ms as number }); continue; }
        return fail(`step_${i}_invalid`);
    }
    if (steps[0].op !== "goto") return fail("first_step_not_goto");
    return { ok: true, value: { steps } };
}
