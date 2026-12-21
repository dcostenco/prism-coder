/** prism_app_check input policy: the bound target and the spec, refused before any browser or request exists. */
import { describe, expect, it } from "vitest";
import { validateSpec, validateTarget, validPath } from "../../src/appcheck/specPolicy.js";

const cont = { by: "role", role: "button", name: "Continue" };
const review = { by: "role", role: "heading", name: "Review" };
const good = { steps: [
    { op: "goto", path: "/cart.html" },
    { op: "check", expect: { kind: "hidden", locator: review } },
    { op: "activate", locator: cont },
    { op: "wait_for", locator: review, deadline_ms: 2500 },
    { op: "check", expect: { kind: "visible", locator: review } },
] };

describe("validateTarget", () => {
    it("accepts an exact http loopback origin and a start path", () => {
        expect(validateTarget("http://127.0.0.1:47801", "/cart.html")).toEqual({ ok: true, value: { origin: "http://127.0.0.1:47801", start: "/cart.html" } });
        expect(validateTarget("http://localhost:3000/", "/").ok).toBe(true);
        expect(validateTarget("http://[::1]:8080", "/a?b=1").ok).toBe(true);
    });
    it("refuses anything else", () => {
        for (const [o, s, r] of [
            ["https://127.0.0.1:1", "/", "origin_not_http"], ["http://example.com", "/", "origin_not_loopback"], ["http://10.0.0.5:80", "/", "origin_not_loopback"],
            ["http://127.0.0.1:1/app", "/", "origin_has_path"], ["http://u:p@127.0.0.1:1", "/", "origin_has_credentials"], ["file:///etc", "/", "origin_not_http"],
            ["not a url", "/", "origin_unparseable"], ["http://127.0.0.1:1", "cart", "start_invalid"], ["http://127.0.0.1:1", "//evil.test/x", "start_invalid"],
        ] as const) expect(validateTarget(o, s), `${o} ${s}`).toEqual({ ok: false, reason: r });
    });
});

describe("validPath", () => {
    it("allows plain absolute paths with query strings and refuses traversal, schemes and control characters", () => {
        for (const p of ["/", "/cart.html", "/a/b?x=1"]) expect(validPath(p), p).toBe(true);
        for (const p of ["", "cart", "//host/x", "/a/../b", "/./a", "/%2e%2e/x", "/a\\b", "/a\nb", "http://x/y", "/a#frag", "/a?b=1#c", "/a b", "/é", "/a?b c"]) expect(validPath(p), p).toBe(false);
        for (const p of ["/a%20b", "/%C3%A9", "/a?b=%20"]) expect(validPath(p), p).toBe(true);
    });
});

describe("validateSpec", () => {
    it("accepts the demonstration spec and returns only known fields", () => {
        const r = validateSpec(good);
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.value).toEqual(good);
    });
    it("accepts wait_for on a path and refuses it with a fragment", () => {
        expect(validateSpec({ steps: [{ op: "goto", path: "/" }, { op: "wait_for", path: "/review", deadline_ms: 1000 }] }).ok).toBe(true);
        expect(validateSpec({ steps: [{ op: "goto", path: "/" }, { op: "wait_for", path: "/review#x", deadline_ms: 1000 }] })).toEqual({ ok: false, reason: "step_1_invalid" });
    });
    it("refuses deferred operations, unknown fields, bad locators and an initial non-goto step", () => {
        const bad = (steps: unknown[]) => validateSpec({ steps });
        expect(bad([{ op: "goto", path: "/" }, { op: "fill", locator: cont, text: "x" }])).toEqual({ ok: false, reason: "step_1_op_not_implemented" });
        expect(bad([{ op: "goto", path: "/" }, { op: "press", key: "Enter" }])).toEqual({ ok: false, reason: "step_1_op_not_implemented" });
        expect(bad([{ op: "goto", path: "/", extra: 1 }])).toEqual({ ok: false, reason: "step_0_invalid" });
        expect(bad([{ op: "goto", path: "/" }, { op: "activate", locator: { by: "css", css: "#x" } }])).toEqual({ ok: false, reason: "step_1_invalid" });
        expect(bad([{ op: "goto", path: "/" }, { op: "activate", locator: { by: "role", role: "marquee", name: "x" } }])).toEqual({ ok: false, reason: "step_1_invalid" });
        expect(bad([{ op: "goto", path: "/" }, { op: "eval", js: "1" }])).toEqual({ ok: false, reason: "step_1_invalid" });
        expect(bad([{ op: "activate", locator: cont }])).toEqual({ ok: false, reason: "first_step_not_goto" });
        expect(bad([{ op: "goto", path: "https://example.com/" }])).toEqual({ ok: false, reason: "step_0_invalid" });
        expect(bad([{ op: "goto", path: "/" }, { op: "wait_for", locator: review, deadline_ms: 60_000 }])).toEqual({ ok: false, reason: "step_1_invalid" });
        expect(validateSpec({ steps: [] })).toEqual({ ok: false, reason: "spec_step_count" });
        expect(validateSpec({ steps: Array(51).fill({ op: "goto", path: "/" }) })).toEqual({ ok: false, reason: "spec_step_count" });
        expect(validateSpec({ steps: good.steps, extra: true })).toEqual({ ok: false, reason: "spec_shape" });
    });
});
