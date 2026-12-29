/**
 * prism-route — self-installing UserPromptSubmit + SessionStart(compact) +
 * PostToolUse(Prism session calls) hook for Claude Code + Codex.
 *
 * WHY A HOST HOOK. An MCP server never sees the user's prompt; the protocol
 * carries only what a tool call carries. session_route_prompt (the MCP tool)
 * therefore depends on the model deciding to call it — near-automatic at
 * best. A UserPromptSubmit hook is the only mechanism that fires on EVERY
 * prompt regardless of model behaviour, on both hosts.
 *
 * WHY A SECOND EVENT. Compaction discards the bootstrap with the rest of the
 * transcript, and nothing the MCP server can do brings it back — the server
 * is never told a compaction happened. Both hosts run SessionStart hooks
 * with source "compact" before the next model request (Claude Code:
 * matcher "compact"; Codex hooks reference: "SessionStart hooks that match
 * source: compact run before the next model request"). The same script
 * answers that event with `prism floor-digest` — the protected floor, one
 * line per rule — so the model does not spend the rest of the session
 * re-reading SKILL.md files it can no longer see. Once per compaction, zero
 * per-prompt cost. When that command gives no answer, the script says that the
 * rules are missing and how to load them.
 *
 * WHY A THIRD EVENT. The same compaction also drops the conversation_id that
 * every later save needs, unless the summary happens to repeat it; a session
 * that lost it saves under another one, or is refused. The server cannot give
 * it back: it is not told about the compaction, and it cannot tell a helper
 * agent's call from the main session's. The hosts can: PostToolUse carries
 * the call, its result and, for a helper agent, agent_id. So the script keeps
 * the id of the main session's last accepted Prism call, and the compaction
 * event returns it, except to a helper agent that is compacted itself: Claude
 * Code runs the event there too, with the main session_id. The transcript is not read for this: neither host
 * documents its format, and it can be gigabytes long.
 *
 * WHY SELF-INSTALLING. Hooks provisioned once by a bootstrap script and then
 * hand-maintained per machine are missing on every machine the script never
 * reached. This module is called from three places so no machine can miss it:
 *   1. `prism connect`      — the explicit path,
 *   2. npm postinstall      — the upgrade path,
 *   3. MCP server startup   — the safety net for installs that skip scripts.
 * All three converge here and the operation is idempotent: same version →
 * no writes; registered → not re-registered; other people's hooks untouched.
 *
 * WHY THE HOOK SHELLS OUT TO `prism route-prompt` instead of matching in
 * Python: the trigger table, scoped-frontmatter triggers, entitlement and
 * caps live in the TypeScript matcher. A Python reimplementation would drift,
 * and a table that matches differently in the hook than in the server is
 * worse than no hook at all.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { firstDifferentLine } from "./hookComparison.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Bump to force the on-disk script to be rewritten on the next ensure. */
export const PROMPT_ROUTE_HOOK_VERSION = "7";
/** SessionStart matcher: only the post-compaction fire carries the digest.
 *  The script re-checks `source` itself, so a host that ignores matchers on
 *  this event still injects nothing at startup/resume. */
const SESSION_START_MATCHER = "compact";
/** PostToolUse matcher: the four calls that carry the session's identity. The
 *  server name is left open because each host and kind of install names it
 *  differently; the script checks the tool name again. */
const POST_TOOL_USE_MATCHER = "mcp__.+__session_(bootstrap|load_context|save_ledger|save_handoff)$";

const MARKER_FILE = ".prism-managed.json";
const SCRIPT_FILE = "on_prompt.py";
const HOOK_DIR = "prism-route";
/** Substring that identifies our entry inside a host hooks config. */
const COMMAND_SIGNATURE = `${HOOK_DIR}/${SCRIPT_FILE}`;
/** One script, three events, each with the matcher it is registered under. */
const HOOK_EVENTS = [
  ["UserPromptSubmit", "*"],
  ["SessionStart", SESSION_START_MATCHER],
  ["PostToolUse", POST_TOOL_USE_MATCHER],
] as const;
/** What an operator has to trust in Codex, as connect and postinstall say it. */
export const HOOK_TRUST_ENTRIES =
  `ALL ${HOOK_EVENTS.length} entries ending ${COMMAND_SIGNATURE} (${HOOK_EVENTS.map(([event]) => event).join(", ")})`;
/**
 * The command registered in the host config carries the version as an
 * argument. The script reads stdin for the hook payload and rejects a stale
 * version argument before executing routing logic. This is a SECURITY
 * property, found by an external probe of Codex 0.146: Codex's hook-trust
 * hash covers the CONFIGURED DEFINITION, not the file the command points at.
 * With a stable command and a version-refreshed script, every prism upgrade
 * would silently swap the executable content behind an already-trusted hash —
 * exactly what the trust gate exists to prevent. Versioning the command
 * changes the definition on every script change, forcing Codex to re-prompt.
 * Cost: one approval per release, which is Codex's consent model working.
 */
function hookCommand(scriptPath: string): string {
  return `python3 ${scriptPath} --v${PROMPT_ROUTE_HOOK_VERSION}`;
}

/**
 * The hook script. Python because both hosts' existing hook fleets are
 * Python and the runtime is guaranteed present on macOS.
 *
 * Contract notes:
 *  - stdin carries the host's JSON payload; `prompt` is the Claude Code key
 *    and the fallbacks cover Codex's Claude-compatible hook payloads.
 *  - It must NEVER fail the turn: every path ends in continue:true, and an
 *    unexpected exception exits 0 with a pass-through.
 *  - Per-session dedupe lives HERE (state/<session>.json), because the hook
 *    is the only party that knows what it already injected. `loaded` is
 *    passed to the CLI so the matcher never returns the same skill twice.
 */
export const PROMPT_ROUTE_HOOK_SCRIPT = `#!/usr/bin/env python3
"""Prism-managed hook (prism-route v${PROMPT_ROUTE_HOOK_VERSION}).

Routes every user prompt through the on-device skill matcher via
'prism route-prompt'. Injects newly matched skill bodies as context.
On SessionStart with source "compact" (the host just discarded the
transcript, bootstrap included) it re-injects the protected-floor digest
via 'prism floor-digest' instead, below the project and conversation_id it
kept from the session's last accepted Prism call (PostToolUse).
Managed by prism; edits are overwritten on version bumps.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys

INLINE_CONTEXT_CAP = 9800
CLI_TIMEOUT_SECONDS = 6
MAX_STATE_SKILLS = 500
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,127}$")
SESSION_TOOL_RE = re.compile(r"mcp__.+__session_(bootstrap|load_context|save_ledger|save_handoff)")
SESSION_LINE_RE = re.compile(r'<prism_session\\b[^>]*?\\bconversation_id="([^"]*)"')
CONVERSATION_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,128}")
# Repeated to the model between quotes, so nothing that could end the quote or the line.
PROJECT_RE = re.compile(r'[^\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029"<>\\\\]{1,128}')
TASK_CONTEXT_ANCHOR = (
    "[Context attached to the user's request above. Do not acknowledge this context separately. "
    "Execute the user's request now, applying the following task rules.]"
)

RULES_MISSING = (
    "Prism: context was compacted, and the protected rules could not be loaded again. They are still in force. "
    "Load them before you go on: run \`prism floor-digest\` and follow what it prints, "
    "or call session_load_context for this project."
)


def content_cap():
    return INLINE_CONTEXT_CAP - len(TASK_CONTEXT_ANCHOR) - 2


def emit(extra=None, event="UserPromptSubmit"):
    out = {"continue": True, "suppressOutput": True}
    if extra:
        anchored = TASK_CONTEXT_ANCHOR + "\\n\\n" + extra[:content_cap()]
        out["hookSpecificOutput"] = {
            "hookEventName": event,
            "additionalContext": anchored,
        }
    print(json.dumps(out))


def stop_program(process):
    """End the command and what it started: it can be a starter script around the real program."""
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except Exception:  # Windows has no process groups of this kind
        try:
            process.kill()
        except Exception:
            pass


def run_cli_json(cli, args, stdin_text=""):
    """Run a prism CLI subcommand; return its last JSON stdout line or None."""
    try:
        process = subprocess.Popen(
            [cli] + args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
    except Exception:
        return None
    try:
        output, _ = process.communicate(stdin_text, timeout=CLI_TIMEOUT_SECONDS)
        if process.returncode != 0:
            return None
    except subprocess.TimeoutExpired:
        # The program can write its whole answer and then hang while it ends
        # (seen inside Node's process.exit). What has arrived still counts; an
        # answer cut off in the middle is no JSON and is dropped below.
        stop_program(process)
        try:
            output, _ = process.communicate(timeout=0.5)
        except subprocess.TimeoutExpired as late:
            # A program out of reach still holds the output open.
            output = late.output or b""
            if isinstance(output, bytes):
                output = output.decode("utf-8", "replace")
        except Exception:
            return None
    except Exception:
        stop_program(process)
        return None
    # Parse the LAST line that is JSON: wrappers hooked into node via
    # NODE_OPTIONS (dotenv banners and the like) print to stdout BEFORE the
    # CLI's own output, and one polluted line must not kill routing.
    # Split at line feeds only: JSON may hold other line separators as they are.
    for line in reversed(output.split("\\n")):
        line = line.strip()
        if line.startswith("{"):
            try:
                data = json.loads(line)
            except Exception:
                continue
            return data if isinstance(data, dict) else None
    return None


def session_state_path(payload):
    session = str(
        payload.get("session_id")
        or payload.get("sessionId")
        or payload.get("conversation_id")
        or "default"
    )
    session = re.sub(r"[^A-Za-z0-9._-]", "_", session).lstrip(".")[:80] or "default"
    state_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "state")
    return state_dir, os.path.join(state_dir, session + ".json")


def read_state(state_path):
    try:
        with open(state_path) as fh:
            value = json.load(fh)
    except Exception:
        return {"generation": "", "names": []}
    if isinstance(value, list):
        return {"generation": "", "names": clean_names(value)}
    if not isinstance(value, dict):
        return {"generation": "", "names": []}
    generation = value.get("generation") if isinstance(value.get("generation"), str) else ""
    names = value.get("names") if isinstance(value.get("names"), list) else []
    return {"generation": generation, "names": clean_names(names)}


def clean_names(values):
    if not isinstance(values, list):
        return []
    kept = []
    seen = set()
    for value in values:
        if not isinstance(value, str) or not SKILL_NAME_RE.fullmatch(value) or value in seen:
            continue
        kept.append(value)
        seen.add(value)
    return kept[-MAX_STATE_SKILLS:]


def write_state(state_dir, state_path, generation, names):
    write_json(state_dir, state_path, {"generation": generation, "names": names})


def write_json(state_dir, state_path, value):
    temp_path = state_path + ".tmp-" + str(os.getpid())
    try:
        os.makedirs(state_dir, exist_ok=True)
        with open(temp_path, "w") as fh:
            json.dump(value, fh)
        os.replace(temp_path, state_path)
    except Exception:
        try:
            os.remove(temp_path)
        except Exception:
            pass


def identity_path(payload):
    """Own file: tool calls run while a prompt may be updating the skill names.

    None without a session id: a shared record would hand one session's id to
    another."""
    if not (payload.get("session_id") or payload.get("sessionId")):
        return None, None
    state_dir, state_path = session_state_path(payload)
    return state_dir, state_path[:-len(".json")] + ".prism-session"


def whole_match(pattern, value):
    return value if isinstance(value, str) and pattern.fullmatch(value) else ""


def read_identity(payload):
    """(conversation_id, project) of this host session; "" for what is not known."""
    _, path = identity_path(payload)
    try:
        with open(path) as fh:
            value = json.load(fh)
        conversation_id = whole_match(CONVERSATION_ID_RE, value.get("conversation_id"))
        return conversation_id, whole_match(PROJECT_RE, value.get("project")) if conversation_id else ""
    except Exception:
        return "", ""


def result_of(response):
    """(failed, text) of an MCP result. Claude Code passes the content list and
    runs this event only for success; Codex passes the whole result, errors too."""
    failed = isinstance(response, dict) and response.get("isError") is True
    if isinstance(response, dict):
        response = response.get("content")
    if isinstance(response, str):
        return failed, response
    parts = response if isinstance(response, list) else []
    return failed, "\\n".join(p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str))


def on_post_tool_use(payload):
    """Keep the id of the main session's accepted Prism calls. Prints nothing:
    Codex reports output fields of the other events as an error here."""
    match = SESSION_TOOL_RE.fullmatch(str(payload.get("tool_name") or ""))
    # agent_id: a helper agent made this call, for a conversation of its own.
    if not match or payload.get("agent_id"):
        return
    state_dir, path = identity_path(payload)
    if not path:
        return
    tool = match.group(1)
    failed, text = result_of(payload.get("tool_response"))
    known_id, known_project = read_identity(payload)
    if tool == "bootstrap":
        # Also when it reports an error: one project did not load, the id is valid.
        # The last line of its kind is the server's own; loaded memory comes before it.
        lines = SESSION_LINE_RE.findall(text)
        given = lines[-1] if lines else None
        project = known_project if given == known_id else ""
    else:
        args = payload.get("tool_input")
        args = args if isinstance(args, dict) else {}
        given = args.get("conversation_id")
        # Only a save says where the work belongs. A load may be reading
        # another project, so it fills in a missing id and moves nothing.
        if failed or (tool == "load_context" and known_id):
            return
        project = "" if tool == "load_context" else whole_match(PROJECT_RE, args.get("project"))
    if not isinstance(given, str) or not given:
        return
    if not whole_match(CONVERSATION_ID_RE, given):
        # Accepted, but not safe to repeat to the model: no line is better than the older id.
        os.remove(path)
    elif (given, project) != (known_id, known_project):
        write_json(state_dir, path, {"conversation_id": given, "project": project})


def identity_text(payload):
    # A helper agent that is compacted has a conversation of its own. Older
    # hosts do not mark it here, so the text says whose session this is.
    if payload.get("agent_id"):
        return ""
    conversation_id, project = read_identity(payload)
    if not conversation_id:
        return ""
    where = 'project "' + project + '", ' if project else ""
    return (
        "Prism session of the main conversation (if you are a helper agent working inside it, this is not your "
        "session: ignore this paragraph): " + where + 'conversation_id "' + conversation_id + '". '
        "It is still open: pass this conversation_id on every Prism call that takes one, even if the "
        "summary names another or none, and do not call session_bootstrap again. If a save is refused with "
        "context_not_loaded, call session_load_context with the same project and conversation_id, then retry the save once."
    )


def current_generation():
    override = os.environ.get("PRISM_ROUTE_SKILLS_INDEX")
    index_path = override or os.path.expanduser("~/.agents/skills/.prism-managed-skills.json")
    try:
        with open(index_path) as fh:
            value = json.load(fh)
        generation = value.get("generation") if isinstance(value, dict) else ""
        return generation if isinstance(generation, str) else ""
    except Exception:
        return ""


def reinject(cli, names, budget):
    selected = names[-3:]
    if not selected or budget < 256:
        return {"ok": True, "names": [], "text": ""}
    data = run_cli_json(cli, [
        "reinject-skills", "--names", ",".join(selected), "--budget", str(budget)
    ])
    if not isinstance(data, dict) or data.get("ok") is not True:
        return {"ok": False, "names": [], "text": ""}
    return data


def payload_field(payload, *keys):
    """First non-empty string among alternative spellings of one field.

    Claude Code documents snake_case keys; Codex's payloads are described as
    Claude-compatible, not Claude-identical, which is why the prompt lookup
    below already hedges three ways. The SessionStart detection used to read
    exactly one spelling, so a Codex payload spelled hookEventName/trigger
    would fall to the prompt path and pass through with no digest and no
    signal (round-11 review).
    """
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def event_name(payload):
    name = payload_field(payload, "hook_event_name", "hookEventName", "event_name", "eventName", "event")
    return re.sub(r"[^a-z]", "", name.lower())


def on_session_start(payload):
    # Only the post-compaction fire: at startup/resume the bootstrap carries
    # the digest itself, and a second copy would be pure cost. "compact",
    # "compaction", "compacted" all mean the transcript was just discarded.
    source = payload_field(payload, "source", "trigger", "reason").lower()
    if not source.startswith("compact"):
        emit(event="SessionStart")
        return
    state_dir, state_path = session_state_path(payload)
    state = read_state(state_path)
    generation = current_generation()
    # First in the text: a host that shortens it keeps the beginning.
    identity = identity_text(payload)
    cli = find_cli()
    if not cli:
        emit(identity, event="SessionStart")
        return
    data = run_cli_json(cli, ["floor-digest"])
    floor = data or {}
    names, floor_text = floor.get("names"), floor.get("text")
    usable = isinstance(floor_text, str) and floor_text.strip() and clean_names(names)
    no_such_rules = names == [] and floor_text == ""
    # Only an answer that is empty on both sides means that this account has no
    # such rules. Everything else means they are missing: say so, or nobody notices.
    if floor.get("ok") is False or not (usable or no_such_rules):
        floor_text = RULES_MISSING
    remaining = content_cap() - sum(len(part) + 2 for part in (identity, floor_text) if part)
    restored = reinject(cli, state["names"], remaining)
    restored_names = clean_names(restored.get("names") or [])
    restored_text = restored.get("text") if isinstance(restored.get("text"), str) else ""
    # If the floor consumes the whole host budget or the CLI fails, keep the
    # names but leave the generation stale so the next prompt retries. A
    # successful empty result means the current entitlement revoked them.
    if remaining < 256 and state["names"]:
        write_state(state_dir, state_path, "", state["names"])
    elif restored.get("ok") is not True:
        write_state(state_dir, state_path, "", state["names"])
    else:
        write_state(state_dir, state_path, generation, restored_names)
    combined = "\\n\\n".join(part for part in (identity, floor_text, restored_text if restored_names else "") if part)
    emit(combined[:content_cap()], event="SessionStart")


def find_cli():
    override = os.environ.get("PRISM_ROUTE_CLI")
    if override and os.path.exists(override):
        return override
    found = shutil.which("prism")
    if found:
        return found
    home = os.path.expanduser("~")
    for candidate in (
        os.path.join(home, ".npm-global", "bin", "prism"),
        "/opt/homebrew/bin/prism",
        "/usr/local/bin/prism",
        os.path.join(home, "bin", "prism"),
    ):
        if os.path.exists(candidate):
            return candidate
    return None


def main():
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}

    event = event_name(payload)
    if event == "sessionstart":
        on_session_start(payload)
        return
    if event.startswith("posttooluse"):
        if event == "posttooluse":
            try:
                on_post_tool_use(payload)
            except Exception:
                pass
        return

    prompt = str(
        payload.get("prompt")
        or payload.get("message")
        or payload.get("user_prompt")
        or ""
    ).strip()
    state_dir, state_path = session_state_path(payload)
    state = read_state(state_path)
    loaded = state["names"]
    generation = current_generation()
    generation_changed = bool(loaded and generation and generation != state["generation"])

    cli = find_cli()
    if not cli:
        emit()
        return

    # Slash commands never route. A micro-prompt normally stays free, but a
    # just-materialized generation must replace any older task rules before
    # even "continue" reaches the model.
    if prompt.startswith("/"):
        emit()
        return
    if len(prompt) < 6:
        if generation_changed:
            restored = reinject(cli, loaded, content_cap())
            restored_names = clean_names(restored.get("names") or [])
            restored_text = restored.get("text") if isinstance(restored.get("text"), str) else ""
            if restored.get("ok") is True:
                write_state(state_dir, state_path, generation, restored_names)
            else:
                write_state(state_dir, state_path, "", loaded)
            if restored_names and restored_text:
                emit(restored_text)
                return
        emit()
        return
    # A pasted log can be megabytes; triggers live in the first human-sized
    # stretch, and the CLI caps identically on its side.
    prompt = prompt[:100_000]

    if generation_changed:
        # Ask the normal matcher what this prompt needs, then rebuild one
        # current-generation payload from the prior active set plus new hits.
        # Emitting the matcher text directly would lose the old active rules
        # whenever this prompt happened to match a different skill.
        data = run_cli_json(cli, ["route-prompt", "--loaded", ""], prompt)
        routed_names = clean_names((data or {}).get("names") or [])
        active = [n for n in state["names"] if n not in routed_names] + routed_names
        restored = reinject(cli, active, content_cap())
        restored_names = clean_names(restored.get("names") or [])
        restored_text = restored.get("text") if isinstance(restored.get("text"), str) else ""
        if restored.get("ok") is True:
            write_state(state_dir, state_path, generation, restored_names)
        else:
            write_state(state_dir, state_path, "", active)
        if restored_names and restored_text:
            emit(restored_text)
            return
        emit()
        return

    data = run_cli_json(cli, ["route-prompt", "--loaded", ",".join(loaded)], prompt)
    if data is None:
        emit()
        return
    names = clean_names(data.get("names") or [])
    text = data.get("text") or ""
    if not names or not text:
        touched = clean_names(data.get("alreadyLoaded") or [])
        if touched and not generation_changed:
            reordered = [n for n in loaded if n not in touched] + touched
            write_state(state_dir, state_path, generation, reordered)
        emit()
        return

    touched = clean_names(data.get("alreadyLoaded") or [])
    merged = [n for n in loaded if n not in touched and n not in names] + touched + names
    write_state(state_dir, state_path, generation, clean_names(merged))

    emit(text)


if __name__ == "__main__":
    if "--v${PROMPT_ROUTE_HOOK_VERSION}" not in sys.argv[1:]:
        # No output: right for every event, and the event is not known yet.
        sys.exit(0)
    try:
        main()
    except Exception:
        print(json.dumps({"continue": True, "suppressOutput": True}))
        sys.exit(0)
`;

export interface EnsureHookHostResult {
  host: "claude" | "codex";
  script: "installed" | "refreshed" | "unchanged" | "disabled" | "customized" | "unverified";
  warning?: string;
  /** "skipped-unparseable": the host config exists but is not valid JSON
   *  (or not an object). Nothing was written — replacing it would delete the
   *  operator's model/env/permissions along with the syntax error. The hook
   *  is NOT registered on that host until the file is fixed. */
  config: "preserved" | "registered" | "updated" | "unchanged" | "skipped-unparseable";
  /** Codex only: its trust gate silently skips unapproved hooks. We can
   *  DETECT approval only coarsely (a [hooks.state] section naming our exact
   *  versioned command, once per event); "pending-or-unknown" means the
   *  operator must run /hooks and trust it. */
  codexApproval?: "detected" | "pending-or-unknown" | "state-present-unverifiable";
  scriptPath: string;
  configPath: string;
}

export interface EnsureHookOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Restrict to specific hosts; default is both. */
  hosts?: Array<"claude" | "codex">;
  /** Only ensure for hosts whose root directory already exists (default true
   *  — a machine without ~/.codex should not grow one). */
  onlyExistingRoots?: boolean;
  /**
   * "explicit" — the user ran `prism connect`; that command IS the consent
   *   to manage host configuration, so install unconditionally.
   * "auto" (postinstall, server startup) — this package is PUBLIC npm, and
   *   silently rewriting a stranger's ~/.claude/settings.json because they
   *   installed an MCP server is consent they never gave. Auto paths
   *   therefore REFRESH ONLY: they act solely on hosts carrying our own
   *   managed marker, i.e. a hook a prior EXPLICIT `prism connect` put
   *   there. A prism MCP registration in host config is deliberately NOT
   *   accepted as evidence (it was, until the 2026-09 directory review):
   *   installing the Claude Code PLUGIN registers `prism-mcp` in host
   *   config, so registration-as-consent let a plugin install transitively
   *   "consent" to a global UserPromptSubmit hook the user never approved.
   *   First install of the hook happens on the explicit path or not at all.
   */
  mode?: "explicit" | "auto";
}

/** A prior EXPLICIT install left our managed marker; only that authorizes
 *  the auto paths to touch this host again (refresh/upgrade). */
function hostHasManagedHook(spec: HostSpec): boolean {
  return existsSync(join(spec.root, "hooks", HOOK_DIR, MARKER_FILE));
}

interface HostSpec {
  host: "claude" | "codex";
  root: string;
  configPath: string;
}

function hostSpecs(homeDir: string, env: NodeJS.ProcessEnv): HostSpec[] {
  const codexHome = env.CODEX_HOME?.trim() ? resolve(env.CODEX_HOME.trim()) : join(homeDir, ".codex");
  return [
    { host: "claude", root: join(homeDir, ".claude"), configPath: join(homeDir, ".claude", "settings.json") },
    // Codex keeps hooks in hooks.json, not settings.json — same schema.
    { host: "codex", root: codexHome, configPath: join(codexHome, "hooks.json") },
  ];
}

/**
 * Coarse Codex approval detection. Codex persists hook approvals as a
 * [hooks.state] table in config.toml keyed by definition hash; the hashing
 * algorithm is not public, so the only honest signal is the state section
 * naming the EXACT command we register — `… --v<version>` — once per event
 * (three hooks, three approvals). The version-agnostic path alone is not
 * evidence: a v3 approval names the same script, and Codex will skip the
 * v4 definition it never saw. Matching the bare path let a stale approval
 * read as "detected" from the second `prism connect` after every hook
 * bump (round-8 review). Never treat unknown as approved.
 */
function detectCodexApproval(codexRoot: string, wantedCommand: string): "detected" | "pending-or-unknown" | "state-present-unverifiable" {
  try {
    // A Windows path lands in a TOML basic string with its backslashes
    // ESCAPED (`C:\\Users\\…`); one-for-one replacement turned that into
    // `C://Users//…` and the approval never matched (round-10 review). A
    // run of backslashes is one separator.
    const toml = readFileSync(join(codexRoot, "config.toml"), "utf8").replace(/\\+/g, "/");
    if (!/\[hooks\.state/.test(toml)) return "pending-or-unknown";
    const wanted = wantedCommand.replace(/\\+/g, "/");
    const exact = toml.split(wanted).length - 1;
    if (exact >= HOOK_EVENTS.length) return "detected";
    // Our script is named, but not under the current definition: positive
    // evidence that the trust on file is for an OLDER hook version, which
    // Codex will not honour for this one.
    if (exact === 0 && toml.includes(COMMAND_SIGNATURE)) return "pending-or-unknown";
    // Trust state exists (some of our entries, or hash-only entries that
    // never name a command) and we cannot distinguish ours from here.
    // Claiming AWAITING TRUST after the operator pressed t would be a false
    // alarm against their own action. Distinct state, distinct wording.
    return "state-present-unverifiable";
  } catch { /* unreadable = no evidence */ }
  return "pending-or-unknown";
}

function writeAtomically(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.prism-tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

// Exact UTF-8 script bytes from public revisions 311e41a53, 2efc6ab0b,
// 9bc8b3a25, c28c191b8 and 507abea4c. Keep the outgoing digest on version bumps.
const priorScripts = new Map([
  ["2", "d2b0b61e7f5af8b960e27ddf7f7dab8ec039b8104cc965f3b48f73bb903f847c"],
  ["3", "b283e052689afb139088c78f2f77d18f40e363cf0e46e7174683bc2cf7c79e10"],
  ["4", "8a30fbd480d13bd68cbaf5c3a35d3a5ce1b0108681970bd37362ce8b2b329f39"],
  ["5", "9c0d6637d0076d2c86aec8fdc84f86e3056104d1bb616fe13620a67ceedb1681"],
  ["6", "f6971bebb159c1b1066a8ae6687e23cbcf105313f75940b63d46e5af5158086a"],
]);

function ensureScript(hookDir: string): Pick<EnsureHookHostResult, "script" | "warning"> {
  const markerPath = join(hookDir, MARKER_FILE);
  const scriptPath = join(hookDir, SCRIPT_FILE);
  let existingVersion: string | undefined;
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { version?: string; disabled?: boolean };
    // The durable off switch. Without it, an operator who deletes the entry
    // or edits the script gets silently re-enabled by the next upgrade —
    // self-healing becomes self-reinfecting. {"disabled": true} in the
    // marker survives every ensure path, including version bumps.
    if (marker.disabled === true) return { script: "disabled" };
    existingVersion = marker.version;
  } catch {
    /* no marker — install */
  }
  let installed: Buffer | undefined;
  try {
    installed = readFileSync(scriptPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { script: "unverified", warning: "cannot read installed script" };
    }
  }
  if (installed) {
    if (installed.equals(Buffer.from(PROMPT_ROUTE_HOOK_SCRIPT))) {
      if (existingVersion === PROMPT_ROUTE_HOOK_VERSION) return { script: "unchanged" };
    } else {
      const previous = priorScripts.get(existingVersion ?? "");
      if (existingVersion !== PROMPT_ROUTE_HOOK_VERSION && !previous) {
        return { script: "unverified", warning: "script differs from current release and its original version is unknown" };
      }
      if (!previous || createHash("sha256").update(installed).digest("hex") !== previous) {
        const line = firstDifferentLine(installed.toString("utf8"), PROMPT_ROUTE_HOOK_SCRIPT);
        const detail = previous ? "differs from its original release, " : "";
        return { script: "customized", warning: `customized script (${detail}first difference from current release at line ${line})` };
      }
    }
  }

  writeAtomically(scriptPath, PROMPT_ROUTE_HOOK_SCRIPT);
  chmodSync(scriptPath, 0o755);
  mkdirSync(join(hookDir, "state"), { recursive: true });
  writeAtomically(
    markerPath,
    `${JSON.stringify({ managedBy: "prism", feature: "prism-route", version: PROMPT_ROUTE_HOOK_VERSION }, null, 2)}\n`,
  );
  return { script: installed ? "refreshed" : "installed" };
}

function ensureRegistered(configPath: string, scriptPath: string, host: "claude" | "codex"): EnsureHookHostResult["config"] {
  // Codex truncates hook additionalContext at ~2,500 tokens by default —
  // a head-and-tail preview of our payload, which defeats the injection.
  // additionalContextLimit: 0 passes the full context through — per the Codex
  // hooks reference: "Setting to 0 passes full context directly to the model".
  // NOT an in-repo guarantee: if Codex ever re-reads 0 as a literal zero cap,
  // injection dies silently there — re-verify with a live codex probe after
  // any Codex upgrade. The payload is already bounded by HOOK_INLINE_SAFE_CHARS
  // on the emitting side, so the pass-through is not unbounded. Claude Code has
  // no such field (its 10k-char cap is not configurable) — never write unknown
  // keys into settings.json (a manually-added stray field there is left
  // alone, not stripped).
  const wantsLimit = host === "codex";
  let config: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    // An existing file we cannot parse is the operator's file with a syntax
    // slip in it (model, env, permissions…) — "replace with {hooks}" would
    // be a silent wipe. Register nothing; the caller reports it.
    try {
      const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "skipped-unparseable";
      config = parsed as Record<string, unknown>;
    } catch {
      return "skipped-unparseable";
    }
  }

  const hooks = (config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks)
    ? config.hooks
    : {}) as Record<string, unknown>;

  const wanted = hookCommand(scriptPath);
  let updated = false;
  let registered = false;
  // Each event is converged independently so a machine registered under an
  // older release gains the entries it lacks on refresh. The disabled marker
  // is the opt-out for all of them.
  const converge = (event: string, matcher: string) => {
    const entries = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    let found = false;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const inner = (entry as { hooks?: unknown }).hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        if (!h || typeof h !== "object") continue;
        // Normalize separators: on Windows join() registers a backslash path,
        // and a forward-slash signature would never match — so every ensure
        // would re-register a duplicate entry.
        const command = String((h as { command?: unknown }).command ?? "");
        if (!command.replace(/\\/g, "/").includes(COMMAND_SIGNATURE)) continue;
        found = true;
        const limitCurrent = !wantsLimit || (h as { additionalContextLimit?: unknown }).additionalContextLimit === 0;
        if (command === wanted && limitCurrent) continue;
        // Same hook, older definition: UPDATE it in place. This is what makes a
        // refresh visible to Codex's definition-hash — and on Claude it is a
        // harmless argv change.
        (h as { command: string }).command = wanted;
        if (wantsLimit) (h as { additionalContextLimit?: number }).additionalContextLimit = 0;
        updated = true;
      }
    }
    if (!found) {
      entries.push({
        matcher,
        hooks: [{ type: "command", command: wanted, timeout: 15, ...(wantsLimit ? { additionalContextLimit: 0 } : {}) }],
      });
      registered = true;
    }
    hooks[event] = entries;
  };
  for (const [event, matcher] of HOOK_EVENTS) converge(event, matcher);
  if (!updated && !registered) return "unchanged";
  config.hooks = hooks;
  writeAtomically(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return registered ? "registered" : "updated";
}

/**
 * Idempotently install the prism-route hook for both hosts.
 * Never throws for a single host's failure — the other host still gets it.
 */
export function ensurePromptRouteHook(options: EnsureHookOptions = {}): EnsureHookHostResult[] {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const wanted = new Set(options.hosts ?? ["claude", "codex"]);
  const onlyExisting = options.onlyExistingRoots ?? true;

  const results: EnsureHookHostResult[] = [];
  for (const spec of hostSpecs(homeDir, env)) {
    if (!wanted.has(spec.host)) continue;
    if (onlyExisting && !existsSync(spec.root)) continue;
    if ((options.mode ?? "explicit") === "auto" && !hostHasManagedHook(spec)) continue;
    try {
      const hookDir = join(spec.root, "hooks", HOOK_DIR);
      const { script, warning } = ensureScript(hookDir);
      if (warning) {
        results.push({ host: spec.host, script, config: "preserved", scriptPath: join(hookDir, SCRIPT_FILE),
          configPath: spec.configPath, warning: `${spec.host}: prism-route ${warning}. Script and settings preserved. Review locally before updating.` });
        continue;
      }
      if (script === "disabled") continue; // operator opt-out — do not re-register either
      const config = ensureRegistered(spec.configPath, join(hookDir, SCRIPT_FILE), spec.host);
      const result: EnsureHookHostResult = { host: spec.host, script, config, scriptPath: join(hookDir, SCRIPT_FILE), configPath: spec.configPath };
      if (spec.host === "codex") {
        // Never report a green "registered" as if it were active: Codex
        // SILENTLY SKIPS untrusted hooks, and "installed but inert" is the
        // exact failure class this feature exists to end.
        //
        // Approvals are keyed by definition hash, so a hooks.json we just
        // rewrote (new entry, changed command) carries definitions the
        // operator has never trusted — whatever config.toml says about the
        // OLD ones. Only an untouched config can inherit prior trust.
        result.codexApproval = config === "unchanged"
          ? detectCodexApproval(spec.root, hookCommand(result.scriptPath))
          : "pending-or-unknown";
      }
      results.push(result);
    } catch {
      // One host failing (permissions, odd config) must not block the other.
    }
  }
  return results;
}
