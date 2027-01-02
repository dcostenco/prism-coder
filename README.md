# Prism Coder

**Pick up your project in a new chat.** Save a decision and the next task in
Prism, then ask your coding assistant to retrieve them. Local memory is free.

> **Current release: v20.24.9 — Optional code review on macOS**
> Run `prism review status` to check for the separate companion.
> [What's new](#whats-new-in-v20249)

[![npm](https://img.shields.io/npm/v/prism-mcp-server?color=cb0000&label=npm)](https://www.npmjs.com/package/prism-mcp-server)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-listed-00ADD8)](https://github.com/modelcontextprotocol/servers)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Models on HuggingFace](https://img.shields.io/badge/🤗-prism--coder-yellow)](https://huggingface.co/dcostenco)

## Start with local memory

You need npm and Node.js 22.13 or later in the 22.x series, or Node.js 24 or
newer. Local memory needs no Synalux account, API key, dashboard, Web IDE or
model download. Your coding app (the host) may require its own account.
Local memory stays in a database on your device. If you're already signed in,
check which storage backend is selected. Cloud memory uses the Synalux portal.
Your host may send recalled
information to its model provider. [Privacy details](#local-first-and-privacy)

### Connect one host

For a new installation, close your coding apps and run these commands in a
terminal. Upgrades can refresh managed hooks. If the Prism plugin already
registers the server, skip this setup to avoid a duplicate registration.

```bash
npm install -g prism-mcp-server
prism --version
prism connect --help
```

Replace `HOST` with one name from the help output, such as `codex`.
Registration can change instructions, settings and hooks. Shared skills can
affect other apps. If you previously signed in, Prism may copy your saved
Synalux subscription key into the host configuration.

Preview the host changes first. A preview can create Prism's local settings
database even though it skips host registration. Stop if you see a conflict
and keep your existing configuration intact.

```bash
prism connect --host HOST --no-models --no-self-update --dry-run
```

If the changes look right, run this command with the same host name.

```bash
prism connect --host HOST --no-models --no-self-update
```

These flags skip model setup and the package update check for this run.
Plain `prism connect` targets all detected hosts. Reopen your host, review
its trust prompts and check that Prism is connected in its MCP server list.
If it is disconnected, read the status before retrying. Removing the server
can leave settings behind and block reconnection. Share only redacted errors
when asking for help.

### Check a save in a fresh chat

In a test project, try this example with a harmless decision.

> Save this project decision in Prism. Use CSV for exports. Next, test empty exports.

Check that the Prism save succeeded for this project. In a fresh chat in
the same project, ask the following question.

> What export format did we choose, and what's next? Use the Prism record.

Look for a successful Prism read for this project and an answer that mentions
CSV and testing empty exports. If the read returns no record, check the
project and the original save result before relying on the answer.

## Optional local model features

![Prism dashboard Test panel: an image test on Ollama passed, with the reference (a solid red square) shown next to the model's own answer](docs/screenshots/local-ai-ollama-test-image.png)

*A real run of the dashboard's own test on a local Ollama vision model, in the
v20.23.0 dashboard. The model name is replaced by a placeholder; everything else
is as captured. A passing test proves the model ran on your machine, not that its
answer is accurate.*

## Why developers use Prism

- **Project memory for coding agents.** Prism provides handoffs, a session
  ledger, a knowledge graph and search. You can register it with Claude Code,
  Claude Desktop, Cursor, Gemini CLI and Codex.
- **Your own machine does the work first.** Prism picks a local Ollama or oMLX
  model from what is installed, your free memory and the request's context, and
  uses the cloud only when your plan and your settings allow it.
- **Track local usage.** `prism savings` shows which local tokens qualify
  for the estimate. Failed quality checks receive zero credit.
- **Bring your own model (new in v20.23.0).** Choose an Ollama model and Prism
  runs it with its own context, for code, chat and images; on a plan with the
  top size class, at any size.
- **Managed inference checks.** Managed local requests run under the safety policy
  Synalux serves, applied on your device. A request it holds back goes to your
  plan's cloud only when your plan and settings allow it; otherwise it is refused
  or handed back to your agent. Image requests stay on your device. When Prism
  cannot decide about a text request, it hands it back instead of guessing.
- **Skills arrive when they help.** Skills load from what your prompt is about,
  on the first turn and mid-session; in Claude Code, protected rules come back
  after the agent compacts its context.
- **Free on your machine.** Local memory, the dashboard and direct use of local models
  need no Synalux account or API key. Managed local inference needs a free Synalux
  sign-in once.

<a id="try-it-in-two-minutes"></a>

## Optional managed inference with Ollama

After connecting Prism, open the dashboard if you want to test an installed
Ollama model. Managed inference requires Synalux sign-in.

```bash
prism dashboard    # opens the dashboard in your browser
```

Then, in the dashboard:

1. **Account** → sign in to Synalux (free). Prism downloads its safety policy
   once and keeps it, so later requests also work offline.
2. **Account & Settings → Local AI → Models** → choose your Ollama model for
   coder and reviewer, then **Save coding preference**.
3. **3. Test** → Backend **Ollama**, Purpose **Coder** → **Test saved model**.

![Dashboard Ollama models box: the same 35B Ollama model saved for coder and reviewer, stored at 32.6 GiB, with a host RAM estimate of 19.1 GiB](docs/screenshots/local-ai-ollama-models.png)

![Dashboard Test panel: a coder test on Ollama passed and the model replied LOCAL_READY](docs/screenshots/local-ai-ollama-test-coder.png)

## How Prism compares

Prism is an MCP server: it adds memory, local model routing and skills to the
agents you already use (Claude Code, Codex, Cursor and others), so several of
the products below are hosts Prism works inside, not only alternatives.

| Product | Memory across sessions | Model routing | Skills or rules injection | Runs locally | MCP | Free / paid from |
|---|---|---|---|---|---|---|
| **Prism Coder** | Yes, shared by every connected agent | Automatic: local model by installed models, free RAM and context; cloud only if your plan and settings allow | Yes: by prompt, mid-session, and after compaction (Claude Code and Codex) | Yes; memory needs no account, local inference a free sign-in once | Yes | Free locally · Pro $9.99/mo · Team $14.99/mo for 2 seats |
| [GitHub Copilot](https://docs.github.com/en/copilot/get-started/plans) | Yes, paid plans | Automatic, among cloud models | Yes (agent skills) | — | Yes | Free tier · Pro $10/mo |
| [Kilo Code](https://kilo.ai/pricing) | Yes, opt-in per project | Automatic, among cloud models | Yes (marketplace) | Partly | Yes | Free, usage billed · Teams $15/user |
| [Claude Code](https://claude.com/pricing) | Yes (CLAUDE.md, auto memory) | You choose the model; fallback models | Yes (skills) | Partly | Yes | From Claude Pro $20/mo |
| [Letta Code](https://www.letta.com/pricing) | Yes (git-tracked memory) | You choose the model | Yes | Yes | Partly | Free · Pro $20/mo |
| [ByteRover CLI](https://github.com/campfirein/byterover-cli) | Yes (context tree) | You switch between providers | Yes | Yes | Yes | See project |
| [claude-mem](https://github.com/thedotmack/claude-mem) | Yes | — | Yes (session-start index) | Yes | Yes | Free · cloud sync $12/mo |
| [Mem0](https://mem0.ai/pricing) | Yes (memory API) | — | Partly | Partly (self-host) | Yes | Free tier · custom |
| [Supermemory](https://supermemory.ai/pricing/) | Yes (memory API) | — | Partly | Partly | Yes | $5 free credits/mo · Pro $19 |
| [Zep](https://www.getzep.com/pricing/) | Yes (knowledge graph) | — | Partly (Agent Skills) | Partly (Graphiti self-hosted) | Yes | 10,000 free credits/mo · Flex $125 |
| [Pieces](https://pieces.app/pricing) | Yes, on device | You choose per question | — | Partly | Yes | 7-day trial · Pro $18.99 |
| [MemPalace](https://github.com/MemPalace/mempalace) | Yes | — | Partly | Yes | Yes | Free (MIT) |

Checked on 2026-12-18 against each product's own documentation and pricing page.
"—" means we did not find the feature in those sources, not that the product
lacks it. Plans change often; follow the links for current terms. Prism uses
[Ollama](https://ollama.com) and oMLX to run local models; it does not replace them.

Prism Coder is an [MCP server](https://modelcontextprotocol.io) that gives Claude, Cursor, and other AI tools long-term memory that survives across sessions. It works with open-weight `prism-coder` models for fast local tool-routing. Use `inference_metrics` for raw usage and [`local_savings`](#local_savings--eligible-local-tokens) for the eligible token estimate.

**Once installed, local memory, the dashboard and direct use of installed local models work offline without a Synalux account or API key.** Your host may still need a network connection.
Managed local inference (`prism_infer`) also needs the safety and decision policy that Synalux serves: Prism downloads it after you sign in to Synalux in the Prism dashboard (`prism dashboard`, Account), verifies it and keeps it on disk, so later calls also work offline. See [Local inference and the Synalux policy](#local-inference-and-the-synalux-policy).  
Cloud sync, cloud answers and team features come with a Synalux account that includes them, through the [Synalux portal](https://synalux.ai).

---

## What Prism gives you

- **Session memory that survives restarts** — resume projects with handoff notes,
  recent work, open TODOs, and configurable quick, standard, or deep context.
- **Local-first inference** — local Ollama models are selected automatically
  from installed models, available RAM and context fit, under the routing
  policy Synalux serves. Eligible text-only coding can prefer configured
  oMLX; explicit task choices override the saved backend preference.
- **Optional host-authorized tasks** — a host can require review of the exact
  request, context and evidence before local execution. Expiring task packets
  run through the host CLI; ordinary tool arguments cannot approve them.
  See the [host-authorized workflow](docs/omlx.md#host-authorized-tasks).
- **Check the numbers.** Run `prism savings` or call `local_savings` to
  see local call share, eligible tokens by model and the limits of the estimate.
- **Route-output enforcement** — route mode returns only well-formed calls to
  tools the host actually advertised. Where your plan includes it, Synalux can
  add authenticated deterministic correction; `route_guard: "local"` disables
  that correction only. `cloud_fallback: false` forbids cloud inference fallback and
  `verify: false` (with no `evidence`) disables the grounding verifier. With all
  three off, no request carries your prompt, draft or evidence; the per-call
  entitlement check and telemetry still contact the portal and carry neither.
- **One setup for every agent** — `prism connect` configures Claude Code,
  Claude Desktop, Cursor, Gemini CLI, and Codex while preserving unrelated
  settings.
- **Subscription-aware skills** — entitled skills are synchronized before the
  host launches, with safe upgrades, downgrades, conflict preservation, and
  offline last-good recovery.
- **Hook-free startup** — MCP metadata and native instructions request Prism's
  startup context without requiring lifecycle hooks or a Prism-owned launcher.
  Where a host offers hooks (Claude Code, Codex), `prism connect` adds three
  small ones on top: mid-session prompt routing, a post-compaction
  re-injection of the protected-floor digest and of the session's project and
  `conversation_id`, and one after each Prism session call that keeps those two
  values for it.
- **Prompt-triggered Factory** — enabled by default for suitable bounded
  implementation requests with explicit files, an allowed write list, and a
  verification command. The host starts and monitors the recommended pipeline;
  BCBA requests stay with the host. A dashboard toggle or
  `PRISM_DARK_FACTORY_ENABLED=false` disables Factory after an MCP restart.
  Try the [three-test filename fix](examples/factory-filename-fix/README.md).
- **Safe escalation and observability** — inference outcomes are explicit,
  a request the served safety policy holds back goes to the cloud only when
  your plan and settings allow it and is otherwise refused, image requests are
  processed on your device, and local/cloud usage is recorded for review.

### Local AI in the dashboard

Run `prism dashboard`, open **Account & Settings → Local AI**, then work through
**Connection → Models → Test**. These controls configure local inference;
session memory continues to work without installing a model.

| Step | What you do | What to expect |
| --- | --- | --- |
| **1. Connection** | Choose an existing oMLX server or a Prism-managed installation, then **Preview connection**. | Review the effect on coder, reviewer and image assignments before **Use this server** switches the shared oMLX connection. Saved model IDs are preserved. |
| **2. Models** | Choose **Coder execution** and **Reviewer execution**, then **Save execution roles**. Auto uses the local backend preferences below. Save the separate **Image model** form independently. | Detected local models, Synalux-managed cloud and trusted configured host profiles stay distinct. Saving loads no weights and executes no host. Missing exact choices refuse rather than substitute. |
| **3. Test** | Select backend and purpose, then **Test saved model**. | A small request may load the saved model. The result reports execution or a blocking reason, with no cloud inference fallback. |

**Coding and review.** Auto prefers configured oMLX for eligible coding. You can
choose Ollama instead; explicit task choices take precedence. oMLX coding and
review need the integration's separate text safety classifier. Local drafts and
reviews still need host inspection and tests.

In host-authorized mode (`PRISM_HOST_TASKS=required`), `prism local run`
executes reviewed local tasks. A host or Synalux cloud role must be handled by
its host/cloud executor; Prism refuses to replace it with a local worker.
An explicit local task choice can override the saved role.

![Local AI Models panel with coder and reviewer execution roles, the preferred coding backend, and the oMLX coder and reviewer models with their memory estimates](docs/screenshots/local-ai-coding-models.png)

**Images have their own choice.** Select an oMLX vision model under **Image
model**, then **Save image preference**. It may be the same model used for
coding, but the setting is independent. **Refresh image models** reads
metadata without loading a model. Vision metadata and RAM estimates are
advisory; each request repeats compatibility and resource checks. A saved
Ollama image model runs only when Ollama reports it can see images and the
safety classifier allowed the image; leave the image backend **Not selected**
to retain existing image routing.

![Independent image-model preference and selected-model server compatibility status](docs/screenshots/local-ai-image-model.png)

**Read image-test results in two parts.** The built-in diagnostic sends a red
square. **Reference facts** describe that known PNG; **AI observations** contain
the model's answer. A wrong answer cannot change the reference. A passing test
proves execution, not visual accuracy. User images do not receive catalog facts
from this diagnostic. Starting another test or changing backend or purpose
clears the previous image result.

![Image diagnostic with execution status, separate Reference facts and AI observations, and an accuracy warning](docs/screenshots/local-ai-image-results.png)

**Server setup is optional and separate from npm.** On supported Apple Silicon
Macs, expand **Install or update a Prism-managed server** to install the server
without downloading the optional coding starter pack. Add models through
**Open oMLX model manager**. Installing a server update does not restart it or
switch your connection. **Restart managed server** interrupts local inference
and is available only when Prism can establish managed ownership and idle
activity. External servers use their own upgrade and restart procedure.

Updating the Prism npm package or restarting your AI client does **not** upgrade
an external oMLX server. If image status says **Server update required**, follow
the [existing-server upgrade guide](docs/omlx.md#upgrade-an-existing-omlx-server).
**Tested Prism-compatible source** identifies the compatible revision;
**Latest upstream releases** is for release notes and may lack Prism's routes.
See the [oMLX guide](docs/omlx.md) for requirements and troubleshooting.

## Get started

For a first installation, [connect one host and check local memory](#start-with-local-memory).
The dashboard and the following settings are optional.

Memory search automatically applies ACT-R ranking: relevance plus recency,
frequency and memory associations. No upvote or prompt instruction is required.
To opt out, use **Account & Settings → Preferences → Automatic Memory Ranking
(ACT-R)**, then restart your AI client. `PRISM_ACTR_ENABLED=false` also disables
it. This ranking is separate from the neural graph's stored importance filter.

Use the [single-host preview](#connect-one-host) to review changes.
Use `prism connect --all` to target all supported hosts, or
`prism connect --refresh` to reconcile
Prism-managed entries after an upgrade. Restart the host after connecting.

`prism dashboard` opens the current local Mind Palace without a Synalux login.
Memory and the dashboard work locally without an account, API key, or cloud
subscription; managed local inference also needs Synalux's policy once (see
[Local inference and the Synalux policy](#local-inference-and-the-synalux-policy)). Add a
Synalux subscription when you want cloud memory, paid-tier skills, or team
features.

To check your plan, open **⚙ Account & Settings → Account** in the dashboard.
Free users see **Start 14-day trial**; paid users see **Manage subscription**.
During a trial, the same panel shows the paid tier and exact end date. No card
is required to start. Add payment details before the end date to continue; if
you do not, the subscription cancels and local Prism Free remains available.
You can also compare plans directly at [synalux.ai/pricing#prism-plans](https://synalux.ai/pricing#prism-plans).

Review local usage over the last month.

```bash
prism savings --period month
```

```
💾 Local serving — LAST 30 DAYS
  ~510K eligible local tokens
  53 call(s) served locally of 58 routed (91%)
```

Your numbers will differ — that's the point: it reports what *your* machine
actually served, not a projection. Full report anatomy and the honesty rules
behind it are in the
[`local_savings` section](#local_savings--eligible-local-tokens).

### Install as a plugin

Prism also ships as a plugin, which registers the MCP server and the startup
skill for you.

Both hosts install straight from this repository. There is nothing to host and
no server to run: the catalogue is the `.claude-plugin/marketplace.json` file
committed here, and your client clones it from GitHub.

**Claude Code:**

```bash
claude plugin marketplace add dcostenco/prism-coder
claude plugin install prism-coder@prism
```

**Codex:**

```bash
codex plugin marketplace add dcostenco/prism-coder
codex plugin add prism-coder@prism
```

The plugin registers `prism-mcp` via `npx -y prism-mcp-server`. If you already
configured Prism by hand — `prism connect` writes an `mcp_servers.prism-mcp`
entry — you have that server twice under one key. Install the plugin **or**
run `prism connect`, not both.

### What `prism connect` changes about host subagents

`connect` steers bounded work to `prism_infer` on your machine rather than to
host-spawned agents. It does not switch subagents off: a host may still start one
as a last resort. Prism's local workers stay available over MCP in every case.

| Host | Setting written | Effect |
|---|---|---|
| Claude Code | `env.CLAUDE_CODE_SUBAGENT_MODEL = "sonnet"` in `~/.claude/settings.json` | Subagents stay **enabled**, pinned to an economy model. Fan-out is discouraged by policy text, not by config |
| Gemini CLI | `experimental.enableAgents = true` in `~/.gemini/settings.json`, and an economy model for the built-in `codebase_investigator` | Subagents stay **enabled**; the general helper and your own agents use your main model, or the one you gave them. An `enableAgents = false` stays, also one that a Prism version before 20.6.0 wrote: set it to `true` if you want the agents |
| Codex | `features.multi_agent = true` in `$CODEX_HOME/config.toml` (default `~/.codex`), and under `[agents]` one thread, depth 1, an economy model and low effort | At most **one** helper at a time, and it cannot start others |

`prism connect` writes these settings after it has synchronized the skills: when it
registers a host, and with `--refresh` for the hosts that it registered. For Claude
Code and Gemini a plain run also writes them while the Prism entry is current. They
replace values that you have set there yourself; the one exception is Gemini's
`enableAgents = false`. `experimental` is Gemini's own namespace: if Gemini moves
`enableAgents` elsewhere, Prism writes the old place until it is updated.

---

## What's New in v20.24.9

**Catch changes that slipped in after review.** Suppose a reviewer approves a trail importer and a later edit changes how it handles empty files. With the optional commit check enabled, the earlier approval no longer covers that edit. A separate commit touching only unrelated files can still proceed.

Run `prism review status` to check setup. For an enrolled task, use `prism review show TASK_ID` to see its progress.

- **Optional review on macOS.** Run `prism review status` to check for a matching
  companion. An operator can install a separately supplied private bundle with
  `prism review install <bundle>` or fetch it from a private GitHub release with
  `prism review fetch <owner/repo>`. Prism checks the bundle against the digest
  pinned in this release.
- **Scoped checks.** After operator setup, Codex and Claude Code can propose changes
  on the same approved task. An operator can add `prism review check-commit <project>`
  to an existing Git hook to check staged changes to enrolled files. Installing
  Prism alone does not enroll files, install a review hook or supervise ordinary chats.

## What's New in v20.24.8

- **Local oMLX requests.** Prism now allows up to four seconds to register an operation.
  Status and cancellation requests still time out after two seconds. The overall job
  deadline is unchanged. Prism sends one registration request per operation.

## What's New in v20.24.7

- **Command startup.** Prism loads session history handlers only when a command needs them.
  Reading history no longer loads the entire MCP server. This reduces startup work for
  commands such as `prism local bridge` and `prism sync push`.
- **Local inference diagnostics.** When an oMLX answer request returns a structured
  `omlx_control_error` refusal, `omlx_control_failure` can identify the stage, job,
  operation (when available) and local usage event. It contains no provider message.
  The stage does not establish whether generation started or whether a retry is safe.

## What's New in v20.24.6

- **Local session history.** When no handoff exists, an explicit standard or deep
  `session_load_context` request can show one recent local ledger entry with decisions
  and tasks. Prism labels the entry as historical. Quick loads and automatic startup are unchanged.
- **Customized hooks.** Prism checks the installed Codex and Claude Code prompt scripts
  even when the version matches. It reports the first differing line without printing
  script contents and preserves local edits and settings. Recognized unmodified older
  scripts still update automatically.

## What's New in v20.24.5

- **Edit checks.** Prism uses the target filename to distinguish TypeScript and JavaScript imports
  from Python code in edit blocks. The offline checker can also check complete Python, Swift,
  Bash and PostgreSQL files with the corresponding tools configured. An unchecked result means
  the checker could not establish syntax validity. Keep running your project tests.
- **Local usage.** `inference_metrics` shows raw usage. `local_savings` estimates eligible tokens
  and excludes failed quality checks. Set `PRISM_DRAFT_USAGE_ONLY=1` on the server to keep
  successful local `prism_infer` code drafts pending without automatic credit. This setting
  does not apply to imported editor panel activity.
- **Task roles.** You can select separate host profiles for complex coding, critical coding,
  milestone reviews and second opinions. A second opinion requires a known author and a different
  provider. Selecting a profile hands the task back to the host without running it.

## What's New in v20.24.4

- **Windows folders.** Factory refuses to create a file through a linked folder that leads
  outside the project. Use the exact capitalization of the folder name in your job.
- **Protected rules.** After a compaction, Prism keeps the rules even if the program that
  returned them hangs after replying. If the rules are missing, the assistant gets instructions
  to reload them. Codex asks you once to trust version 7 of the Prism hook.
- **Sign-in.** A new server stays running if Synalux refuses sign-in. On macOS and Linux,
  runs of `prism verify-behavior` can share a sign-in for up to one minute. If you revoke
  your key on the website, the shared sign-in can still work for up to one minute.
  On Windows, each run signs in separately.
- **Python edits.** When one edit block creates a Python file, Prism checks the code inside
  the block without treating the edit markers as Python.

## What's New in v20.24.3

- **A handoff keeps what you saved.** On your computer, loading a project no longer changes its handoff, and a
  save keeps what it does not mention: open tasks, decisions, branch and key context. To clear the open tasks,
  send an empty list.
- **A text request is not answered without its safety check.** If the safety model for Ollama is not installed or gives no
  answer, a text request that has to be checked goes to the cloud when your plan and settings allow it.
  Otherwise it is refused, and `prism_infer` tells you what to do. An image request stays on your computer. It
  is refused when the safety model is not installed. When the safety model gives no answer, an image model that
  you chose does not answer it; without such a choice, the local model still does. Coding sessions and oMLX
  keep their own rules.
- **The upload to your own Supabase says what did not arrive.** `prism sync push` said "already up-to-date" even
  when nothing had arrived. Now handoffs arrive in the table as we ship it, recent ledger entries are sent for
  the first time, and every failure is named with its reason. The key context and the branch stay on your
  computer, because the table has no columns for them.
- **The newer copy wins.** If you use the memory on your computer together with your own Supabase, the newer copy
  of a handoff is taken at the start in every time zone.
- **The Skills tab shows your rules again.** Before, the field was empty and the next save replaced the rules
  you had saved for a role.

*After updating:* restart every open agent. If you use local models through Ollama, open `prism dashboard`,
**Account & Settings**, **Local AI**, **Models**. When the safety model is missing, the page says so and shows the
command that installs it, or asks you to choose another one. If you use your own Supabase with more than one
computer: before the first `prism sync push`, save the handoff of each project again on the computer whose text you
want to keep.

## What's New in v20.24.2

- **Saved means saved.** When two windows wrote to the memory on your computer at the same moment, entries
  could be called saved and be missing later, above all at the first start of a new memory. Now a save that
  does not get through says so, and everything saved after it is in the file.
- **A Factory job follows only the computer that started it.** Its step, notes, limits and end are kept on
  that computer. The memory backend still shows the job and can stop it, but it can no longer choose the next
  step or put text into the model's prompt. If it calls a job from this computer finished although its test
  did not pass here, the status says so in one line.
- **Stop works at once.** The running step changes no more files, its test command is ended, and no later step
  runs, also when the backend cannot be reached. A job of this version that has ended never runs again.
- **Current default models for your own keys.** `claude-sonnet-5-5`, `gpt-6-luna` and `gemini-3.5-flash-lite`.
  The former Claude default had ended and failed on every request. Current Claude and OpenAI models now also
  work for Factory steps and picture descriptions. A model you chose yourself stays, and if it is no longer
  offered, the message says which one and where to choose another.
- **The dashboard saves your provider settings again.** Provider, address, keys and tracing on the tabs AI
  Providers and Observability were refused since April without a word. Now they are saved, and the page says
  so, or says that a value is not accepted.
- **Security.** The dashboard takes changes only from its own page, and saved keys no longer reach that page.
  Before, a web page on another port of the same computer could store an instruction for your agents. The
  graph library is one exact version with a checksum. Factory no longer writes its contract file through a
  link to a place outside the job's folder. Factory looks at a file once more right before it writes a patch.

*Before updating:* finish or stop running Factory jobs. *After updating:* restart every open agent, because a
window of an older version can still lock the memory and lose entries of its own, and open the dashboard again
with `prism dashboard`. A Google key that you saved on the dashboard earlier was never used; paste it again if
you want it.

## What's New in v20.24.1

- **A session keeps its memory after a compaction.** When Claude Code or Codex
  compacts a long conversation, Prism gives the session back its project and
  conversation id. Before, only the rules came back, and a later save could go
  under another id or be refused. This uses the hook that `prism connect`
  installs; the plugin alone does not have it.
- **The hourly drift reminder is harder to miss.** It now also starts the answers
  to session saves, context loads, local model calls and prompt routing, as one
  line, and it says when the last check gave no verdict.
- **Prism Factory repairs a failed test run.** The output of the failed test
  command reaches the next attempt. Closing a verified run needs no model.
- **Security.** A Factory patch can change only the file it names. Before, a
  patch could also change, create or delete other files in the working folder,
  outside the allowed paths.
- **Node 22 and 24.** Prism is tested on both, and the container image runs
  Node 22.

*After updating:* run `prism connect --refresh --no-models` once and restart every
open agent. In Codex, trust the three Prism entries under `/hooks`.

## What's New in v20.24.0

- **Coder thinking.** Under **Account & Settings → Local AI**, choose Auto, On
  or Off for local coding calls. Auto, the default, changes nothing.
- **Settings that save the same way.** Except for the image model, an unsaved
  edit or a refused save stays on the page while other sections save, and "Saved"
  is shown only for the value that is stored.
- **Security.** parse5 moves to 8.1.1 (GHSA-wp8c-jm64-5g84).
- **Node versions.** The packages state what they need: Node 22.13 or later in
  the 22 line, or Node 24 and later.

## Quickstart

Start with [one host and local memory](#start-with-local-memory). The following
details cover multi-host registration, upgrades and existing settings.

`prism connect` detects Claude Code, Claude Desktop (macOS/Windows/Linux), Cursor,
Gemini CLI, and Codex.
Use `prism connect --all` to target all five, `--host <name>` for one host, or
`--dry-run` to preview the files that would change. Existing `prism` and
`prism-mcp` entries are never overwritten by default. `--refresh` updates only
an entry previously created by Prism; custom entries remain untouched.
For Claude Code, both the default command and `--refresh` also remove the exact
legacy project-scoped `npx -y prism-mcp-server` entry from the effective
ancestor `.mcp.json` after the native user registration succeeds. No custom or
near-match project entry is changed.
Close the target MCP hosts before a non-dry-run registration so they cannot
edit their configuration at the same time.

The same connection installs the local-first orchestration contract:

| Host | Managed containment |
|---|---|
| Codex | At most one helper: `features.multi_agent=true` with one thread, depth 1, an economy model and low effort |
| Gemini CLI | `experimental.enableAgents=true`, and an economy model for the built-in `codebase_investigator`; a `false` stays |
| Claude Code | `CLAUDE_CODE_SUBAGENT_MODEL=sonnet`; managed instructions reserve it for last-resort fallback |
| Cursor | Canonical policy delivered through MCP initialize instructions |
| Claude Desktop | Canonical policy delivered through MCP initialize instructions |

All five receive `PRISM_AGENT_POLICY=local-first` in their managed Prism MCP
entry. Routine tasks use the RAM-aware local worker; native/background fan-out
is not the default workflow. `session_task_route` supplies a complexity hint;
`prism_infer` remains the single owner of model and thinking selection.

Set `PRISM_STORAGE` before running `prism connect` to preserve an explicit
storage choice in the generated host entries. This does not change local-model
routing; Synalux cloud storage separately requires an active cloud-memory
entitlement.

Codex registration preserves unrelated `~/.codex/config.toml` content, appends
only the marked Prism MCP block, and updates only the documented local-first
feature/agent keys. `CODEX_HOME` is respected when set and must already exist,
matching Codex's own contract. Restart Codex CLI, the
IDE extension, or the ChatGPT desktop app after connecting.

Restart the connected host and your agent now has memory backed by a local
SQLite database (`~/.prism-mcp/data.db`). See [IDE setup](docs/IDE_SETUP.md)
for manual configuration and host-specific paths.

**Optional — local model fleet** for offline tool-routing. Which local models Prism uses (their Ollama tags, sizes and roles) is
not in this package: it is the model catalogue Synalux serves to your account when you sign in to Synalux in the Prism dashboard (`prism dashboard`, Account). Without it,
`prism_infer` hands requests to your host instead of a local model. `prism connect` keeps the models you have installed up to date and says when the safety model is missing: without it, no local model answers a request that has to be checked first.

Local models that carry a vision tower accept screenshots through
`prism_infer({ images: [...] })` — pass absolute paths or base64. Image
requests are refused rather than answered blind when no available model (or
the safety screen's classifier) can actually see the image, so a text-only
model is never handed a prompt about a screenshot it never received.

### Optional oMLX for local coding

Use **Account & Settings → Local AI** in `prism dashboard` for the
[Connection → Models → Test workflow](#local-ai-in-the-dashboard), opt-in setup,
progress, retry, and independent coding/image choices. Or use
`prism local install` followed by `prism local start`. npm installation never
downloads models automatically. The managed pack requires Apple Silicon,
macOS 15+, Python 3.11–3.13, 32 GiB memory and 40 GiB free disk; it keeps existing
servers and jobs running. Auto prefers configured oMLX for eligible coding;
an explicit `model_ceiling` can keep a call on Ollama, and task overrides take
priority.

For manual setup, install the **Prism integration** of oMLX, its required
safety classifier and a drafting model (both named in the model catalogue). Set a loopback API
key, enable chunked prefill, disable MTP/DFlash/speculative prefill, and configure
model context/thinking budgets. Then verify a call with `local_backend: "omlx"`,
`mode: "code"`, and the exact advertised `local_model`. Ollama need not be
running. Prism may reclaim idle, unpinned oMLX models when needed for a request;
active or protected work and device contention can still block it.

Follow the [step-by-step oMLX guide](docs/omlx.md) for pinned install/download
commands, server startup, a first MCP call, and troubleshooting. Which models are
qualified for each role comes from the model catalogue Synalux serves
([details](docs/omlx.md#tested-models-and-trade-offs)).
Stock oMLX cannot serve this Prism path. Explicit oMLX never falls back to
another backend or to cloud. A saved coder or reviewer role can list fallback
models on the same server: if the saved model cannot start (not offered, context
too small, memory short, or not admitted) before any generation has started,
Prism tries the listed models in order and reports `fallback_from`. A call that
names its own `local_model` never falls back. Set the list, the tuning values
(wait, retry, minimum time, classifier timeout, memory reserve) and the oMLX
safety model in **Settings → Local AI → Models**; see
[the oMLX guide](docs/omlx.md#fallback-models-tuning-and-the-safety-model).
Local reviews remain advisory.

---

## What it does

Your AI agent forgets everything between sessions. Prism fixes that — and adds verification, drift detection, and multi-agent coordination on top.

### Mind Palace — persistent memory that survives across sessions

Pick up a project by checking the latest activity and open tasks. The screenshots below show Prism 20.24.9 with sample data from a trail map project.

<p align="center">
  <img src="docs/screenshots/20.24.9/dashboard.png" alt="Prism 20.24.9 dashboard with the Trail Atlas sample project, upcoming work and keyword graph" width="860" />
</p>

The dashboard shows your current project state, pending TODOs, intent health, and a neural knowledge graph — all built automatically from your agent sessions.

It runs on loopback and is gated by a local token by default — run
`prism dashboard` to open it without signing in. This local browser step is not
a Free-plan redemption.
Requests with an untrusted `Host`/`Origin` are refused, closing the DNS-rebinding
exposure fixed in GHSA-9cvx-7x8q-3g6m. See [docs/IDE_SETUP.md](docs/IDE_SETUP.md#securing-the-dashboard)
to pin the token, disable it, or configure Basic Auth / JWKS.

### Export — read the record outside the agent

`session_export_memory` writes your memory out as plain files you can read,
diff, and commit. Nothing goes through a model to produce it.

```
markdown   human-readable — drop it in a PR to show what the agent actually did
json       machine-readable — import into another Prism instance
vault      zipped Markdown with YAML frontmatter and [[wikilinks]] (Obsidian, Logseq)
```

This is the surface to reach for when you want to answer "did the agent verify
this, or is it claiming it did?" — the export is a record you review after the
fact, in a diff or a pull request, rather than a live view you have to go and
open. The same data is available from the dashboard's **Export ZIP** and
**Export Vault** buttons.

### Knowledge Graph — semantic + keyword + graph search

Ask "what did I decide about the auth flow last month?" and get an answer with citations, combining vector similarity, full-text search, and graph traversal.

<p align="center">
  <img src="docs/screenshots/20.24.9/knowledge-graph.png" alt="Neural Graph linking the sample project to seven keywords, including elevation and routes" width="720" />
</p>

### Session History — recent work and decisions

Read saved sessions from newest to oldest. In this example, the decision to use kilometres appears alongside the route preview change.

<p align="center">
  <img src="docs/screenshots/20.24.9/session-ledger.png" alt="Recent Sessions with a decision to show distances in kilometres" width="720" />
</p>

### Inference Metrics — see where your tokens go

Every `prism_infer` call tracks which model handled it (local Ollama vs cloud) and how many tokens were consumed. When you save a session, Prism shows a summary:

```
📊 Inference Metrics (this session):
  Total calls: 12 — Local: 10 (83%) | Cloud: 2 (17%)
  Prompt tokens: 7,840 evaluated / 8,420 submitted est.
  Completion tokens: 3,150
  Eligible local tokens (est.): 10,070 — net cloud savings unknown
  Avg latency: 1,240ms
  By model:
    <local model A>: 6 calls, 7,200 tokens, avg 1,800ms
    <local model B>: 4 calls, 2,870 tokens, avg 620ms
    <cloud model>: 2 calls, 1,500 tokens, avg 1,100ms
```

**Eligible local tokens** exclude cloud calls and known quality failures. In this example, 11,570 tokens were processed across all models, including 1,500 cloud tokens. A truncated draft still counts toward usage even when its token credit is zero.

Local calls use actual Ollama token counts (`prompt_eval_count` / `eval_count` from Ollama); cloud calls use char/4 estimates. Metrics are tracked locally — no portal dependency, no env vars, works offline. Per-call data is also forwarded to the Synalux portal as best-effort analytics (independent of the display).

### Session Drift Detection

Long agent sessions can wander from their original goal. `session_detect_drift` compares current work against the stated goal and returns `on_track / minor_drift / major_drift` so the agent can self-correct.

### Behavioral Verification — catch bad edits before they happen

AI agents apply patterns from checklists without understanding the real-world impact. The `verify_behavior` tool challenges the agent with a scenario it must answer **before** editing — forcing it to think through what the end user will experience.

```
Agent: "I'll revert this kitchen display change"
Prism: "⚠️ Scenario: A cook sees a 3-item ticket. One item is voided.
        What should the cook see after the void?"
Agent: "The ticket stays visible with the remaining 2 items."
Prism: "Correct — your revert would hide the ticket entirely."
```

17 built-in domains (billing, auth, ordering, clinical, HR, and more). Custom domains per workspace on Enterprise. No hooks needed — works in any MCP client.

### Time Travel

Find an earlier handoff by its version and summary. Use it to recover project context while keeping your Git history intact.

<p align="center">
  <img src="docs/screenshots/20.24.9/handoff-versions.png" alt="Four saved handoff versions for the sample trail map project" width="720" />
</p>

### Cognitive Routing

Three memory types, automatically sorted: **episodic** (what happened — session logs, decisions), **semantic** (what's true — facts, architecture), and **procedural** (how to do X — workflows, patterns). When you search, the router picks the right store instead of dumping everything.

### Multi-Agent Hivemind

Before assigning work, check who is already on it. Hivemind Radar shows each role’s current task, status and last heartbeat. Here, QA is testing offline directions while the developer builds the route planner.

<p align="center">
  <img src="docs/screenshots/20.24.9/hivemind-radar.png" alt="Hivemind Radar with four sample roles, their tasks, status indicators and heartbeat times" width="420" />
</p>

### Neural Search

Open Vector Search to look up past work. Leave Context Boost enabled to favor the selected project.

<p align="center">
  <img src="docs/screenshots/20.24.9/search.png" alt="Vector Search input with Context Boost enabled" width="720" />
</p>

---

## Local-first and privacy

The table covers Prism memory and inference. The optional `prism scm` commands can send search queries or full file contents to Synalux even when signed out. Your host can send
prompts and retrieved context to its model provider even when you are signed
out of Synalux. Check the host's data settings before saving sensitive material.

Signed-out Prism uses local memory and can use local models directly. A Synalux account adds the cloud features included in its plan and provides the policy that managed local inference needs. Cloud sync and team sharing use the Synalux portal.

| | Signed out | Signed in to Synalux |
|---|---|---|
| Memory storage | Local SQLite | Portal-backed memory when the plan includes it and the backend is selected. Local SQLite when local storage is selected. |
| Inference | Direct use of local models. Managed `prism_infer` needs Synalux's policy (below). | Local models with plan-eligible Synalux fallback |
| Synalux credentials | None | Account credentials |
| Synalux web search / scrape | Unavailable | Available with an eligible plan (provider keys server-side) |
| Memory and inference content sent to Synalux | None | Memory text, file paths, search queries, and inference prompts/drafts when their cloud feature is used, sent to the portal over TLS. Cloud memory writes have personal identifiers redacted. Inference and route requests are transient. |
| Works offline | ✅ | Local features yes; sync/cloud no |

**The sign-in on this machine.** After you sign in, the dashboard keeps your
account key in Prism's settings on this machine. A host can run
`prism verify-behavior` for each file you edit or commit; so that these runs do
not have to sign in each time, they share the pass the portal gives them, each
for at most one minute. The file is `~/.prism-mcp/sign-in/session.json`: a pass is valid for
at most 15 minutes, readable only by your user, and removed when you sign out or
switch accounts. It never holds the account key. If you revoke the key on the
Synalux website, a pass that was already given out still works until it ends.
Without an account there is no such file, and on Windows each run signs in for
itself. Everything else in Prism signs in on its own and does not use the file.

**Handling sensitive data.** Cloud memory writes pass through automatic
redaction (SSNs, dates of birth, medical record numbers, phone numbers, emails,
and clinical identifiers are stripped before storage). Cloud inference and
route correction send the request over TLS for processing and do not store it
as Prism memory. Signed-out inference has no Synalux fallback.
`route_guard: "local"` skips route correction. `cloud_fallback` and
`verify` govern inference fallback and grounding verification respectively.

### Local inference and the Synalux policy

Memory, the dashboard and direct use of a local model through Ollama need no
account and work offline. Managed local inference (`prism_infer`) also needs the
safety and decision policy that Synalux serves, which is not part of this
package:

- **First use:** sign in to Synalux in the Prism dashboard (`prism dashboard`,
  Account). Prism downloads the policy, verifies each
  part against its SHA-256 pin and keeps it on disk.
- **Cached operation:** later calls, including after a restart with no
  connection, run from the verified copies on disk. The parts your account is
  permitted are removed when that permission ends or when you sign out or
  switch accounts, and are downloaded again on the next sign-in.
- **Policy missing:** `prism_infer` does not run a local model. It hands the
  request back to your host: `safety_policy_absent` says to sign in to Synalux in
  the Prism dashboard, and `routing_policy_absent` says to handle the request on
  the host. A clinical request with no verified clinical-floor policy is handed
  back with `clinical_floor_policy_absent`.

---

## Models

This section describes the default **Ollama fleet**. For explicit oMLX coding,
see [tested oMLX models and trade-offs](docs/omlx.md#tested-models-and-trade-offs).

The fleet serves MCP tool-routing and general inference. The models themselves, and which one fills each role, come from the model catalogue Synalux serves; nothing in this package names them.

`prism_infer` supports three modes: `route` (tool routing, fast), `chat` (conversation) and `code` (code generation). Whether a model reasons before answering (`<think>` blocks, stripped before the response is served) is decided per model by the policy Synalux serves. An explicit `think: true` still overrides, for a caller who has sized `max_tokens` for it. If the local model fails a quality gate (empty, think-only, or truncated), eligible plans automatically escalate through Synalux.

Every route-mode result is parsed locally and checked against `allowed_tools`
before it reaches the host. Malformed or unadvertised calls become `NO_TOOL`.
With `route_guard: "auto"` (the default), where your plan includes it, Synalux
can also apply authenticated deterministic correction to a well-formed draft
for one of Prism's trained tools, or to an unadvertised draft that may need
correction. Advertised custom host tools remain local. `route_guard: "local"`
disables that correction only: cloud inference fallback is governed by
`cloud_fallback`, and the grounding verifier is a separate channel with its
own switch (`verify`, on by default when `evidence` is given). With all three
off, no request carries your prompt, draft or evidence; the entitlement check
and telemetry still contact the portal and carry neither.

**Vision.** Models that ship a separate `projector` layer read images; text-only
models do not. `prism_infer` probes for that layer and skips a model with no
vision rather than sending it an image — asked directly, a text-only model will
still answer confidently about pixels it never received. Exercised against real
models in `tests/integration/visionScreenshot.test.ts`.

Automatic selection applies to `prism_infer`, not Ollama itself. Any user can
run any downloaded on-device model directly through Ollama on every plan.

Weights: [huggingface.co/dcostenco](https://huggingface.co/dcostenco) (public GGUF).

### Escalation

Prism tries an eligible local model first. Which local model handles a task, and
when a call escalates to the cloud, follow the model catalogue and routing policy
Synalux serves; signed-out installs have no cloud step. See
[Cloud Escalation](#cloud-escalation-cloud_fallback).

### Multi-Layer Verification

Route output and evidence-grounded answers use separate gates. Every plan gets
the local route parser and advertised-tool registry; where your plan includes it,
Synalux can add private deterministic route correction. Evidence verification is
opt-in (or automatic when evidence is supplied) and remains separate from route
selection.

| Layer | What | Cost |
|---|---|---|
| **L1** | Safety screen: served policy and local classification | Varies |
| **L3-Registry** | Envelope validation + advertised-tool enforcement (all plans) | None |
| **L3-Route** | Authenticated deterministic route correction (where included) | Network latency |
| **L3-Tier0** | Integer grounding (set membership) | None (deterministic) |
| **L3-Tier2** | NLI verifier (claim → ENTAILED/NEUTRAL/CONTRADICTED) | Local model read |
| **L4** | Hallucination judge | Local model read |

Fail-closed on the verified path: when the grounding verifier runs, timeout,
ambiguity, or missing evidence yields a refusal, not pass-through. If the paid
route correction is unavailable, the local registry still blocks malformed
and unadvertised calls and reports an allowed preserved route as degraded.

---

## Cloud Escalation (`cloud_fallback`)

For the default **Ollama backend**, Prism tries an eligible local model first.
If the quality gate detects an empty, truncated, think-only, or looping
response, or the safety policy
holds the request back, an eligible signed-in account can
escalate through Synalux. Signed-out routing reports the outcome without a
cloud inference call.

When you leave the flag unset, your account's entitlement decides. A signed-in
Free account can use its daily cloud answer allowance. Pass `false` to forbid
cloud inference fallback for a call. Pass `true` to request it with an eligible
account. Prism keeps image requests on the device.

Explicit `local_backend: "omlx"` never falls back to cloud inference or Ollama,
regardless of plan or `cloud_fallback`. See [oMLX behavior](docs/omlx.md#runtime-behavior-and-failure-handling).

---

## Why Prism Coder

**Local memory is stored on your device.** Connected services can process
data off your device. Your host may also send recalled information to its
model provider. See
[Local-first and privacy](#local-first-and-privacy).

- **Local use is free**, with no cap on the local model size; managed
  inference needs Synalux's policy once (a free account).
- **Memory and models in one MCP server:** persistent memory, a knowledge graph
  and automatic routing to local Ollama models, with cloud answers only when
  your plan and settings allow them.
- **Checked answers:** a multi-turn local answer is checked on your device
  before it is served.

See [How Prism compares](#how-prism-compares) near the top of this page: features and prices of the products that overlap with Prism, checked against their own documentation.

---

## Plans

Everything that runs on your machine is free, with no account and no cap on the local model: memory, the dashboard, MCP tools and direct use of local models. Managed local inference (`prism_infer`) also needs the policy Synalux serves, which Prism downloads after you sign in to Synalux. Cloud features and their allowances come with the Synalux account that includes them. The current plans and their limits are shown at [synalux.ai/pricing](https://synalux.ai/pricing) and under **⚙ Account & Settings → Account** in `prism dashboard`. Prism prices are in USD.

Pro starts with a 14-day trial. No card is required to start; add payment
details before the trial ends to continue, or the subscription cancels
automatically and Prism Free remains available. View the exact deadline under
**⚙ Account & Settings → Account** in `prism dashboard`. To start a Team plan:
[contact sales](https://synalux.ai/support).

---

## How agents use it

Prism exposes 40+ MCP tools. The core memory loop:

| Tool | What it does |
|---|---|
| `session_bootstrap` | Hook-free first-turn greeting and dashboard-configured context |
| `session_load_context` | Explicit project reload, recovery after a `context_not_loaded` save refusal, or older-server startup fallback |
| `session_save_ledger` | Append an immutable session log entry |
| `session_save_handoff` | Save live state for the next session |
| `knowledge_search` | Semantic + keyword search over all memories |
| `query_memory_natural` | Memory-first Q&A with a grounded live-source fallback on paid tiers |
| `session_detect_drift` | Detect when a session has drifted from its goal |
| `verify_behavior` | Pre-edit scenario challenge — catch bad changes before they happen |
| `knowledge_ingest` | Teach Prism a codebase or document |
| `prism_infer` | Local-first inference (route/chat/code modes, thinking, cloud escalation) |
| `inference_metrics` | Session delegation or persisted MCP + VS Code panel local/cloud stats |
| `local_savings` | Eligible local tokens by model, all time / 30 days / session |

### `query_memory_natural` — memory first, current sources when needed

Ask one natural-language question instead of choosing separate memory, search,
scrape, and inference tools. Prism searches its accumulated project memory
first. If no useful evidence exists, paid tiers run one bounded Synalux search,
resolve and preserve the source URLs, scrape the leading page, and ask a
RAM-safe local Prism Coder model to answer from that evidence. On paid tiers a
Synalux verifier checks the draft before it is served. Content the safety
policy holds back never enters the web-grounded local path.

### `prism_infer` — local-first inference with cloud escalation

```typescript
prism_infer({
    prompt: "Write a binary search in Python",
    mode: "code",        // "route" | "chat" | "code"
    think: true,          // override whether the model reasons first
    model_ceiling: "27b", // cap the model size automatic routing may use
})
// → a local model generates code ($0)
// → If quality gate fails + paid tier → auto-escalate through Synalux

// Follow-ups carry the conversation (plans that include it). The host curates the turns;
// Prism bounds them to your plan's caps (user+assistant text only), safety-
// screens every turn, counts them against the model's context, and never
// stores them. A plan without multi-turn, or a host with no
// portal entitlement, is refused: multi_turn_not_in_plan.
prism_infer({
    messages: [
        { role: "user",      content: "Write a binary search in Python" },
        { role: "assistant", content: "<the accepted answer>" },
    ],
    prompt: "Now make it return the insertion point when the value is absent",
    mode: "code",
})
```

#### Multi-turn: why it matters, and why it needs your plan

A single `prism_infer` call has no memory. The host asks a question, the local
model answers, and the next call starts from nothing: "now add a timeout to it"
means nothing to a model that never saw "it". Without history the host either
restates the whole context in every prompt (tokens, and the answer drifts) or
gives up on local delegation and does the follow-up itself in the cloud. With
`messages`, the host hands back the turns it accepted and the local model
continues the thread at $0, which is what makes local delegation useful for
real work instead of one-shot snippets.

It depends on your plan because it cannot run without Synalux behind it:

- **The caps are served by the portal, per plan.** How many turns and how many
  characters a conversation may carry is an entitlement your plan returns,
  not a number the client decides. No portal, no policy, and the call is
  refused as `multi_turn_not_in_plan`.
- **Held-back turns go to Synalux cloud.** Every turn is safety-screened on
  device. A turn the screen holds back is never served by the local model; it
  goes to the cloud when the plan allows it, and is refused otherwise.
- **Nothing is stored.** Prism bounds, screens, counts and forwards the turns
  the host sends, and keeps none of them.

<details>
<summary>Without multi-turn (a plan without it, or no `messages`): every call starts cold</summary>

```typescript
// Call 1
prism_infer({ prompt: "My project codename is Nightjar. Reply OK.", mode: "chat" })
// → "OK"                                  (local model, $0)

// Call 2 — the model never saw call 1
prism_infer({ prompt: "What is my codename? One word.", mode: "chat" })
// → "I don't have that information."      (local model, correct and useless)

// Call 3 — a coding follow-up with no thread
prism_infer({ prompt: "Now add a timeout parameter to it.", mode: "code" })
// → guesses what "it" is, or asks         (the host has to redo the work)

// A plan without multi-turn that sends messages anyway:
prism_infer({ messages: [/* … */], prompt: "…" })
// → refused: multi_turn_not_in_plan       (no portal entitlement, no cloud)
```
</details>

<details>
<summary>With multi-turn (a plan that includes it): the thread continues locally</summary>

```typescript
// The host keeps the turns it accepted and passes them back.
prism_infer({
    messages: [
        { role: "user",      content: "My project codename is Nightjar. Reply OK." },
        { role: "assistant", content: "OK" },
    ],
    prompt: "What is my codename? One word.",
    mode: "chat",
})
// → "Nightjar"                            (local model, $0; history_turns: 2)

prism_infer({
    messages: [
        { role: "user",      content: "We named the helper countActiveUsers(data). Confirm." },
        { role: "assistant", content: "Confirmed." },
    ],
    prompt: "Write the one-line call that stores its result in n.",
    mode: "code",
})
// → "n = countActiveUsers(data)"          (local model, $0)

// A turn the on-device screen holds back is not served locally: it goes to
// Synalux cloud when the account includes it, or is refused with
// cloud_fallback: false. The result names the reason (layer1_uncertain) so
// the host can decide what to do with the thread.
prism_infer({
    messages: [
        { role: "user",      content: "The ticket for this bug is SYN-4471. Acknowledge." },
        { role: "assistant", content: "Acknowledged." },
    ],
    prompt: "Which ticket is this bug filed under?",
    cloud_fallback: true,
})
// → "SYN-4471"                            (served by cloud; used_cloud: true)
```

</details>

| Mode | Use case |
|------|----------|
| `route` | MCP tool routing |
| `chat` | Conversation, reasoning |
| `code` | Code generation, debugging |

Whether a model reasons before answering is decided per model by the policy
Synalux serves. For local coding calls you can save a choice (Settings, Local AI,
Coder thinking). Pass `think` explicitly to override either way; if you enable
it, size `max_tokens` so reasoning cannot crowd out the answer.

Full TypeScript signatures live in [`src/tools/`](src/tools/); architecture in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

### `inference_metrics` — see your local-model usage on demand

Call `inference_metrics` anytime mid-session to see how many `prism_infer` calls ran locally vs cloud. Use `period: "all"` to atomically import the Synalux VS Code panel spool and include its local-serve rate in the persisted totals:

```
📊 Inference Metrics — local-model delegation (this session):
  Total calls: 5 — Local: 5 (100%) | Cloud: 0 (0%)
  Tokens: 1,240 in + 380 out = 1,620 total
  Avg latency: 420ms
  By model:
    <local model A>: 3 calls, 1,100 tokens, avg 520ms
    <local model B>: 2 calls, 520 tokens, avg 270ms
```

The same block also appears automatically in `session_save_ledger` and `session_save_handoff` responses at session end.

**Note:** The default session view tracks this MCP process's `prism_infer` delegation. The all-time view combines persisted MCP calls with Synalux VS Code panel inference. Neither view includes the host agent's own token spend; use that host's native usage reporting when available.

### `local_savings` — eligible local tokens

`inference_metrics` reports raw usage. `local_savings` excludes tokens from
calls that failed quality checks. A successful check cannot tell Prism whether
you used the result or how much work your host spent reviewing it. Older entries
without a recorded outcome retain their previous treatment. Call the tool in any
host, or run `prism savings` from a terminal — `--period all|month|week|session`,
`--days N` for any custom trailing window (e.g. `--days 90` for a quarter), and
`--json` for machine-readable output:

```
💾 Local serving — LAST 30 DAYS (2026-08-02 → 2026-08-26)

  ~510K eligible local tokens
  53 call(s) served locally of 58 routed (91%)
  Breakdown: 461,400 prompt + 48,400 completion

  By model:
    <local model A>: 41 call(s), ~505K tokens
    <local model B>: 12 call(s), ~4.8K tokens

  Follow-ups with your conversation:
    12 answered locally · 2 refused by the on-device screen · 0 sent to cloud
    Refusals by stage: follow-up alone 1 · turns together 1

  Failed quality checks receive zero token credit. Net cloud savings are unknown.

  Caveats:
    · 12 local call(s) hit the KV cache, so Ollama reported 0 prompt tokens for
      context that was really submitted — prompt tokens are undercounted.
    · 3 refused call(s) excluded — nothing was served, so nothing was displaced.
```

**Estimating savings.** Compare equivalent tasks with and without local
delegation. Count setup, review and repairs once each. Prism alone cannot
measure the cloud work you would have done, or the rate you would have paid.

**Follow-ups.** Calls that carried your conversation (`messages`) get their
own line:
- how many the local model answered;
- how many the on-device screen refused, and at which stage (the follow-up read
  alone, an earlier turn read alone, or the turns read together);
- how many went to the cloud.

A refused follow-up went back to your host instead of being answered locally,
so this line shows how much of your follow-up work local serving actually
took. Refusals because your plan does not include multi-turn history, or the
history is over its cap, are counted on their own line. They are recorded only
when the host asks for a report (`escalation: "report"`); otherwise they fail
before anything is recorded. The line appears for the `week`, `month`, `all`
and `--days` views, which read the durable ledger.

Each machine reports its own ledger. The report excludes refusals and shows
the VS Code panel share separately.

**Team roll-up.** When your account includes savings sync, `prism savings --sync-enable` opts this
machine into savings sync: once a session, prism uploads per-day **counters** —
call counts and token totals, never prompts, completions, project names, or
model output (the upload payload is a closed field set; the server rejects
anything else). `prism savings --team` (or the `local_savings` tool with
`scope: "team"`) shows local tokens reported across the team,
per-member shares and device counts. Only participating devices contribute.
Older clients may include failed drafts. Each sync refreshes the current UTC
date and the preceding 34 dates where the device has records. Sync is off by
default, `--sync-disable` stops it, and the deeper session-content sync
(handoffs) is a separate channel with end-to-end encryption — the two are
deliberately not unified, because an E2E blob cannot be aggregated and a
counter channel must never carry content. The `session` view is the one
exception: on KV-cache hits it estimates submitted prompt tokens from text
(the ledger counts the measured 0 instead), so it is marked `(est.)` and says
so whenever that happens.

### Local-model delegation (default)

Prism routes qualifying bounded work—bulk classification, field extraction,
mechanical formatting, test generation, and similar tasks—to local Ollama
models before any host-native subagent. The agent checks `gate_outcome`,
verifies the result, and continues in the current host thread when the local
worker is unavailable, refused, or degraded.

Pass project memory when the subtask depends on prior work:

```json
{
  "prompt": "Generate the bounded regression-test cases.",
  "project": "prism-mcp",
  "context_depth": "standard",
  "conversation_id": "<from session_bootstrap>",
  "mode": "code",
  "cloud_fallback": false,
  "escalation": "report"
}
```

Omit `context_depth` to use the dashboard setting. Turn off the dashboard Task
Router toggle or set `PRISM_TASK_ROUTER_ENABLED=false` for an explicit opt-out.

**Guardrails:**
- **Local by default** — an explicit operator opt-out is preserved
- **Never delegates:** code/text that ships to the user, security/safety logic, planning/reasoning, anything where a silent quality drop isn't obvious
- **Always verifies:** checks `quality_gate_failed` and `used_cloud` before trusting local output

<details>
<summary>How Prism survives context compaction</summary>

The LLM context window is treated as ephemeral scratch space; durable state lives in the persistent store (SQLite locally, the portal in the cloud). Every session begins with a mandatory no-argument `session_bootstrap` call, so Prism applies the dashboard's project and quick/standard/deep setting before the agent writes a response. In SQLite and explicitly configured legacy Supabase stores, `session_compact_ledger` summarizes old entries into a rollup, soft-archives the originals, and links them in the graph. Synalux cloud compaction requires a Portal operation for the rollup and archive. See [`docs/COMPACTION.md`](docs/COMPACTION.md)
</details>

---

## CLI

```bash
prism load <project>      # load session context
prism save                # save ledger + handoff
prism browser ...         # persistent local browser testing and structured automation
prism push                # push local SQLite to the cloud backend
prism register-models     # alias dcostenco/prism-coder:* -> prism-coder:*
```

### `prism browser` — local browser testing

The npm package includes Prism's Python/Playwright browser runner; no separate
Prism Browser app or DMG is required. It adds a stable agent-facing CLI around
Playwright with reusable named profiles, multi-action pipe/REPL sessions,
redacted local audit logs, and guarded preload scripts for local apps. Use pipe
or REPL mode when several actions must share one page session:

```bash
printf 'open http://127.0.0.1:3000\nwait-for #app\nread-dom #app\n' | \
  prism browser --headless --local-only pipe
```

Local apps can load repeatable pre-navigation test helpers with
`--inject ./tests/browser-init.js`. Custom injection requires `--local-only`;
public navigation and non-loopback requests are rejected in that mode. Install
the local runtime once with `pip3 install playwright playwright-stealth` and
`python3 -m playwright install chromium`.

Use raw Playwright for authored suites that need its full assertion, tracing,
fixture, and parallel-worker APIs. Use `prism browser` when an AI agent needs a
small, persistent, auditable local browser session through one consistent CLI.
The compatibility patches are best effort; they are not a CAPTCHA-bypass
guarantee. See [Prism Browser local testing](docs/prism-browser.md) for the
command surface, safety model, and verified acceptance cases.

**Remote SCM commands.** Even when signed out, search sends your query and
review and scan send file names and full file contents to the configured
endpoint (`https://synalux.ai` by default). Use only data you have permission
to share. Replace `OWNER/NAME` with your repository. Search defaults to exact
matching. Add `--mode semantic` for semantic search.

```text
prism scm search <query> --repo OWNER/NAME
prism scm review <files...> --repo OWNER/NAME
prism scm scan <files...> --repo OWNER/NAME
```

### `prism scm search` — semantic code search

<p align="center">
  <img src="docs/screenshots/20.24.9/scm-search.png" alt="Prism 20.24.9 help for prism scm search with supported options" width="740" />
</p>

### `prism scm review` — AI code review with security and privacy checks

<p align="center">
  <img src="docs/screenshots/20.24.9/scm-review.png" alt="Prism 20.24.9 help for prism scm review with supported options" width="740" />
</p>

### `prism scm scan` — security scanner for secrets, Dockerfiles, licenses

<p align="center">
  <img src="docs/screenshots/20.24.9/scm-scan.png" alt="Prism 20.24.9 help for prism scm scan with supported options" width="740" />
</p>

---

## Companions

Prism works alongside these tools — use whichever fits your workflow.

### Web IDE — Prism Coder

Open [synalux.ai/coder](https://synalux.ai/coder), sign in, connect GitHub, and import a repository you can access. Select a branch, open a file, edit, and save back to GitHub.

- **Monaco editor** — multiple tabs, split view, syntax highlighting, and familiar VS Code keybindings.
- **GitHub editing** — branch selection, file saves, history, and conflict protection. If a file changes remotely, a conflicting save keeps your local draft for recovery. Binary renames preserve bytes, and Unicode paths are supported.
- **AI Agent Mode** — describe a task, review proposed file changes, apply selected changes, and save on an isolated agent branch. Rollback discards that branch and returns to your previous work.
- **Live Share** — start a session and share its invite with repository members for synchronized edits and labeled remote cursors. First-party signaling is enabled on the hosted IDE.
- **In-browser Node.js and terminal** — WebContainer runs package scripts and previews when the browser supports its runtime. The optional server PTY and Node.js debugger require a connected development server.
- **Tasks and diagnostics** — a `tasks.json` runner and a Problems panel for Monaco diagnostics; localized interface strings are available in 12 languages.

**Production session, September 8, 2026.** The following screenshots were captured from the live IDE using a private test repository. The session exercised GitHub import/save, conflict recovery, binary rename, Unicode files, Agent review/apply/save/rollback, and Live Share text and cursors in both directions.

**Review an Agent proposal before applying it.** The diff below proposes a new `add(a, b)` function. Selected changes were then applied and the exact file was saved to the agent branch; rollback was checked afterward.

![Live Coder Agent diff showing a proposed add function and Apply selected changes](docs/screenshots/coder-agent-diff-20260908.png)

**Keep your draft when a remote edit conflicts.** The status bar reports the conflict while the unsaved local edit remains in the editor. Draft recovery was also checked after reloading.

![Coder file editor retaining an unsaved draft with a remote-change conflict message](docs/screenshots/coder-conflict-draft-20260908.png)

**See collaborators' edits and cursors.** The host receives the guest's edit and cursor in the first capture. The guest receives the host's return edit and cursor in the second. These captures show two Safari tabs using the same authorized account; separate-user and cross-device connections were not covered by this run.

![Live Share host with two participants and the guest cursor on a synchronized edit](docs/screenshots/coder-liveshare-host-20260908.png)

![Live Share guest receiving the host return edit and labeled remote cursor](docs/screenshots/coder-liveshare-guest-20260908.png)

**Runtime requirements.** Chrome or Edge is recommended for WebContainer package installation, tests, and previews; see [WebContainer browser support](https://developer.stackblitz.com/platform/webcontainers/browser-support). Safari editing and the workflows shown above were exercised, but npm installation still failed in this Safari session. Successful editing does not establish successful code execution. Agent test and type-check execution also depends on the runtime. Cloud AI requires the applicable plan and configured service; local Ollama requires an explicit connection.

### VS Code Extension — Synalux

Memory-augmented AI inside VS Code with clinical practice management features. Install from the marketplace:

```bash
code --install-extension synalux-ai.synalux
```

[![VS Marketplace](https://img.shields.io/visual-studio-marketplace/v/synalux-ai.synalux?label=VS%20Marketplace&color=007ACC)](https://marketplace.visualstudio.com/items?itemName=synalux-ai.synalux)

AI chat, voice input, SOAP note generator, team collaboration, and video calls — all inside VS Code. Routes through local Ollama by default; cloud on paid tiers.

<details>
<summary>Feature details</summary>

- **AI**: Chat participant (`@synalux`), multi-agent pipeline, voice input, model switching, 10 tones
- **Clinical**: SOAP note generator, role-based access, document signing
- **Collaboration**: Team chat, DMs, video calls, customer board, visual builder, DevContainers
- **Privacy**: Local Ollama by default. `preferLocal=true` tries local first.
</details>

### Prism AAC

Communication app for non-speaking users, powered by the on-device prism-coder fleet for phrase prediction. macOS / iOS / web.

See the [Prism AAC user guide](https://synalux.ai/docs/telehealth/prism-aac).

---

## Git Hooks (Portable)

Pre-commit and pre-push security hooks that work with any editor, any AI tool, and direct CLI. No Claude Code dependency.

```bash
# Install in all repos (one-time)
bash hooks/install.sh

# Or install manually in a single repo
cp hooks/pre-commit .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
cp hooks/pre-push .git/hooks/pre-push && chmod +x .git/hooks/pre-push
```

| Hook | What it checks | Mode |
|------|----------------|------|
| `pre-commit` | Dead code, orphan services, scaffold code, missing auth | `PRECOMMIT_MODE=advisory\|block\|off` |
| `pre-push` | 19-rule security audit (SSRF, SQL injection, secrets, IDOR, etc.) | `PREPUSH_MODE=advisory\|block\|off` |

Default mode is `advisory` (warn but allow). Set `*_MODE=block` for hard enforcement. Hooks look for full audit scripts in the repo first (`hooks/lib/`), then `~/.claude/hooks/` fallback, then minimal inline checks.

---

## Self-hosting (Enterprise)

Run the full model stack on your own hardware — no cloud, full data sovereignty.

**Requirements:** Mac M2 Pro+ (48 GB recommended) or Linux + NVIDIA GPU, plus [Ollama](https://ollama.com).

```bash
# install the model your model catalogue names (prism connect), then:
export PRISM_LOCAL_LLM_URL=http://localhost:11434
```

Self-hosted routing stays local: which installed model handles a task follows
the model catalogue and routing policy Synalux serves, within what your RAM
safely allows. For iOS or another
machine on the same network, run `OLLAMA_HOST=0.0.0.0 ollama serve` and point
`PRISM_LOCAL_LLM_URL` at the host's IP. Requests that carry on-device project
memory in forced-local or strict-local mode require a loopback endpoint.

---

## Configuration reference

| Variable | Purpose | Default |
|---|---|---|
| `PRISM_STORAGE` | `local` / `synalux` / `supabase` / `auto` | `auto` |
| `PRISM_SYNALUX_API_KEY` | Paid-tier portal key (`synalux_sk_...`) | -- (local if unset) |
| `PRISM_LOCAL_LLM_URL` | Ollama endpoint | `http://127.0.0.1:11434` |
| `PRISM_FORCE_LOCAL` | Force local SQLite regardless of credentials | `false` |
| `TELEMETRY_WRITE_TOKEN` | Portal analytics token (optional — metrics display works without it) | -- |

With no variables set, Prism runs fully local. With an active cloud-memory subscription, set `PRISM_SYNALUX_API_KEY` (and leave `PRISM_STORAGE=auto`) to use the Synalux backend; a portal-confirmed free tier remains on local SQLite.

---

## Testing

```bash
npm test                 # full suite (vitest) — 95 files, 2841 tests
npm test -- --coverage   # coverage report
```

Coverage spans HRR retrieval, knowledge ingestion, the inference cascade and grounding verifier, inference metrics, telemetry allowlist, delegation gate, compaction, the model picker, and storage round-trips.

---

## Migration: local to cloud

To move free-tier history into the paid portal:

```bash
node scripts/migrate-local-to-portal.mjs --dry-run        # preview, no network
PRISM_SYNALUX_API_KEY=synalux_sk_... \
  node scripts/migrate-local-to-portal.mjs                # push ledger + handoffs
```

It reads `~/.prism-mcp/data.db` and POSTs entries to the portal. Ledger entries are append-only and de-duped server-side; handoffs use last-write-wins per project. Re-running on the same DB is safe. This is a one-shot migration, not a sync daemon — after it, set `PRISM_STORAGE=synalux` (or leave it on `auto`).

---

## License & Tiers

**This repository (the Prism MCP client)** is licensed under [Apache-2.0](./LICENSE).

### Free (no account)

| Feature | Details |
|---------|---------|
| Local models | Direct Ollama use is unrestricted, with no model-size cap beyond what your machine's memory allows. Managed `prism_infer` needs Synalux's policy once (see [Local inference and the Synalux policy](#local-inference-and-the-synalux-policy)) |
| Session memory | Persistent sessions, handoffs, ledger — all local SQLite |
| Knowledge search | Semantic search across session history |
| Skills | All skills available locally (run `sync-skills.sh` to populate) |
| Drift detection | Server-side GATE 5 reminders |

### Synalux account

A Synalux sign-in provides the policy managed inference needs. Cloud features
such as cloud answers, memory sync, project- and prompt-aware skill routing, the
grounding verifier and team features come with the Synalux account that
includes them. The current plans and limits are shown at
[synalux.ai/pricing](https://synalux.ai/pricing) and under **Account** in
`prism dashboard`. Without an account, run `sync-skills.sh` from the repo to
populate all skills locally.

- Contributions require signing the [CLA](./CLA.md).
- "Prism" and "Synalux" are trade names of Synalux LLC; the Apache license does
  not grant trademark rights (see §6 of the license).

### License change (v20)

As of this release, prism-mcp is relicensed from AGPL-3.0 to Apache-2.0.
Prior versions remain under AGPL-3.0. Existing forks retain all rights
received under the original license.

| Product | License |
|---|---|
| **prism-mcp-server** (this repo) | [Apache-2.0](LICENSE) |
| **VS Code extension** (synalux-ai.synalux) | BSL-1.1 |
| **Web IDE** (synalux.ai/coder) | Synalux Terms of Service |
| **Prism AAC** | Proprietary (© Synalux LLC, all rights reserved) |

This repository is licensed under Apache-2.0. Cloud features (hosted inference, cross-device memory, team features) are provided by the Synalux cloud service under separate terms.

© 2026 Synalux, LLC.

---

## Release history

Earlier releases, newest first. The full list is in [CHANGELOG.md](CHANGELOG.md).

<details>
<summary>Show earlier releases</summary>

## What's New in v20.23.0

- **Your Ollama model, at full size.** On a plan with the top size class, the
  coder or reviewer model you choose runs at any size. Memory is estimated from
  the model's weights and context cache plus a 2 GB reserve, so models refused before now
  load. *Try it:* **Local AI → Models**, choose an Ollama model, then
  **3. Test → Test saved model**.
- **Its real context.** Prism uses the model's configured context (`num_ctx`)
  instead of a fixed 4,096 tokens, so longer requests fit.
- **One model for code and chat.** Chat uses your saved coder model; code stays
  on your device.
- **Images on Ollama.** A vision model saved under **Image model** reads images
  after the safety classifier allows them, and the dashboard's image test is
  offered for Ollama too. *Known limit:* a small classifier that thinks may run out
  of its read and refuse the image.

  ![Image model panel with Ollama as the image backend and a vision-capable Ollama model selected](docs/screenshots/local-ai-ollama-image-model.png)
- **Sign in once, then offline.** Prism downloads its safety policy from
  Synalux, checks its hash and keeps it on disk. Without it, local requests go
  back to your agent instead of running unscreened.
- **Fixes.** oMLX coding with no temperature now samples at 0, so drafts are
  repeatable; React and TSX code no longer fails the TypeScript check; settings
  inputs match the dark dialog.

## What's New in v20.22.5

- **Exact coder and reviewer assignments:** save the backend and model for each
  role. Explicit task choices take precedence. Prism refuses incompatible
  backend and model choices.
- **Owner-reviewed local tasks:** a task packet binds the reviewed request,
  runtime, model and environment for one execution through the oMLX bridge.
- **Independent image model:** Settings exposes a separate image choice from
  discovered oMLX/Ollama inventory, without changing coder/reviewer assignments.
- **Controlled local images:** compatible oMLX servers accept inline PNGs after
  model capability, settings and resource checks. Images and derived content
  stay local. Transport support does not certify recognition accuracy; a
  selected Ollama image model must report vision and needs a cleared image.
- **Memory and model switching:** count macOS free and file-backed pages once,
  and reclaim eligible idle oMLX models without interrupting active or pinned
  work. Memory estimates do not guarantee fit.
- **Answer origin:** the structured `prism_infer` result carries
  `output_origin` (`replaced`, `repaired` or `model`), saying where the final
  text came from. It is absent when the output is empty.
- **Reliability:** updated oMLX installer pin, device-key race fixes, dependency
  and CodeQL remediation, shared idle Factory polling, and the civilian-use
  policy correction for Syria. Full details are in [CHANGELOG.md](CHANGELOG.md).

## What's New in v20.22.4

- **Dashboard and CLI setup:** Settings → Local Coding and `prism local` install
  a pinned oMLX server/model pack with progress, retry and managed startup, or
  connect an existing server. See the [oMLX guide](docs/omlx.md) for requirements.
- **Saved coding preference:** choose Auto, oMLX or Ollama without restarting
  Prism. Auto prefers configured oMLX for eligible text-only coding; an explicit
  per-task backend overrides that preference.
- **Discovered model roles:** select installed coder and reviewer models for
  each backend, including the same model for both roles. Explicit task model
  choices win. Reported sizes and conservative memory estimates help compare
  choices; unknown metadata stays unknown and estimates do not guarantee fit.
- **Managed isolation:** model discovery, Hub cache and cluster launchers stay
  private to the managed installation. Competing Ollama residency refuses the
  call without unloading other jobs.
- **Setup-state hardening:** bounded reads use one file handle and reject
  symlinks, closing the filesystem race reported by CodeQL.
- **Vision boundary:** this release does not enable image requests through the
  controlled oMLX coding path. Picture-recognition tests remain separate work.

## What's New in v20.22.3

- **Dependency fixes:** Hono 4.13.11 addresses its static-path middleware
  bypass advisory; Vite 8.2.4 addresses its development editor-launch advisories.
- **Local resource probes use numeric loopback by default.** The default
  Ollama endpoint is now `http://127.0.0.1:11434`, so a stalled `localhost`
  DNS lookup cannot block those probes. Explicit URL overrides are preserved;
  IPv6-only servers need an explicit URL.
- **Read-only oMLX inspection accepts release-candidate versions.** Valid
  `rcN` labels no longer invalidate status. Inspection still reports
  generation disabled and the provider not qualified; it is not an activation
  or a generation check.
- **Stable oMLX setup:** the current setup link uses the Prism integration
  based on upstream `v0.7.1`. Stock oMLX still lacks the required control routes.

## What's New in v20.22.2

**Why it matters:** an agent that followed `session_task_route`'s advice was
refused on explicit oMLX before anything ran.

- **A complexity hint no longer refuses explicit oMLX.**
  `session_task_route` recommends a `task_complexity` for every code task. On
  explicit oMLX that hint could lead to an `omlx_model_ceiling` refusal of a
  call that passed the recommended arguments. The hint is now advisory there;
  an explicit `model_ceiling` set by the caller is still honoured. Thinking on
  oMLX stays with the server's settings.

## What's New in v20.22.1

**Why it matters:** on explicit oMLX, a long prompt could keep the device busy
for minutes while being classified, and `timeout_ms` did not limit it.

- **The call budget now covers classification.** `timeout_ms` starts before the
  safety screen, and each safety read is bounded by the remaining budget.
- **A failed read no longer holds the device.** On this path a failed safety
  read ends the call; before, a stalled server could keep a call busy for
  minutes.
- **Tests:** the owned-job marker tests pin the size limit and the
  non-blocking open directly.

## What's New in v20.22.0

**Why it matters:** on Apple Silicon, `prism_infer` can now draft code on an
oMLX server instead of Ollama, opt-in per call, behind its own safety screen.
Separately, the safety screen now covers two more kinds of request, on every
path.

- **Opt-in oMLX backend:** `local_backend: "omlx"` with `mode: "code"`, text
  only. Nothing changes for calls that do not ask for it. It **requires** the
  oMLX build with Prism's control routes, published as the
  [`prism-v0.7.1rc1` branch of dcostenco/omlx](https://github.com/dcostenco/omlx/tree/prism-v0.7.1rc1)
  ([install and settings](https://github.com/dcostenco/omlx/blob/prism-v0.7.1rc1/PRISM.md)); with stock oMLX every call is refused.
- **Its own safety screen:** requests are screened by a classifier on the same
  oMLX server, under the policy Synalux serves.
- **Fails closed:** if the safety screen cannot answer, the call is refused; it
  never falls back to Ollama.
- **Frees memory first:** Ollama's loaded models are unloaded before the call
  (they reload on the next Ollama call), so the two runtimes do not hold large
  models at once.
- **Safety screen, every path:** the screen now covers two more kinds of request
  on every path.

## What's New in v20.21.27

**Why it matters:** a script that feeds Prism Browser through a pipe can
now pause between blocks of commands. Before, commands that had already
arrived waited for the next write, and never ran if the 600 s idle timeout
came first, so a script that checked a result before sending more stalled
and then failed.

- **Every piped command runs when it arrives.** The reader waited on
  `select()` for new pipe data while `readline()` had already buffered the
  commands sent so far. It now reads the descriptor itself and decodes it as
  the text stream did (its encoding, universal newlines). Measured with two
  commands written together and a third written only after the reader hands
  over the second: the second came out only with the third before, and
  before the third is written now.
- **Unchanged:** the idle timeout, `\` line continuation (CRLF endings
  included), comment lines, and streams `select()` cannot watch, now read
  blocking. At the idle timeout, a command still being written is dropped,
  never run cut short.

## What's New in v20.21.26

**Why it matters:** a request that mixes routine and sensitive work is now
screened as a whole by the safety screen that decides whether a request may run
on your device. Before, it could be answered by a local model without a full
screen.

- **What happens to a flagged request.** A flagged text request is escalated or
  refused according to your plan and `cloud_fallback`; a refusal says why.
  Requests the screen clears remain eligible to run locally.
- **Limits.** The screen can miss a request, and a missed request still runs
  locally; review local answers accordingly. A request with images is processed
  on this device and is never sent to the cloud.

## What's New in v20.21.25

Semantic memory search now automatically applies ACT-R ranking, combining
relevance with recency, frequency and associations. **Account & Settings →
Preferences → Automatic Memory Ranking (ACT-R)** lets you opt out after an AI
client restart; an explicit environment value takes precedence.

Synalux Cloud uses authenticated, owner-scoped access-history and candidate-link
APIs. Cloud deployment requires the matching Portal history migration. Stored
importance thresholds remain separate, and HRR drift detection remains independent.

## What's New in v20.21.24

- Synalux cloud preserves initial importance and handles votes, graduated
  insights, and stale-score decay through the authenticated Portal API.
- Voting rejects inactive or inaccessible records; decay preserves archived
  history. Existing scores remain unchanged.
- Graph importance thresholds use stored scores. Automatic retrieval ranking
  and access tracking do not automatically turn ordinary memories into high-score rules.

## What's New in v20.21.23

- Factory routes suitable bounded implementation prompts and executes only the
  allowed file actions, with independent verification and explicit lifecycle results.
- Paid pipeline creation, updates, aborts, and verification records use the
  authenticated Portal API. Startup waits for paid storage initialization before
  reporting Factory readiness.
- The default-enabled toggle distinguishes the saved setting from the active
  MCP setting and shows when a restart is required.

## What's New in v20.21.22

- Factory pipeline lists for cloud accounts use the authenticated Portal API,
  including exact project and status filters, without direct database credentials.
- Invalid, incomplete, or oversized reads show an unavailable state. A valid empty
  list remains distinct from a failed read.
- This release covers pipeline lists. Cloud pipeline creation, controls, and
  execution still need separate validation.

## What's New in v20.21.21

- Prism Dashboard now reports unavailable analytics and factory reads clearly,
  prevents stale project results, and keeps graph filters and counts in sync.
- Project analytics can be read through the authenticated Portal API with
  validated 14-day activity data.

## What's New in v20.21.20

- Fixed: a `session_save_ledger` call refused with `context_not_loaded`, or the
  greeting-only reply that writes nothing, restarted the hourly drift reminder.
  A ledger save restarts it now only when it writes an entry.
- A written ledger entry's reply also asks for the handoff when the checkpoint
  ends a unit of work.
- A ledger save skipped as a duplicate of one saved in the last 5 minutes now
  says nothing new was written, instead of "saved".
- Fixed: with Supabase storage, a handoff whose save failed was reported as
  updated. It is now an error the agent can see and retry.

## What's New in v20.21.19

- Prism Browser emulates phones and tablets. `--device iphone-17`, or one of
  five other measured iPhones and iPads, turns on touch CSS, the pixel ratio,
  and the iPhone safe area, so a layout that only breaks on the phone can be
  caught in a test. `--touch`, `--device-scale-factor`, and `--safe-area` set
  each part on its own.

## What's New in v20.21.18

- Fixed: when a save was refused with `context_not_loaded`, the instructions
  Prism installs for Claude Code, Codex and Gemini CLI forbade the one call
  that recovers. The refusal now prints that call, `session_load_context`
  with the same project and conversation_id, and the installed instructions
  allow it. First-turn startup is unchanged.

## What's New in v20.21.17

- Fixed: the on-device screen refused some ordinary coding requests. With a
  Synalux account (free included), it now reads each request through a policy
  that Synalux serves, pinned by its SHA-256. Without an account, or with
  images attached, the screen is unchanged.
- `prism_infer` route mode: set `allow_parallel_calls` to keep a reply that
  calls several of the tools you offered in `allowed_tools`.

## What's New in v20.21.16

### Conversations: checked on your device

- A local answer to a conversation is checked on your device before it is
  served. If the check fails or cannot run, the answer goes to the cloud when
  your plan and settings allow it, and is withheld otherwise.
- Where your plan includes it, a local answer that passes is also confirmed by Synalux, on
  a copy pseudonymized on your device; the mapping stays on your device. With
  an image attached, or with the cloud off, the checked local answer is served.
- Local use needs no account and has no cap on the local model size. A Synalux
  account can add multi-turn `prism_infer` and cloud answers.
- Optional You.com web search: set `YDC_API_KEY` to enable
  `youcom_web_search` (contributed by @mouse-value-add in #227).
- Fixed: a system prompt built into some local models had turned some answers
  into tool calls and made the on-device screen refuse some ordinary requests;
  Prism's own requests are no longer answered as a tool router.

## What's New in v20.21.15

### Follow-ups: see what runs locally, and a stricter screen

- `local_savings` (and `prism savings`) shows a line for follow-ups, calls that
  carried your conversation. It covers how many the local model answered, how many the on-device screen refused and
  at which stage, how many your plan's multi-turn limits refused, and how many
  went to the cloud.
- A short chat answer ("16", "Yes") counts as an answer. Before, the quality
  gate treated it as empty and re-asked the cloud.
- A follow-up the on-device screen cannot answer is escalated or refused
  according to your plan, not served locally.

## What's New in v20.21.14

### Skills load when they help, and you can see why they loaded

- Background task notifications, reports from other agents and continuation
  summaries no longer load skills in the middle of a task, so a word inside an
  agent's report cannot pull in unrelated rules.
- Pasting Prism's startup output into a prompt no longer loads skills that
  happen to share a word with it.
- Tasks that say they need host tools or reserved judgment stay with the host
  instead of failing on the local worker.
- Every routed-skills header ends with the routing table version (for example
  "Routing table v41."), so a past skill load can be checked against the exact
  rules that chose it.
- Skills with their own triggers now load even when their file uses Windows
  line endings or mentions `prompt_triggers:` in its description; before, they
  were delivered but silently never loaded.

## What's New in v20.21.13

### Paid plans and trials are clear in Account & Settings

- Free users can open the Prism plan comparison and start a 14-day trial.
- Trial users see their paid tier, exact end date, and the action to add payment
  details before automatic cancellation.
- Active and payment-recovery states lead to the correct hosted billing action;
  an unavailable verification is labeled instead of being presented as paid.
- Local Prism Free remains available without an account or subscription.

## What's New in v20.21.12

### Multiple MCP hosts keep a working dashboard link

- Each running Prism host now registers its local dashboard independently.
- `prism dashboard` and the startup message verify the newest candidates and
  fall back to an older live dashboard when a newer host stops.
- Instance cleanup cannot remove another host's registration, and the open
  message preserves the linked account and plan description.

## What's New in v20.21.11

### Linked accounts persist across dashboard refreshes

- A host process with an obsolete launch credential now recovers from the
  newer account saved by the dashboard after the obsolete credential is
  rejected.
- Valid host credentials remain authoritative; sign-out, concurrent account
  changes, network failures, and server failures do not trigger an unsafe
  credential switch.
- `prism dashboard` opens the active local dashboard without relabeling a
  linked Standard, Advanced, or Enterprise account as Free.

## What's New in v20.21.10

### Signed-out Free dashboards keep working locally

- Signing out now switches Project View, project details, and graph reads to
  local SQLite without requiring an account, configuration edit, or restart.
- The saved Synalux backend preference remains ready for the next sign-in;
  accidental missing cloud credentials still fail closed.
- Latest Activity uses the newest durable session when it is newer than the
  saved handoff. Recent Sessions are newest first, and saved handoff versions
  remain available as restore points.

## What's New in v20.21.9

### Prism Free opens without a Synalux account

- Run `prism dashboard` to open the current local Mind Palace. No sign-in,
  account-link code, API key, paid plan, or Free-plan redemption is required.
- A bare local dashboard address now gives the exact local-open command instead
  of rendering a broken account state.
- Account & Settings shows Prism Free as active. Synalux linking remains an
  optional action for cloud sync, billing, and paid features.
- Local access stays protected without printing its browser capability into
  startup output, and unsafe state paths or redirected identity probes fail
  closed.

## What's New in v20.21.8

### Dashboard graphs use the authenticated Portal

- The selected cloud project now shows its real session nodes and stored links
  instead of collapsing to a keyword-only project bubble.
- **Synthesize Edges** uses the authenticated Synalux Portal embedding contract;
  the Prism dashboard process does not need a Google or Gemini API key.
- Existing vectors and links are reused on repeat runs, synthesis fan-out is
  bounded, and Portal failures are shown rather than rendered as an empty graph.
- **Account & Settings** now shows the current user, role, and Free, Standard,
  Advanced, or Enterprise plan, with visible sign-in, upgrade, billing, and
  sign-out actions.
- A selected paid plan survives the Portal sign-in round trip, live and test
  Stripe catalogs resolve every paid tier, and localized checkout never reuses
  a USD Price for another currency.

## What's New in v20.18.1

### Task skills survive compaction and update in place

- **Prompt-routed task skills now return after compaction.** The hook restores
  the three most recently active task skills alongside the protected-floor
  digest, so a short follow-up such as `continue` keeps the workflow and visual
  verification rules that governed the work before context was compacted.
- **A completed managed-skill sync refreshes active task rules on the next
  prompt.** The hook compares the materialized generation on disk with its
  per-session state, re-authorizes every restored name against the current
  manifest, and injects the current bodies. A downgrade clears stale paid task
  state; Prism-managed directories cannot use the user-owned local-skill
  exception.
- **User-owned local skills now route with their actual body.** A local
  `SKILL.md` remains usable while signed out, while an entitled platform body
  takes precedence if both sources use the same name.
- **Codex hook context is anchored to the user's request.** Routed rules tell
  the model to execute the preceding user request with the rules applied,
  avoiding the trailing developer-context placement being mistaken for a new
  task. The anchor and all restored content share the 9,800-character limit.
- **Hook version 5 enforces its command version.** A still-running host with a
  trusted v4 command cannot execute the rewritten v5 script. After upgrading,
  run `prism connect --refresh --no-models`; Codex must trust both new v5 hook
  entries in `/hooks`. Restart the host if it has not reloaded the new hook
  definitions. Once v5 is active, later skill-body generations refresh on the
  next prompt without another host restart.
- State names are validated and bounded before they become CLI arguments, and
  the two-call refresh paths fit inside the host's 15-second hook timeout.

## What's New in v20.18.0

### The protected floor rides the bootstrap — and survives compaction

- **`session_bootstrap` now inlines a digest of the protected floor** on
  plans that include it, at standard and deep depth: one inert line per rule,
  derived from each skill's first paragraph (or its pinned `digest:`), plus its
  section map. Small-context hosts such as Codex were re-reading the skill
  files every session because the bootstrap only *named* them. The digest is paid for on top of the context budget, so
  the ledger/handoff share at every depth is byte-identical to before. Quick
  depth stays names-only — the opt-out.
- **A second hook re-injects the digest after compaction.** `prism connect`
  registers the prism-route script on `SessionStart` matched to `compact`
  (Claude Code and Codex); it runs `prism floor-digest`, which applies the
  same tier and depth decisions as the bootstrap, and adds nothing on
  startup/resume/clear. Hosts without hooks (Gemini, Cursor) still get the
  digest on every bootstrap. **Codex: UNVERIFIED against a live compaction.**
  The hook is registered and the script accepts the documented payload
  spellings, but no Codex compaction has been observed end-to-end; on a
  payload it does not recognise it re-injects nothing rather than something
  wrong. If the digest comes from a generation whose skill files never
  finished syncing, the re-injected block carries the same STALE warning the
  bootstrap shows.
- **Codex trust is reported honestly after a hook rewrite.** Approvals are
  keyed by definition hash, so a rewritten `hooks.json` — this release adds
  the SessionStart entry — voids prior trust: connect prints AWAITING TRUST
  for both entries instead of a green ✓ for a hook Codex would silently skip,
  and trust recorded for an older hook version is never mistaken for current.
- **A host config that no longer parses is left alone.** If
  `~/.claude/settings.json` or `~/.codex/hooks.json` exists but is not valid
  JSON, connect keeps it byte-identical, registers no hook there, and says so
  — it no longer replaces the file with a minimal hooks-only one. The npm
  postinstall notice says the same, instead of asking you to trust a Codex
  hook it never registered.
- Fixed: a symptom-routed skill whose closing frontmatter fence is its last
  line was inlined with its YAML (triggers included) as if it were the rule.
- Fixed: a digest line that crosses into a new section keeps that section's
  heading in front of it — whatever opened the section (an H2, a mid-document
  H1, an empty heading, a setext underline) — so "Delegate to" / "Do NOT
  delegate" rules cannot read with the wrong polarity once joined. A skill
  file on disk is used only when it digests: empty, cut off inside its
  frontmatter, or frontmatter-only files fall back to the stored copy instead
  of rendering YAML as the rule.
- Fixed: on Windows, a Codex hook approval is recognised even though Codex
  stores the path with escaped backslashes.
- The publish gate now refuses release notes that run *ahead* of the package
  version (CHANGELOG, README, translated READMEs) — reading the newest
  version on the heading line, so a `v20.17.3 – v20.18.0` range counts as
  20.18.0, and surviving a typographic apostrophe or a BOM.

## What's New in v20.17.3

- **A plugin install can no longer enable the prompt-routing hook.** The
  package's maintenance paths (npm postinstall, server startup) now only
  refresh a hook that an explicit `prism connect` previously installed —
  a prism MCP registration in host config no longer counts as consent.
  First install of the hook happens through `prism connect` or not at all.
- **The Claude Code plugin launcher is fully deterministic.** It runs the
  exact pinned server version with npm lifecycle scripts disabled, and
  the plugin now documents its security posture in `plugins/prism/README.md`.

## What's New in v20.17.2

- **Pasted logs can no longer falsely activate skills.** Symptom-triggered
  routing now strips fenced blocks and routable skill-name mentions (including
  inside compound identifiers like container/pod names) from the routing view
  of a prompt, so quoting an agent log or a skill list doesn't load skills the
  text merely mentions. Skills named by ordinary words keep routing normally.
- **Symptom-routed skills now arrive whole.** Startup budgets deliver the full
  rule text at every depth that fits; when a rule genuinely cannot fit, the
  display says exactly how much is missing and how to load the rest, instead
  of silently truncating.
- **Routing can no longer be silently disabled by one bad skill.** Corrupt or
  hostile trigger tables — wrong value shapes, patterns named after object
  prototype properties — are skipped per entry instead of taking down all
  prompt routing (or, in one case, the vault export) for the session.

## What's New in v20.17.1

- **Fixes a broken CLI in 20.17.0** — a command-name collision made every
  `prism` CLI invocation exit with a commander error at startup (the MCP
  server was unaffected). The handoff-sync command is `prism handoff …`;
  `prism sync` remains cross-backend data synchronization. If you installed
  20.17.0, update.

## What's New in v20.17.0

### Cross-Machine Session Handoff — End-to-End Encrypted

- **Resume a session on any of your machines.** With `prism handoff enable` (paid,
  off by default), each `session_save_handoff` seals the handoff to all your
  account's device keys and relays the CIPHERTEXT; another machine pulls with
  `sync_pull_handoff` (or `prism handoff pull <project>`) and opens it locally.
- **The relay stores ciphertext only** — X25519 + AES-256-GCM sealed
  envelopes. No key that opens a handoff ever exists server-side. The channel
  is deliberately separate from savings sync, which carries counters only.
- **TOFU device pinning** surfaces a compromised relay: sealing to a key this
  machine has never seen warns loudly, keyed on the client-derived recipient
  id so a swapped key can't hide behind a familiar device name.
- `prism handoff status|devices` to inspect; revoke a lost machine from the portal.

## What's New in v20.16.0

### Local usage reports

- **`local_savings` tool and `prism savings` CLI** show eligible local tokens
  across the full ledger, recent periods or a custom `--days N` window.
- **Team roll-up (paid)** — `prism savings --sync-enable` uploads per-day
  counters only (never content; the payload is a closed field set the server
  also enforces); `prism savings --team` shows the workspace-wide total with
  per-member share. Off by default.
- **E2E sync foundation** — sealed multi-recipient envelopes (X25519 +
  HKDF-SHA256 + AES-256-GCM on node:crypto, no new dependency) and per-device
  identities, adversarially reviewed: cross-machine session sync will ship on
  a relay that only ever stores ciphertext.
- **Push-time public-leak guard** — outgoing diffs AND commit messages are
  scanned before anything leaves the machine.

## What's New in v20.12.1

- **`prism connect --refresh` now converges every registration it owns**, not
  just the top-level one — directory-scoped entries could otherwise keep
  launching an old build indefinitely.
- **`prism update` checks the installed package**, not the CLI that happens to
  be running, so it can no longer report "current" while the install is stale.
- **The opt-in scheduled updater can actually start** — the LaunchAgent now
  carries a PATH that includes node and npm.

## What's New in v20.12.0

- **Prism now tells you when it's out of date.** Session startup shows a
  one-line update notice when a newer release exists — cache-backed, at most
  one registry check per day, silent offline. `PRISM_NO_UPDATE_CHECK=1`
  opts out.
- **Hands-free updates, if you want them.** `prism autoupdate enable` sets up
  a daily `prism update --if-idle`: it updates only the global npm package,
  defers while any Prism server is running, and never touches host
  configuration — that stays behind a visible `prism connect`.

## What's New in v20.11.1

- **Saving memory never gets refused.** The save path used to reject
  `session_save_ledger`/`save_handoff` calls when its path-to-project
  heuristic disagreed with the project you declared — and the registry the
  heuristic trusted could contain junk from earlier auto-registration, so
  legitimate sessions ended unsaved. Your declaration now always wins; the
  disagreement is returned as an advisory warning, and auto-registration
  only accepts real repository roots.
- **Screenshots are evidence again.** `prism browser` captures on macOS were
  silently *upscaled* to the size cap, so a screenshot no longer showed what
  actually rendered. Only genuinely oversized captures are resized now, and
  the cap no longer clips a standard 1920-wide viewport.

## What's New in v20.10.0 – v20.11.0

- **Skill routing now works mid-session.** New prompts are matched on-device
  as the conversation moves — not just on turn one — and injected within each
  host's real context limits (Claude Code caps hook output at 10k chars;
  Codex truncates by default), with pointer-first delivery when a payload
  can't fit inline.
- **`prism connect` is a converge command.** It self-updates first, re-execs,
  then reconciles MCP registration, skills, and hooks — no more
  "fresh config, stale code" machines.
- **Scoped skills route on prompts too**, and startup output survives hosts
  that discard structured tool content.

## What's New in v20.9.0 – v20.9.3

- **Your skills follow your account.** `skill_save` stores a skill at the
  scope you choose: this machine only (`local`, works offline and signed out),
  your account (`user` — every machine you sign into receives it), or a
  workspace (`team` — shared with members, admin-managed, optionally targeted
  to specific people).
- **Trim the catalog you don't use.** `skill_manage` can release platform
  skills you never touch — freeing host skill-catalog budget — and restore
  them any time, losslessly. Deleting a scoped skill archives its final
  content locally first, so nothing is ever silently unrecoverable.

- **Delivery that queues instead of failing.** Concurrent sessions no longer
  starve skill sync on the local config store (WAL + busy-timeout) — a failure
  that previously reported only "partial" where nobody could see it.
- **Withheld rules still bind.** When the context budget can't inline a
  skill's text, the manifest of withheld names now states that those skills
  still govern the work and names every way to load them before completion
  claims.
- **The budget the floor never spent.** A long-standing accounting bug meant
  no unprotected skill ever inlined at any normal context level — the
  always-inlined protected floor was debiting the budget meant for everything
  else. Task-matched skills (like the completion-evidence checklist) now
  actually arrive.

## What's New in v20.8.2

- **Skill delivery now admits failure instead of hiding it.** A filesystem
  permission edge case (a umask stripping the owner-execute bit) could leave
  skill sync writing nothing while reporting itself current. Broken managed directories are repaired in place,
  every directory is created umask-proof, and the repair path refuses symlinks
  via an `O_NOFOLLOW` descriptor.
- **A stale install tells you at startup.** Prism now tracks the generation
  that actually reached disk separately from the one the database accepted; if
  they diverge, the startup banner says so in a warning placed where display
  truncation cannot cut it. A successful sync clears it automatically.

## What's New in v20.7 – v20.8.0

- **First run proves the memory instead of describing it** — `session_bootstrap`
  seeds one demo memory and shows it *recalled from disk*, so the save→recall
  loop is felt in session 1. One-shot, contained in its own `prism-demo`
  project, removable with one call.
- **Dashboard fixed** — a quoting typo (shipped 2026-05-29) killed the inline
  script at parse time, so every dashboard since rendered "Loading projects..."
  forever. Fixed, and the ES5 lint now `node --check`s the built inline script
  so an unparseable dashboard can never ship again.
- **Trusted Publishing** — npm releases authenticate via GitHub OIDC. No stored
  token to expire or leak, and every release carries a signed [provenance
  attestation](https://docs.npmjs.com/generating-provenance-statements) — you
  can verify the tarball you install was built from this repo by CI
  (`npm audit signatures`).
- **TLS enforced for cloud sync** — a remote `http://` storage URL is upgraded
  to `https://` instead of silently sending session content in the clear.
- **Codex plugin collision + enabled-state detection** — `prism connect` skips
  its own registration only when a plugin *actually* provides `prism-mcp`
  (cache present **and** enabled), preventing both duplicate and missing
  servers.
- Windows CI stabilized; registry/npm listings realigned and deduplicated.

## What's New in v20.6.0

### Delivery Is Not a Suggestion

The protected floor had outgrown every delivery budget: "unprotected" had
quietly come to mean "never delivered".

- **`ask-first` and `feature-preservation` join the protected floor.**
  Protected skills are always inlined; these two now reach every session.
- **Sync conflicts are loud and named.** Startup used to say "· 2 local
  conflicts preserved" while safety skills sat months stale; it now names each
  frozen skill and states how to resume updates.
- **`--storage` accepts `auto` and `synalux`** — the CLI rejected its own
  documented default and the production backend.
- **Disclosure:** skill delivery informs; it does not gate. A host agent can
  still act against a loaded rule. If your
  threat model includes an agent acting against a loaded rule under task
  pressure, pair this package with mechanical gates (hooks, permissions,
  least-privilege roles). True of every prior release; stated from this one.

## What's New in v20.5.3

### Grounding Evidence Carries Its Age

Memory-grounded answers labelled their sources but never dated them, so a
two-year-old note and yesterday's reached the model identically. Nothing in the
evidence let it discount the stale one. Prompted by an external review naming
the right risk for local-first memory: *the data stays local, but bad grounding
becomes permanent* — storing everything on your machine removes the outside
pressure that would otherwise surface a stale note.

Evidence now reads:

```
[SOURCE 1: ledger:8286581d (recorded 2025-05-29, 431 days ago)]
```

The date already existed in storage and was being dropped at the snippet layer,
so this is plumbing rather than new data collection. Zone-less SQLite
timestamps are normalised to UTC — read as local, a ten-minute-old record
parsed hours into the future and its age was suppressed entirely, meaning the
feature silently did nothing on the freshest memories. An absent or unparseable
date renders as nothing rather than defaulting to now; defaulting would make
the oldest memories, the ones most likely to be stale, appear freshest.

`tests/integration/grounding-staleness.test.ts` runs the reviewer's own probe —
seed a deliberately outdated note beside a contradicting fresh one and assert
the model receives both, visibly dated. Anyone can run it.

**Not solved, and not claimed:** retrieval does not weight recency. A stale note
shown *beside* a fresh one is the easy case — the model sees both dates and can
weigh them. The hard case is a stale note retrieved *alone*, because ranking is
by keyword match and an old store returns old results; then the age label is the
only defence and there is no fresher record to compare against. Tracked as
`TECH_DEBT.md` #4.

## What's New in v20.5.0 – v20.5.2

<a id="the-first-message-never-leaves-your-machine"></a>

### Prism matches first-message keywords locally

Symptom-triggered skills — the rules that fire on "can't see X", "no rows",
"the list is empty" — are meant to load on the turn an incident report arrives.
They never did: every host template called `session_bootstrap` with `{}`, so
there was no prompt to match against.

Fixing that raised the question of where matching happens. It now happens
locally. The 28 keyword rules are already public, so there was nothing a local
match could not compute, and `callPortal()` has no `prompt` parameter at all —
the guarantee is structural, not a promise. The portal request carries the
project and role only.

A matched rule now arrives as **content**, not as a name. Native hosts outside
the skill-file mirror had no way to read a rule they were only told about, so
the rule body is inlined into the startup display, bounded and sized against
the real per-project budget.

## What's New in v20.4.0

### An Explicitly Named Cloud Backend Fails Loud

Setting `PRISM_STORAGE=synalux` or `=supabase` with incomplete credentials used
to downgrade silently to local SQLite. The switch was logged to stderr, which
MCP hosts discard, so nothing surfaced it: sessions kept serving stale local
context while the cloud held newer history, and `context_source` read `local`
rather than any kind of warning. A session could run that way for weeks.

Naming a backend outright is a strong statement of intent, so it now throws —
naming the missing variables and the `PRISM_STORAGE=local` opt-out — instead of
quietly splitting your session history. `auto` is unchanged: it keeps its
documented `synalux > supabase > local` degradation, pinned by a test.

**Upgrade note:** if you explicitly set `PRISM_STORAGE=synalux|supabase` and
your credentials are incomplete, startup now fails with a named error instead
of silently using local data. That error is the fix — set the missing variable,
or choose `PRISM_STORAGE=local` deliberately. Default (`auto`) configs are
unaffected.

The throw is deliberately not treated as a recoverable startup fault: that path
exists for transient errors (rate limits, 5xx, DNS), which may degrade behind a
visible notice. A missing credential is a configuration fault and must not be
papered over.

Also: the skill block is now budgeted by default rather than only on request,
so a large skill payload cannot crowd out briefing and history.

## What's New in v20.3.2

### Web Scholar: SSRF Hardening

Security release. Web Scholar scrapes article URLs that come from
search-engine output, so the target is attacker-influenceable through SEO
poisoning — and because what it scrapes is written into the memory corpus and
passed to the configured LLM, a redirection to a local address meant reading an
internal service *and* sending the result onward.

The host guard matched string prefixes instead of parsing the address, and six
spellings of a local address got through: `[::1]` (`URL.hostname` keeps the
brackets), `127.0.0.2` (only `.1` was enumerated, not all of `127.0.0.0/8`),
`0.0.0.0`, `[::ffff:127.0.0.1]`, `localhost.` (a trailing dot defeated every
suffix check at once), and `[64:ff9b::7f00:1]` (NAT64 embeds IPv4 in its low
bits). Host classification now parses addresses and also covers CGNAT,
benchmarking, multicast, reserved, and IPv6 unique-local and link-local ranges.

DNS rebinding is closed too. Every check read the URL string, so a hostname the
attacker controls passed all of them and could still resolve to `127.0.0.1`.
Targets are now resolved first, every returned address is validated, and the
connection is pinned to those addresses so the name is never resolved a second
time — which also shuts the window between the check and the connect.

Scrape failures no longer vanish into a bare `catch {}`, a run is bounded by
`PRISM_SCHOLAR_SCRAPE_BUDGET_MS` (default 60s) instead of stalling on a raised
article count, and responses are capped at 8 MiB.

This is reachable only when scholar actually runs — `scholar_research`, or the
background loop under `PRISM_SCHOLAR_ENABLED=true` — and when the attacker also
controls DNS or a search result. Upgrade if you use Web Scholar.

---

## What's New in v20.3.1

### Prism Browser Reports Real Failures

`prism browser` could not fail a test. `eval 1 === 2` returned `status: ok`
with exit code 0, a page serving HTTP 500 reported `status: ok`, and console
errors and uncaught page exceptions were discarded entirely. This release adds
assertions — `assert-text`, `assert-visible`, `assert-count`, `assert-url`,
`assert-title`, `assert-eval`, `assert-no-page-errors` — that return
`status: failed` and a non-zero exit. `open` now reports `http_status` and
fails on 400 or higher, screenshots are validated rather than assumed, and
`eval` returns native JSON with its type instead of a Python `repr`.

The fingerprint layer had never been applied: a wrong keyword argument made
the stealth library throw on every launch while the runner reported it as
active. It is fixed, and a layer
that cannot be applied now fails loudly. The headless build no longer
advertises itself through `navigator.userAgentData` or the `Sec-CH-UA` header,
and a patch that corrupted `Object.getOwnPropertyDescriptor` on every page
under test has been removed. These remain best-effort test aids, not a
guarantee against bot detection.

`--local-only` now actually isolates: WebSocket, EventSource, WebRTC and
`sendBeacon` egress bypass request routing and were never blocked, and service
workers were allowed through. `--cleanup` was a no-op in the two modes agents
use. Site isolation, phishing detection and popup blocking are no longer
disabled by default, since these profiles hold live authenticated cookies.

New for test runs: `--ephemeral-profile` and `--storage-state` for hermetic
authenticated flows, `pages`/`switch-page` so OAuth popups are reachable,
`--fail-fast`, `--fast`, `--trace`/`--video`/`--har`, and
`profiles --prune-older-than` for profile maintenance.

---

## What's New in v20.2.7

### Session Saves Survive Agent Restarts
Prism now remembers that a conversation successfully loaded its project context
when the MCP server restarts or another Prism process handles the next request.
`session_save_ledger` and `session_save_handoff` no longer fail with a false
`context_not_loaded` error in that flow.

The recovery remains fail-closed: authorization is limited to the exact project
and conversation, expires with the existing context window, and stores no
plaintext conversation identifier. Cross-project, forged, malformed, expired,
or future-dated receipts are still rejected. The release also updates PostCSS
to the patched 8.5.23 release.

---

## What's New in v20.3.0

### Hybrid Memory Search (Portal Tier)

`session_search_memory` on the portal tier (Synalux-backed installs) now
fuses semantic similarity with exact-term lexical matching via weighted
reciprocal-rank fusion. Exact identifiers — function names, error strings — now rescue queries that
embedding similarity blurs. Results say how they were found — `hybrid retrieval`
headers, per-hit `sem#/lex#` arms — and a lexical-only rescue is labelled
`exact-term match` instead of pretending to a similarity score. Local
SQLite installs keep pure vector search; hybrid needs the portal's
lexical index.

## What's New in v20.2.6

### Safer Configuration Updates Across Every Agent
`prism connect` now reads Claude, Cursor, Gemini, and Codex configuration
through a single verified file snapshot, preventing another process from
swapping a file between Prism's safety check and its read. Supported symlinked
dotfiles still work, while dangling or planted symlinks fail loudly instead of
being followed or overwritten. This release also carries the patched
dependencies and cross-platform release checks introduced in v20.2.5.

Direct use of any downloaded model through local Ollama remains free on every
plan.

---

## What's New in v20.2.4

### Reliable Session Memory That Shows Work, Not Greetings
Greeting-only assistant replies are skipped before ledger writes. Existing
greeting rows are filtered at read time across native startup, MCP context, and
`prism load --json`, while entries containing decisions, TODOs, changed files,
or non-session events remain visible. Historical rows are not destructively
deleted. If Synalux has a transient startup failure, Prism displays one bounded
local last-good snapshot and clearly labels it; permanent authorization or
validation failures still fail loud, and later writes remain cloud-routed.

---

## What's New in v20.2.2

### One Local-First Workflow Across Every Agent
`prism connect` now installs one orchestration contract for Claude Code,
Claude Desktop, Cursor, Gemini CLI, and Codex. Bounded delegated work goes to
`session_task_route` and the local `prism_infer` worker first; routine work must
not create background host agents. Local workers can receive the active
project's dashboard-configured quick, standard, or deep memory and select a
RAM-safe model at call time. The router forwards complexity but does not choose
the model; `prism_infer` owns the final decision using memory and context fit,
installed models, live RAM, entitlements, and explicit caller overrides.

Codex and Gemini native agent fan-out are disabled during connect (changed in
20.6.0, see [host subagents](#what-prism-connect-changes-about-host-subagents)). Codex keeps
a two-thread, one-level Terra/low fallback profile if the developer explicitly
re-enables native agents later. Claude Code keeps native agents as a last-resort
path but pins their model to Sonnet. Cursor and Claude Desktop do not expose a
supported global subagent-policy file, so they receive the identical workflow
through Prism's MCP server instructions. `prism_infer` safety boundaries and
the host's final verification responsibility are unchanged.

### Subscription-Tier Skills Arrive Before the First Host Launch
`prism connect` now downloads the authoritative Synalux skill manifest and
materializes entitled packages in the native `~/.agents/skills` directory
before the command exits. Codex therefore sees the current skillset on its
first launch instead of requiring a second restart. Prism rechecks the same
snapshot at MCP startup, session load, and every five minutes—skill delivery
never depends on a host lifecycle hook.

On the first user turn, Prism's native skill, MCP metadata, and managed host
instructions request one `session_bootstrap({})` call. Prism then uses the
dashboard's developer name, Auto-Load Projects, and quick, standard, or deep
setting. The response stays focused on greeting and session state because tier
skills are already present in the host's native skill directory.

Hook-free MCP can provide and prioritize that ready-to-display block, but the
host model still owns the final assistant message and may summarize it. Prism
does not claim a deterministic verbatim greeting on third-party chat surfaces;
that would require a host lifecycle hook, launcher, extension, or Prism-owned
panel. Context loading itself remains complete even when a host shortens the
visible reply.

Free accounts receive only the public hook-free `prism-startup` package; the MCP
server still supplies a compact, non-proprietary safety and evidence contract.
Authenticated paid accounts receive the protected behavioral and engineering
packages plus the current subscribed routing set. The paid
`evidence-first-protocol` keeps ordinary coding lightweight: one correlated
reproduction is enough to begin an edit, while strict acceptance starts only
before a completion claim, push, or release and inspects only the exact artifacts
used as proof. Upgrades install newly entitled packages; verified downgrades
remove only Prism-owned packages while preserving local skills and locally
modified conflicts.

When upgrading an older Claude Code installation, `prism connect` removes only
the exact Prism-owned startup, skill-sync, handoff, and drift hook actions from
the legacy bootstrap. It also removes the recognized legacy Prism startup
sections from `~/CLAUDE.md`, preserves every other instruction, and installs a
small ownership-marked native block that selects `session_bootstrap({})` on the
first turn. User hooks, custom instruction sections, and near matches remain
untouched; native skills and server-side reminders preserve those Prism
features without depending on host lifecycle hooks. On Claude Code and Codex
connect additionally registers the prism-route script three times: on every
prompt (mid-session skill routing), on `SessionStart` matched to `compact` only
(post-compaction protected-floor digest, project and `conversation_id`), and on
`PostToolUse` matched to the four Prism session calls (it keeps the last
accepted project and `conversation_id` on this machine for the compaction).
Because hosts expose no native
session-end callback, handoff at shutdown is instruction-driven rather than a
guaranteed lifecycle event.

After Claude Code's native user registration succeeds, the same default or
`--refresh` command checks the nearest `.mcp.json` from the current directory
through the home directory. It removes only the exact legacy
`prism-mcp` entry `{ "command": "npx", "args": ["-y", "prism-mcp-server"] }`
that would otherwise shadow the user registration. Custom Prism entries and
their additional fields, plus unrelated servers, are preserved; malformed
files fail loud without changes. `--dry-run` reports the recognized migration
without changing the file.

---

## What's New in v20.2.1

### Subscription-Aware Memory Storage
`prism connect` now carries an explicit `PRISM_STORAGE=auto|local|synalux|supabase`
into every managed host registration and rejects invalid values before changing a
config file. In `auto`, a portal-confirmed free tier uses local SQLite, while
Standard, Advanced, and Enterprise use Synalux cloud memory. If entitlement
resolution is unavailable, Prism fails closed instead of splitting history across
backends. Storage remains independent of local-first model routing.

---

## What's New in v20.2.0

### One Command Connects Every Supported Host
Install Prism globally and run `prism connect`. It detects Claude Code, Claude
Desktop on macOS, Windows, and Linux (beta), Cursor, Gemini CLI, and Codex, then safely registers the
server from the installed package. Existing custom entries are untouched;
`--dry-run` previews changes and `--refresh` updates only Prism-managed entries.

---

## What's New in v20.1.0

### Every Inference Outcome Is Now Observable
`prism_infer` gains a failure contract: pass `escalation: "report"` and every call returns a structured `gate_outcome` — `success`, `degraded` (gate-failed output served anyway, explicitly flagged), or `refused` (typed, with reason, instead of a thrown error). Degraded output can no longer serve silently.

### Big Prompts Work Locally
Prompts over the safety screen's prompt limit were blanket-refused when cloud was off. Now they are screened under the served safety policy, and clean oversize prompts serve locally with a distinct `UNCERTAIN_LENGTH` audit marker.

### No More Silent Truncation
Local models that cannot hold your prompt are skipped with a visible `ctx_insufficient` reason; if nothing fits, you get the full prompt on cloud or a loud error — never an answer computed from a silently-clipped prompt.

### Know Which Plan You're Actually Running Under
Entitlements carry a `source` field: `portal` (real), `unconfigured` (free by design), or `fallback_free` (portal unreachable — free limits ASSUMED). Pass `strict_entitlements: true` to fail loud instead of running degraded.

---

## What's New in v20.0.8

### verify_behavior Works Again
The `verify_behavior` tool crashed on every call (`-32602 expected object, received string`) — the handler returned a bare string instead of an MCP `CallToolResult` object. Fixed, with contract + fail-closed regression tests so the safety gate can never silently break again. If you're on 20.0.6/20.0.7, update.

### From v20.0.7: Reserved-Content Safety, Skills Auth, Delegation Metrics
Requests the safety policy holds back are now escalated or refused rather than served by a smaller local model, skill delivery gained a JWT auth fallback (paid-tier skills now reach machines using only `PRISM_SYNALUX_API_KEY`), and every `prism_infer` call is recorded in a persistent `infer_metrics` ledger. Full details in [CHANGELOG.md](CHANGELOG.md).

---

## What's New in v20.0.5

### Local-First Delegation
The `local-inference-first` skill covers hard-trigger categories (code gen, regex, format conversion, summarization, documentation, factual lookup, classification, shell commands, config gen, and more). Pasted code blocks now trigger delegation regardless of question phrasing.

### Think-Only Responses (v20.0.4)
A model that spends its whole token budget inside `<think>` blocks and returns no answer is now detected, instead of being served as an empty response.

---

## What's New in v20.0.3

### Safety Screen Cold-Model Resilience
(As shipped in an earlier release; the current contract is the header of `src/utils/layer1.ts`.) Cold local models are now handled without refusing ordinary requests and without weakening the safety gate. Over-length prompts are screened under the same policy and carry a distinct UNCERTAIN_LENGTH marker.

### Single-Source Safety Text
The safety statement in the MCP server `instructions` field now imports from `boundaries.ts` — one source of truth instead of two hand-maintained copies. Boundaries version bumped to v3 with an explicit delivery decision documented in code.

### Safety Screen on Every Plan (v20.0.2)
The semantic safety screen now runs for **every** user, not just paid tiers, and requests it holds back are refused when cloud is unavailable.

### Ledger Dedup (v20.0.2)
`session_save_ledger` deduplicates identical entries within a 5-minute window.

### Evidence Script (v20.0.2)
`scripts/generate-evidence.sh` regenerates all 5 evidence files with built-in assertions. Run `bash scripts/generate-evidence.sh` to verify the full pipeline.

---

## What's New in v20.0.0

### License: AGPL-3.0 → Apache-2.0
Prism MCP is now Apache-2.0. The thin-client architecture means all proprietary value (skill resolution, tier gating, billing, cloud inference) lives server-side — the open client carries no moat to protect. Apache-2.0 removes the enterprise adoption friction that AGPL caused.

### Thin Client Architecture
Skill routing, budget management, and content resolution have moved server-side to the Synalux portal. The MCP client is now a thin API caller — simpler, smaller, and portable across any host (Claude Code, Gemini, Cursor, autonomous scripts). Offline fallback reads the last successful response from local SQLite.

### Clean-Room Voyage AI Adapter
The Voyage AI embedding adapter was independently reimplemented from the [Voyage API docs](https://docs.voyageai.com/reference/embeddings-api) to ensure 100% project-owned copyright. Default model updated to `voyage-3.5`. See [PROVENANCE.md](./PROVENANCE.md) for details.

### Server-Side Drift Detection
Session drift detection (GATE 5) no longer requires Claude Code hooks. The timer runs server-side per conversation and works for any host.

Once a loaded session is an hour old and no check of its project completed in the last hour (a plan refusal also waits an hour), successful tool responses that carry its `conversation_id` end with the reminder block. `session_save_ledger`, `session_save_handoff`, `session_load_context`, `prism_infer` and `session_route_prompt` also start their answer with a one-line form (for `prism_infer`, the `drift_reminder` field too), which says when the last check gave no verdict. In a process that has loaded a conversation, or for a `conversation_id` it does not know, an hour of calls without a single tracked one makes one of these tools (not `session_load_context`) say that drift is not tracked, at most hourly. Answers in JSON are not changed by either line, apart from that `prism_infer` field. Local-only memory cannot run the check and gets no reminder.

### CLA Requirement
External contributions now require signing the [Individual CLA](./CLA.md). The CLA check is merge-blocking on the `main` branch.

---

</details>
