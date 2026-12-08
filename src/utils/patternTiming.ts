/**
 * Times regular expressions from a policy artifact WITHOUT being able to hang the process.
 *
 * A match cannot be interrupted once it starts on the thread that runs it, so the timing runs in a worker thread and the caller
 * waits on a shared flag with a hard timeout (Atomics.wait, so the load stays synchronous). A pattern that does not finish inside
 * the hard timeout kills the worker and the artifact is not loaded. Inside the worker each pattern is run against its strings
 * up to three times and judged by its BEST run, so one garbage-collection pause or a busy machine does not reject a fast pattern
 * while a genuinely slow one is slow every time.
 */
import { Worker } from "node:worker_threads";

/** One pattern and the strings it is timed against. */
export interface TimingJob { source: string; strings: readonly string[] }

const WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const { jobs, sab, budgetMs } = workerData;
const flag = new Int32Array(sab);
let verdict = 1;
try {
    outer: for (const job of jobs) {
        const re = new RegExp(job.source, "giu");
        for (const text of job.strings) {
            let best = Infinity;
            for (let attempt = 0; attempt < 3; attempt++) {
                re.lastIndex = 0;
                const began = performance.now();
                let guard = 0, m;
                while (guard++ < 200 && (m = re.exec(text)) !== null) { if (m[0] === "") re.lastIndex++; }
                best = Math.min(best, performance.now() - began);
                if (best <= budgetMs) break;
            }
            if (best > budgetMs) { verdict = 2; break outer; }
        }
    }
} catch (error) { verdict = 3; }
Atomics.store(flag, 0, verdict);
Atomics.notify(flag, 0);
const { parentPort } = require("node:worker_threads");
if (parentPort) parentPort.postMessage(verdict);
`;

export const PATTERN_BUDGET_MS = 50;
export const PATTERN_HARD_TIMEOUT_MS = 5_000;

/** True only when every pattern finished every string within budget (best run) and the whole run inside the hard timeout. Never throws, never hangs. */
export function patternsAreFast(jobs: readonly TimingJob[], budgetMs = PATTERN_BUDGET_MS, hardTimeoutMs = PATTERN_HARD_TIMEOUT_MS): boolean {
    if (jobs.length === 0) return true;
    let worker: Worker | undefined;
    try {
        const flag = new Int32Array(new SharedArrayBuffer(4));
        worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { jobs, sab: flag.buffer, budgetMs } });
        const waited = Atomics.wait(flag, 0, 0, hardTimeoutMs);
        return waited !== "timed-out" && Atomics.load(flag, 0) === 1;
    } catch { return false; }
    finally { void worker?.terminate().catch(() => undefined); }
}

/** The same check without blocking the caller's thread: resolves true only when the worker reports every pattern fast, false on a slow pattern, an error or the hard timeout. */
export function patternsAreFastAsync(jobs: readonly TimingJob[], budgetMs = PATTERN_BUDGET_MS, hardTimeoutMs = PATTERN_HARD_TIMEOUT_MS): Promise<boolean> {
    if (jobs.length === 0) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
        let worker: Worker | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (ok: boolean) => { clearTimeout(timer); void worker?.terminate().catch(() => undefined); resolve(ok); };
        try {
            const flag = new Int32Array(new SharedArrayBuffer(4));
            worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { jobs, sab: flag.buffer, budgetMs } });
            worker.once("message", verdict => done(verdict === 1));
            worker.once("error", () => done(false));
            worker.once("exit", () => done(false));   // a worker that dies without a verdict is a failed timing (after a verdict this is a no-op)
            timer = setTimeout(() => done(false), hardTimeoutMs);
            timer.unref?.();
        } catch { done(false); }
    });
}
