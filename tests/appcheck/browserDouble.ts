/**
 * In-memory browser double for appcheck tests (no real browser). Requests go through the engine's own route handler,
 * so identity, publication and delivery logic run as they would in a browser. `launchable` also serves as the browser
 * a fake LaunchFn returns.
 */
import { vi } from "vitest";
import type { Browser } from "playwright-core";

export const ORIGIN = "http://127.0.0.1:1";
const M390 = { width: 390, height: 844, dpr: 3, touch: true, layout_width: 390 };
export type Served = { status: number; body?: string; headers?: Record<string, string> };
type Handler = (route: unknown) => Promise<void>;
export type Hit = { isTarget: boolean; enabled: boolean; role: string; hit: { box: { x: number; y: number; w: number; h: number }; role: string; enabled: boolean } | null };

export function double(o: {
    origin?: string;
    serve?: (path: string, n: number) => Served;
    newContext?: (ctx: unknown) => Promise<unknown>;
    goto?: (path: string, load: (p: string) => Promise<number>) => Promise<unknown>;
    count?: (name: string) => Promise<number>;
    fulfill?: (path: string) => Promise<void>;
    close?: () => Promise<void>;
    hit?: () => Hit;
    onTap?: () => void;
    version?: () => string;
} = {}) {
    const origin = o.origin ?? ORIGIN;
    let handler!: Handler, wsHandler!: (ws: unknown) => void;
    const listeners: Record<string, () => void> = {};
    const hits = new Map<string, number>();
    const request = async (path: string, nav = false) => {
        const n = (hits.get(path) ?? 0) + 1; hits.set(path, n);
        const r = (o.serve ?? (() => ({ status: 200 })))(path, n);
        await handler({
            request: () => ({ url: () => origin + path, isNavigationRequest: () => nav }),
            fetch: async () => ({ status: () => r.status, body: async () => Buffer.from(r.body ?? "x"), headers: () => r.headers ?? {} }),
            fulfill: () => (o.fulfill ?? (async () => {}))(path),
            abort: async () => {},
        });
        return r.status;
    };
    const load = async (p: string) => request(p, true);
    const close = vi.fn(o.close ?? (async () => {}));
    const loc = (name: string): unknown => ({
        filter: () => loc(name), first: () => loc(name), count: () => (o.count ?? (async () => 1))(name),
        boundingBox: async () => ({ x: 0, y: 0, width: 10, height: 10 }),
        evaluate: async () => (o.hit ?? (() => ({ isTarget: true, enabled: true, role: "button", hit: null })))(),
        waitFor: async () => { if ((await (o.count ?? (async () => 1))(name)) === 0) throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); },
    });
    const page = {
        on: (ev: string, f: () => void) => { listeners[ev] = f; }, setDefaultTimeout: () => {},
        goto: async (url: string) => {
            const path = new URL(url).pathname;
            if (o.goto) return o.goto(path, load);
            const status = await load(path);
            return { status: () => status };
        },
        evaluate: async () => M390, getByRole: (_r: string, x: { name: string }) => loc(x.name), touchscreen: { tap: async () => { o.onTap?.(); } },
    };
    const ctx = {
        routeWebSocket: async (_m: unknown, h: (ws: unknown) => void) => { wsHandler = h; },
        route: async (_p: unknown, h: Handler) => { handler = h; },
        newPage: async () => page, close,
    };
    const browserClose = vi.fn(async () => {});
    const browser = { newContext: () => (o.newContext ? o.newContext(ctx) : Promise.resolve(ctx)), version: o.version ?? (() => "159.0.8154.59"), close: browserClose } as unknown as Browser;
    return {
        browser, ctx, close, browserClose, request,
        emit: (ev: string) => listeners[ev]?.(),
        ws: (url: string) => wsHandler({ url: () => url, close: async () => {}, connectToServer: () => {} }),
    };
}

/** A synthetic journey for the public tests (deliberately not the private demonstration): List shown, Details hidden;
 *  activate Next; Details appears. */
const role = (r: "heading" | "button", name: string) => ({ by: "role" as const, role: r, name });
export const JOURNEY = { steps: [
    { op: "goto" as const, path: "/list.html" },
    { op: "check" as const, expect: { kind: "visible" as const, locator: role("heading", "List") } },
    { op: "check" as const, expect: { kind: "hidden" as const, locator: role("heading", "Details") } },
    { op: "activate" as const, locator: role("button", "Next") },
    { op: "wait_for" as const, locator: role("heading", "Details"), deadline_ms: 2000 },
    { op: "check" as const, expect: { kind: "visible" as const, locator: role("heading", "Details") } },
] };
export const PINNED = ["/list.html", "/list.css"];
export const SIGNATURE = { step_index: 3, category: "tap_intercepted", transition_occurred: false };
