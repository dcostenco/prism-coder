/**
 * prism_app_check browser engine. Scope: process launch, origin
 * confinement and interaction. Launches the user's installed Chrome or Edge through playwright-core (never a download,
 * never a personal profile), runs a validated spec in a fresh context and returns an observation record.
 *
 * Verdict precedence: cancelled / timeout / engine error → refused target → incomplete evidence → failed → passed.
 * Only an explicit negative observation is an application failure; a rejected browser operation never is. One absolute
 * deadline covers launch and execution. The record holds numbers, enums, digests and element descriptors; report.ts
 * decides what leaves the process. No exception text leaves this module.
 */
import { createHash } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page, type Locator as PwLocator } from "playwright-core";
import type { Expectation, Locator, Spec } from "./specPolicy.js";

import { CONFIGS, type ConfigId } from "./configs.js";
export { CONFIGS, type ConfigId };
export const CHANNELS = ["chrome", "msedge"] as const;
export type Channel = (typeof CHANNELS)[number];
export const SETTLE_QUIET_MS = 2_000;
export const SETTLE_CAP_MS = 5_000;
/** The only start-window non-200 response tolerated: a browser's own favicon probe. */
const INCIDENTAL_PATHS = new Set(["/favicon.ico"]);

export type Category = "tap_intercepted" | "element_disabled" | "no_transition" | "element_missing" | "not_visible" | "http_error" | "transport_failed" | "script_error";
type Box = { x: number; y: number; w: number; h: number };
type Part = { box: Box; role: string; enabled: boolean };

/** Thrown only inside this module to stop a run; never escapes. */
class Stop extends Error { constructor(readonly kind: "cancelled" | "timeout" | "engine_error") { super(kind); } }

/** Throws when the run is cancelled or past its absolute deadline. */
function alive(signal: AbortSignal | undefined, deadlineAt: number): void {
    if (signal?.aborted) throw new Stop("cancelled");
    if (Date.now() >= deadlineAt) throw new Stop("timeout");
}

/** Settles first among the promise, an abort and the absolute deadline. A value arriving after either goes to `onLate`. */
function guard<T>(p: Promise<T>, signal: AbortSignal | undefined, deadlineAt: number, onLate?: (v: T) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (f: () => void) => { if (!settled) { settled = true; clearTimeout(t); signal?.removeEventListener("abort", onAbort); f(); } };
        const onAbort = () => finish(() => reject(new Stop("cancelled")));
        const t = setTimeout(() => finish(() => reject(new Stop("timeout"))), Math.max(0, deadlineAt - Date.now()));
        // The late-value handler is attached before any early return, so a resource created during an abort is never lost.
        p.then(v => {
            if (!settled && Date.now() >= deadlineAt) finish(() => reject(new Stop("timeout")));
            if (settled) onLate?.(v); else finish(() => resolve(v));
        }, e => finish(() => reject(e)));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

// ─── Launch ─────────────────────────────────────────────────────────────────────────────────────────────────────
export type LaunchFn = (o: { channel: Channel; headless: true }) => Promise<Browser>;
export type LaunchResult =
    | { status: "ok"; browser: Browser; channel: Channel; browser_version: string; launch_ms: number }
    | { status: "no_executor"; tried: Channel[] }
    | { status: "launch_denied"; channel: Channel }
    | { status: "timeout" }
    | { status: "cancelled" };

const NOT_INSTALLED = /distribution '[^']+' is not found|Executable doesn't exist/i;

/** Launches the first installed channel before `deadlineAt` (the run's single absolute deadline). */
export async function launchInstalledBrowser(opts: { deadlineAt: number; signal?: AbortSignal; launch?: LaunchFn; channels?: readonly Channel[] }): Promise<LaunchResult> {
    const launch: LaunchFn = opts.launch ?? (o => chromium.launch(o));
    const tried: Channel[] = [];
    for (const channel of opts.channels ?? CHANNELS) {
        if (opts.signal?.aborted) return { status: "cancelled" };
        if (Date.now() >= opts.deadlineAt) return { status: "timeout" };
        const t0 = Date.now();
        try {
            const browser = await guard(launch({ channel, headless: true }), opts.signal, opts.deadlineAt, late => { void late.close().catch(() => {}); });
            return { status: "ok", browser, channel, browser_version: browser.version(), launch_ms: Date.now() - t0 };
        } catch (e) {
            if (e instanceof Stop) return e.kind === "cancelled" ? { status: "cancelled" } : { status: "timeout" };
            if (NOT_INSTALLED.test(String((e as Error)?.message ?? e))) { tried.push(channel); continue; }
            return { status: "launch_denied", channel };
        }
    }
    return { status: "no_executor", tried };
}

// ─── Execution ──────────────────────────────────────────────────────────────────────────────────────────────────
export interface ExecRequest {
    origin: string;              // validated by specPolicy.validateTarget
    requireVisibility?: boolean;
    spec: Spec;                  // validated by specPolicy.validateSpec
    config: ConfigId;
    /** Acceptance mode only: identity from these paths' delivered bodies; every received same-origin response carries one identical stamp. */
    acceptance?: { pinnedAssets: readonly string[]; publicationHeader: string };
}
export interface StepRecord { i: number; op: Spec["steps"][number]["op"]; ok: boolean; category?: Category }
export interface ExecResult {
    verdict: "passed" | "failed" | "incomplete" | "cancelled" | "timeout" | "refused_target";
    reason: null | "engine_error" | "navigation_refused" | "off_origin_attempt" | "achieved_config_mismatch" | "not_settled" | "start_incomplete"
        | "identity_inconsistent" | "snapshot_incomplete" | "publication_unstamped" | "mixed_publication" | "locator_ambiguous";
    achieved: { width: number; height: number; dpr: number; touch: boolean; layout_width: number } | null;
    achieved_matches_config: boolean;
    steps: StepRecord[];
    failing_step: number | null;
    category: Category | null;
    transition_occurred: boolean;
    interaction: "touchscreen" | "mouse" | null;
    target: Part | null;
    interceptor: Part | null;
    counts: { console_errors: number; transport_failures: number; http_4xx: number; http_5xx: number; off_origin_aborted: number; redirects_refused: number; ws_refused: number };
    start_resources: { bodies: Record<string, string>; digest: string | null; complete: boolean };
    pinned: { digest: string | null; complete: boolean } | null;
    publications: string[];
    ms: number;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export const digestOf = (bodies: Record<string, string>) => sha256(Object.keys(bodies).sort().map(p => `${p}\0${bodies[p]}\n`).join(""));
const pathOf = (u: URL) => u.pathname + u.search;

function pw(page: Page, l: Locator): PwLocator {
    switch (l.by) {
        case "role": return page.getByRole(l.role, { name: l.name, exact: true });
        case "label": return page.getByLabel(l.label, { exact: true });
        case "text": return page.getByText(l.text, { exact: true });
        case "testid": return page.getByTestId(l.testid);
    }
}
const key = (l: Locator) => JSON.stringify(l);

/** An explicit `goto` or an activation starts a new segment; a transition pairs checks just before and just after one activation. */
type Activation = { step: number; target: Part | null; interceptor: Part | null; before: number; after: number };
type Check = { step: number; k: string; kind: string; ok: boolean; seg: number };
/** Bound on closing the context after a run that did not complete (cancelled, timed out, refused, incomplete). */
export const CLEANUP_GRACE_MS = 2_000;
const PUBLICATION_SEQ = /^[1-9]\d{0,8}$/;

/** Runs a validated spec in a fresh context. The engine owns and closes the context; the caller that launched the browser closes it. */
export async function executeSpec(browser: Browser, req: ExecRequest, opts: { deadlineAt: number; signal?: AbortSignal }): Promise<ExecResult> {
    const t0 = Date.now();
    const cfg = CONFIGS[req.config];
    const res: ExecResult = {
        verdict: "incomplete", reason: null, achieved: null, achieved_matches_config: false, steps: [], failing_step: null, category: null,
        transition_occurred: false, interaction: null, target: null, interceptor: null,
        counts: { console_errors: 0, transport_failures: 0, http_4xx: 0, http_5xx: 0, off_origin_aborted: 0, redirects_refused: 0, ws_refused: 0 },
        start_resources: { bodies: {}, digest: null, complete: false }, pinned: req.acceptance ? { digest: null, complete: false } : null, publications: [], ms: 0,
    };
    const received = new Map<string, string>();
    const publications = new Set<string>();
    let unstamped = false, inconsistent = false, deliveryFailed = false, refusedNavigation = false, navTransportFailed = false;
    let startWindowOpen = true, startWindowFailed = false, lastRequestAt = Date.now(), inflight = 0, pageErrorPending = false;
    let ambiguous = false, segment = 0;
    const g = <T>(p: Promise<T>) => guard(p, opts.signal, opts.deadlineAt);
    const check = () => alive(opts.signal, opts.deadlineAt);
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    let context: BrowserContext | null = null;
    let closing: Promise<boolean> | null = null;
    // Cache a close only for a context that exists; Playwright's second close() returns before the first finishes.
    const closeContext = () => (context ? (closing ??= context.close().then(() => true, () => false)) : Promise.resolve(true));
    const onAbort = () => { void closeContext(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    // The single verdict selection: cancelled / timeout / engine error, then a recorded refusal, then the given verdict.
    const finish = (verdict: ExecResult["verdict"], reason: ExecResult["reason"] = null): ExecResult => {
        if (verdict !== "cancelled" && verdict !== "timeout" && reason !== "engine_error") {
            if (refusedNavigation) { verdict = "refused_target"; reason = "navigation_refused"; }
            else if (res.counts.off_origin_aborted > 0 || res.counts.ws_refused > 0 || res.counts.redirects_refused > 0) { verdict = "refused_target"; reason = "off_origin_attempt"; }
        }
        res.verdict = verdict; res.reason = reason; res.publications = [...publications]; res.ms = Date.now() - t0;
        if (verdict !== "failed") { res.failing_step = null; res.category = null; }
        return res;
    };

    const run = async (): Promise<ExecResult> => {
        check();
        // A context that arrives after cancellation or the deadline is closed as soon as it exists.
        context = await guard(browser.newContext({ ...cfg, serviceWorkers: "block", acceptDownloads: false }), opts.signal, opts.deadlineAt, late => { void late.close().catch(() => {}); });
        check();
        const ctx = context;
        // Routing first, before any page exists.
        await g(ctx.routeWebSocket(() => true, ws => {
            if (new URL(ws.url()).host !== new URL(req.origin).host) { res.counts.ws_refused++; void ws.close(); return; }
            ws.connectToServer();
        }));
        await g(ctx.route("**/*", async route => {
            inflight++;
            const inStartWindow = startWindowOpen;
            try {
                const request = route.request();
                const url = new URL(request.url());
                lastRequestAt = Date.now();
                if (url.origin !== req.origin) { res.counts.off_origin_aborted++; await route.abort("blockedbyclient"); return; }
                let resp;
                try { resp = await route.fetch({ maxRedirects: 0 }); }
                catch {   // the application's transport failed: an observation, not an engine fault
                    res.counts.transport_failures++;
                    if (inStartWindow) startWindowFailed = true;
                    if (request.isNavigationRequest()) navTransportFailed = true;
                    await route.abort("failed").catch(() => {});
                    return;
                }
                const status = resp.status();
                if (status >= 300 && status < 400) {        // never handed to the browser: it would follow without routing
                    res.counts.redirects_refused++;
                    if (request.isNavigationRequest()) refusedNavigation = true;
                    await route.abort("blockedbyclient");
                    return;
                }
                if (status >= 400 && status < 500) res.counts.http_4xx++;
                if (status >= 500) res.counts.http_5xx++;
                const body = await resp.body();
                const stamp = req.acceptance ? resp.headers()[req.acceptance.publicationHeader.toLowerCase()] : undefined;
                await route.fulfill({ response: resp, body });
                // Identity is recorded only after the browser received the response; every received response carries the stamp.
                if (req.acceptance) { if (stamp && PUBLICATION_SEQ.test(stamp)) publications.add(stamp); else unstamped = true; }
                const p = pathOf(url), h = sha256(body);
                if (status === 200) {
                    const prev = received.get(p);
                    // A repeated path must deliver the same body where identity applies: the start window, or the whole acceptance run.
                    if (prev !== undefined && prev !== h && (inStartWindow || req.acceptance)) inconsistent = true;
                    received.set(p, h);
                }
                if (inStartWindow) {
                    if (status === 200) res.start_resources.bodies[p] = h;
                    else if (!(status === 404 && INCIDENTAL_PATHS.has(url.pathname))) startWindowFailed = true;
                }
            } catch {   // the engine could not deliver: what the browser received is unknown
                deliveryFailed = true;
                if (inStartWindow) startWindowFailed = true;
                await route.abort("failed").catch(() => {});
            } finally { inflight--; }
        }));
        const page = await g(ctx.newPage());
        page.on("console", m => { if (m.type() === "error") res.counts.console_errors++; });
        page.on("pageerror", () => { res.counts.console_errors++; pageErrorPending = true; });

        const checks: Check[] = [];
        const activations: Activation[] = [];
        const record = (i: number, op: StepRecord["op"], ok: boolean, category?: Category) => {
            // An uncaught page error during a step makes that step a script_error unless it already failed.
            if (pageErrorPending) { pageErrorPending = false; if (ok) { ok = false; category = "script_error"; } }
            res.steps.push(ok ? { i, op, ok } : { i, op, ok, category });
        };
        const activation = (i: number, target: Part | null, interceptor: Part | null) => {
            const before = segment;
            activations.push({ step: i, target, interceptor, before, after: ++segment });
        };
        const remaining = () => opts.deadlineAt - Date.now();
        // Target operations are strict: a match set that changed after counting is ambiguous, never silently narrowed.
        const strictly = <T>(p: Promise<T>) => g(p).catch(e => {
            if (!(e instanceof Stop) && /strict mode violation/i.test(String((e as Error)?.message))) { ambiguous = true; return null; }
            throw e;
        });
        let startPath: string | null = null;

        for (const [i, step] of req.spec.steps.entries()) {
            check();
            page.setDefaultTimeout(Math.max(1, Math.min(remaining(), 15_000)));
            if (step.op === "goto") {
                const first = startPath === null;
                if (!first) segment++;   // an explicit navigation ends the previous activation's comparison
                navTransportFailed = false;
                const navStart = Date.now();
                // A rejected navigation is an application transport failure only with the route's own evidence; otherwise an engine error.
                const r = await g(page.goto(req.origin + step.path, { waitUntil: "load" })).catch(e => {
                    if (e instanceof Stop || !(refusedNavigation || navTransportFailed)) throw e;
                    return null;
                });
                if (refusedNavigation) return finish("refused_target", "navigation_refused");
                if (!r) {
                    if (!navTransportFailed) throw new Stop("engine_error");
                    record(i, "goto", false, "transport_failed");
                    if (first) return finish("incomplete", "start_incomplete");
                    continue;
                }
                const httpError = r.status() >= 400;
                if (first) {
                    startPath = step.path;
                    const a = await g(page.evaluate(() => ({ width: screen.width, height: screen.height, dpr: devicePixelRatio, touch: navigator.maxTouchPoints > 0 && "ontouchstart" in window, layout_width: innerWidth })));
                    // Emulation check on device metrics; the layout width is the page's own choice (no viewport meta → 980 px).
                    res.achieved = a;
                    res.achieved_matches_config = a.width === cfg.viewport.width && a.height === cfg.viewport.height && a.dpr === cfg.deviceScaleFactor && a.touch === cfg.hasTouch;
                    if (!res.achieved_matches_config) return finish("incomplete", "achieved_config_mismatch");
                    // Start identity: after load, no request started for 2 s and none in flight, all within 5 s of navigation start.
                    const cap = navStart + SETTLE_CAP_MS;
                    while (Date.now() - lastRequestAt < SETTLE_QUIET_MS || inflight > 0) {
                        if (Date.now() > cap) return finish("incomplete", "not_settled");
                        await sleep(100);
                        check();
                    }
                    if (Date.now() > cap) return finish("incomplete", "not_settled");   // a slow load can arrive already quiet
                    startWindowOpen = false;
                    if (httpError || startWindowFailed) { record(i, "goto", !httpError, httpError ? "http_error" : undefined); return finish("incomplete", "start_incomplete"); }
                    res.start_resources.complete = Object.hasOwn(res.start_resources.bodies, pathOf(new URL(req.origin + step.path)));
                    res.start_resources.digest = digestOf(res.start_resources.bodies);
                }
                record(i, "goto", !httpError, httpError ? "http_error" : undefined);
            } else if (step.op === "check") {
                const ok = await g(evaluate(page, step.expect));
                checks.push({ step: i, k: "locator" in step.expect ? key(step.expect.locator) : `path:${step.expect.path}`, kind: step.expect.kind, ok, seg: segment });
                record(i, "check", ok, activations.length ? "no_transition" : "not_visible");
            } else if (step.op === "activate") {
                startWindowOpen = false;
                const target = pw(page, step.locator).filter({ visible: true });
                const n = await g(target.count());
                if (n > 1) ambiguous = true;
                const box = n === 1 ? await strictly(target.boundingBox()) : null;
                if (!box) { activation(i, null, null); record(i, "activate", false, "element_missing"); continue; }
                const x = box.x + box.width / 2, y = box.y + box.height / 2;
                const hit = await strictly(target.evaluate((el, [px, py]) => {
                    const h = document.elementFromPoint(px, py);
                    const r = h?.getBoundingClientRect();
                    const enabledOf = (e: Element) => !((e as HTMLButtonElement).disabled || e.getAttribute("aria-disabled") === "true");
                    return {
                        isTarget: !!h && (el === h || el.contains(h)), enabled: enabledOf(el), role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
                        hit: h && r ? { box: { x: r.x, y: r.y, w: r.width, h: r.height }, role: h.getAttribute("role") ?? h.tagName.toLowerCase(), enabled: enabledOf(h) } : null,
                    };
                }, [x, y] as [number, number]));
                if (!hit) { activation(i, null, null); record(i, "activate", false, "element_missing"); continue; }
                if (req.requireVisibility && hit.isTarget && hit.enabled) {
                  const visible = await strictly(
                    target.evaluate((el) => new Promise<boolean>((resolve) => {
                      let settled = false;
                      let timer: ReturnType<typeof setTimeout> | undefined;
                      const finish = (value: boolean) => {
                        if (settled) return;
                        settled = true;
                        if (timer !== undefined) clearTimeout(timer);
                        observer.disconnect();
                        resolve(value);
                      };
                      const observer = new IntersectionObserver(
                        (entries) => {
                          for (const entry of entries) {
                            const e = entry as IntersectionObserverEntry & { isVisible?: boolean };
                            if (e.isVisible === true && e.intersectionRatio >= 1) {
                              finish(true);
                              return;
                            }
                          }
                        },
                        { trackVisibility: true, delay: 100, threshold: 1 } as IntersectionObserverInit & { trackVisibility: boolean; delay: number }
                      );
                      timer = setTimeout(() => finish(false), 1200);
                      observer.observe(el);
                    }))
                  );
                  const stillAtCenter = visible && await strictly(target.evaluate((el, [px, py]) => {
                    if (!el.isConnected) return false;
                    const rect = el.getBoundingClientRect();
                    const cx = rect.left + rect.width / 2;
                    const cy = rect.top + rect.height / 2;
                    if (Math.abs(cx - px) > 0.5 || Math.abs(cy - py) > 0.5) return false;
                    const hit = document.elementFromPoint(px, py);
                    if (!hit || (hit !== el && !el.contains(hit))) return false;
                    if (el.matches(':disabled')) return false;
                    if (el.getAttribute('aria-disabled') === 'true') return false;
                    return true;
                  }, [x, y] as [number, number]));
                  if (!stillAtCenter) {
                    activation(i, { box: { x: box.x, y: box.y, w: box.width, h: box.height }, role: hit.role, enabled: hit.enabled }, null);
                    record(i, "activate", false, "not_visible");
                    break;
                  }
                }
                res.interaction = cfg.hasTouch ? "touchscreen" : "mouse";
                await g(cfg.hasTouch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
                activation(i, { box: { x: box.x, y: box.y, w: box.width, h: box.height }, role: hit.role, enabled: hit.enabled }, hit.isTarget ? null : hit.hit);
                record(i, "activate", hit.enabled && hit.isTarget, !hit.enabled ? "element_disabled" : "tap_intercepted");
            } else if (step.op === "wait_for") {
                const stepTimeout = Math.max(1, Math.min(step.deadline_ms, remaining()));
                const waiting = "locator" in step
                    ? pw(page, step.locator).filter({ visible: true }).first().waitFor({ state: "visible", timeout: stepTimeout })   // any visible match
                    : page.waitForURL(u => pathOf(u) === step.path, { timeout: stepTimeout });
                // A step deadline expiring is a negative observation; the run deadline, cancellation or a browser error is not.
                const ok = await g(waiting).then(() => true, e => {
                    if (e instanceof Stop) throw e;
                    if ((e as Error)?.name === "TimeoutError" && remaining() > 0) return false;
                    throw remaining() <= 0 ? new Stop("timeout") : new Stop("engine_error");
                });
                record(i, "wait_for", ok, activations.length ? "no_transition" : "not_visible");
            }
        }
        // Wait for responses still being delivered, then attribute any uncaught error they caused to the last step.
        while (inflight > 0) { await sleep(50); check(); }
        const last = res.steps.at(-1);
        if (pageErrorPending && last) { pageErrorPending = false; if (last.ok) { last.ok = false; last.category = "script_error"; } }

        check();   // any verdict below is selected only inside the deadline and without cancellation
        if (ambiguous) return finish("incomplete", "locator_ambiguous");
        if (inconsistent) return finish("incomplete", "identity_inconsistent");
        if (!res.start_resources.complete) return finish("incomplete", "start_incomplete");
        if (deliveryFailed) return finish("incomplete", req.acceptance ? "snapshot_incomplete" : "engine_error");
        if (req.acceptance && res.pinned) {
            const pins = req.acceptance.pinnedAssets;
            const all = pins.length > 0 && pins.every(p => received.has(p));
            res.pinned.complete = all;
            res.pinned.digest = all ? digestOf(Object.fromEntries(pins.map(p => [p, received.get(p)!]))) : null;
            if (!all) return finish("incomplete", "snapshot_incomplete");
            if (unstamped) return finish("incomplete", "publication_unstamped");
            if (publications.size !== 1) return finish("incomplete", "mixed_publication");
        }
        // The observation and transition that matter belong to the first failing step's activation (or the last activation).
        const failed = res.steps.find(s => !s.ok);
        const relevant = [...activations].reverse().find(a => failed ? a.step <= failed.i : true) ?? null;
        if (relevant) {
            res.target = relevant.target; res.interceptor = relevant.interceptor;
            const before = checks.filter(c => c.seg === relevant.before && c.kind === "hidden" && c.ok);
            res.transition_occurred = before.some(b => checks.some(c => c.seg === relevant.after && c.kind === "visible" && c.k === b.k && c.ok));
        }
        if (failed) { res.failing_step = failed.i; res.category = failed.category ?? null; return finish("failed"); }
        return finish("passed");
    };

    let out: ExecResult;
    try {
        out = await run();
    } catch (e) {
        const kind = e instanceof Stop ? e.kind : opts.signal?.aborted ? "cancelled" : Date.now() >= opts.deadlineAt ? "timeout" : "engine_error";
        out = kind === "engine_error" ? finish("incomplete", "engine_error") : finish(kind);
    } finally {
        opts.signal?.removeEventListener("abort", onAbort);
    }
    // A completed verdict also needs its context closed inside the deadline; any other outcome gets a short bounded close.
    const completedRun = out.verdict === "passed" || out.verdict === "failed";
    const closed = await guard(closeContext(), undefined, completedRun ? opts.deadlineAt : Date.now() + CLEANUP_GRACE_MS).catch(() => false);
    if (completedRun && opts.signal?.aborted) out = finish("cancelled");
    else if (completedRun && !closed) out = Date.now() >= opts.deadlineAt ? finish("timeout") : finish("incomplete", "engine_error");
    return out;
}

async function evaluate(page: Page, e: Expectation): Promise<boolean> {
    switch (e.kind) {
        case "visible": return (await pw(page, e.locator).filter({ visible: true }).count()) > 0;
        case "hidden": return (await pw(page, e.locator).filter({ visible: true }).count()) === 0;
        case "path_is": return pathOf(new URL(page.url())) === e.path;
        case "text_contains": return (await pw(page, e.locator).allTextContents()).some(t => t.includes(e.text));
        case "count": return (await pw(page, e.locator).count()) === e.n;
    }
}
