/**
 * Production wiring for model convergence — real Ollama, real registry.
 *
 * Kept out of cli.ts so the pure logic (utils/modelConverge.ts) stays
 * testable with injected deps, and out of utils/ because this half owns
 * process spawning. `ollama pull` runs with inherited stdio deliberately:
 * a multi-GB download with no progress bar reads as a hang, and ollama's
 * own progress output is better than anything we would reimplement.
 *
 * 1. SINGLE DAEMON TARGET: listTags reads /api/tags from PRISM_LOCAL_LLM_URL
 *    while the spawned `ollama` CLI would otherwise target whatever
 *    OLLAMA_HOST the user's shell had (default localhost). On a machine with
 *    a remote Ollama, convergence would read tags from one daemon and
 *    pull/re-alias against another. The spawn env pins OLLAMA_HOST to the
 *    SAME url the tags came from — one daemon, one truth.
 *
 * 2. NO SILENT MULTI-GB DOWNLOADS: a model whose registry bytes changed means
 *    a large pull on the next converge. The plan is announced up front, with
 *    the --no-models escape hatch named, before any network transfer starts.
 */
import { spawn } from "node:child_process";
import { convergeModels, convergeNames, type TierOutcome, convergeTiers, convergeTiersOrUnavailable } from "./utils/modelConverge.js";
import { getThinSafetyPolicy, importHeldDecisionModule } from "./utils/inferencePolicy.js";
import { decisionsAvailable } from "./utils/thinPolicy.js";
import { modelCatalogue } from "./utils/ollamaCatalogue.js";
import { missingOllamaClassifierStep, resolveOllamaClassifier } from "./utils/ollamaClassifierSetting.js";

const OLLAMA_URL = process.env.PRISM_LOCAL_LLM_URL || "http://localhost:11434";

/**
 * Env for spawned `ollama` processes. OLLAMA_HOST is pinned to the same
 * daemon /api/tags was read from — never the shell's ambient value — so
 * list, pull, and cp can never disagree about which Ollama they act on.
 * Exported for tests.
 */
export function convergeEnv(base: NodeJS.ProcessEnv, ollamaUrl: string = OLLAMA_URL): NodeJS.ProcessEnv {
    return { ...base, OLLAMA_HOST: ollamaUrl };
}

function runOllama(args: string[], inheritStdio: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn("ollama", args, {
            stdio: inheritStdio ? "inherit" : "ignore",
            env: convergeEnv(process.env),
        });
        child.on("error", (err) => reject(new Error(`ollama ${args[0]}: ${err.message}`)));
        child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ollama ${args.join(" ")} exited ${code}`));
        });
    });
}

export async function runOllamaConverge(opts: { dryRun?: boolean } = {}): Promise<TierOutcome[]> {
    // The tier names come from the served model catalogue. Without it no tier can be named, so say so rather than
    // reporting every tier as not installed.
    await getThinSafetyPolicy("model_catalogue").catch(() => null);
    if (!modelCatalogue()) {
        console.log("\nModel convergence skipped: the model catalogue is not available (sign in to Synalux in the Prism dashboard (`prism dashboard`, Account)).");
        return [];
    }
    // Which size classes are tiers is the decision module's: load and import it now (a fresh process has neither), and say so when it is
    // not available rather than reporting an empty convergence.
    await getThinSafetyPolicy("decision_module").catch(() => null);
    await importHeldDecisionModule();
    if (!decisionsAvailable() || convergeTiersOrUnavailable() === null) {
        console.log("\nModel convergence skipped: Prism's decision data from Synalux is not available (sign in to Synalux in the Prism dashboard (`prism dashboard`, Account)).");
        return [];
    }
    // Announce the plan BEFORE any network transfer: which tiers are
    // installed (and will be checked), that pulls can be large, and how to
    // opt out. A 16 GB download must never be the first sign convergence
    // is running.
    let installedTiers: string[] = [];
    try {
        const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5_000) });
        if (res.ok) {
            const data = (await res.json()) as { models?: Array<{ name: string }> };
            const names = new Set((data.models ?? []).map((m) => m.name));
            installedTiers = convergeTiers().filter(
                (t) => { const n = convergeNames(t); return !!n && (names.has(n.source) || names.has(n.alias)); },
            );
        }
    } catch {
        // convergeModels handles the unreachable case with its own message
    }
    if (installedTiers.length > 0) {
        console.log(
            `\nConverging ${installedTiers.length} installed model tier(s) [${installedTiers.join(", ")}] against the registry.`,
        );
        console.log(
            "  Updated models download in full (can be multiple GB). Skip with: prism connect --no-models",
        );
    } else {
        console.log("\nConverging local models against the registry…");
    }

    const listTags = async () => {
        const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5_000) });
        if (!res.ok) throw new Error(`Ollama /api/tags HTTP ${res.status}`);
        const data = (await res.json()) as { models?: Array<{ name: string; digest: string }> };
        return (data.models ?? []).map((m) => ({ name: m.name, digest: m.digest }));
    };
    const outcomes = await convergeModels({
        listTags,
        tagFacts: async (name) => {
            const res = await fetch(`${OLLAMA_URL}/api/show`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(5_000),
            });
            if (!res.ok) return null;
            const data = (await res.json()) as { modelfile?: string; parameters?: string };
            const from = /^FROM\s+(\S+)/m.exec(data.modelfile ?? "")?.[1];
            if (!from) return null;
            const pin = /^\s*num_ctx\s+(\d+)\s*$/m.exec(data.parameters ?? "");
            return { weightsBlob: from, pinnedNumCtx: pin ? Number(pin[1]) : null };
        },
        pull: (ref) => runOllama(["pull", ref], true),
        copy: (from, to) => runOllama(["cp", from, to], false),
        log: (line) => console.log(`  ${line}`),
        dryRun: opts.dryRun,
    });

    const failed = outcomes.filter((o) => o.action === "failed" && o.detail !== "ollama_unreachable");
    if (failed.length > 0) {
        console.log(`  ⚠ ${failed.length} tier(s) did not converge — re-run \`prism update-models\` when the network allows`);
    }
    // Said here, before a person meets the first refusal; nothing is installed that was not asked for.
    try {
        const installed = new Set((await listTags()).map((tag) => tag.name).filter((name) => typeof name === "string"));
        const safety = await resolveOllamaClassifier(installed);
        if (!installed.has(safety.model) && (installedTiers.length > 0 || safety.chosen)) {
            console.log(`  ⚠ The safety model (${safety.model}) is not installed. Until it is, no local model answers a request that has to be checked first. ${missingOllamaClassifierStep(safety, installed)}`);
        }
    } catch { /* a reminder only: an Ollama that does not answer was reported above */ }
    return outcomes;
}
