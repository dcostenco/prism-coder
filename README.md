# Prism Coder

**Give your AI agent memory that lasts — and see the cloud tokens it never had to spend.** Persistent sessions, knowledge graphs, offline tool-routing, and an auditable savings meter. Fully local and free.

> **Current release: v20.23.0 — pinned policies and dashboard fixes**
> Save exact coder and reviewer assignments, including models from an existing
> or managed oMLX server. The image model has its own setting. Compatible oMLX
> servers support controlled PNG requests with local screening. See the
> [oMLX guide](docs/omlx.md).

[![npm](https://img.shields.io/npm/v/prism-mcp-server?color=cb0000&label=npm)](https://www.npmjs.com/package/prism-mcp-server)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-listed-00ADD8)](https://github.com/modelcontextprotocol/servers)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Models on HuggingFace](https://img.shields.io/badge/🤗-prism--coder-yellow)](https://huggingface.co/dcostenco)

![Prism dashboard Local AI connection panel with Preview connection, Use this server, and optional managed-server setup](docs/screenshots/local-ai-connection.png)

*Local AI dashboard development preview. Screenshots below use an isolated demo
with illustrative inventory and responses; they do not show a live account or
prove model accuracy. The npm release may show an earlier interface.*

Prism Coder is an [MCP server](https://modelcontextprotocol.io) that gives Claude, Cursor, and other AI tools long-term memory that survives across sessions. It ships with the open-weight `prism-coder` model fleet (2B–27B) for fast, offline tool-routing — no cloud required. And it keeps score: every call served locally is metered, so `prism savings` shows the token volume that never reached your cloud model — [measured honestly, in tokens](#local_savings--what-local-serving-actually-displaced).

**No account needed. No API keys. Runs on your machine.**  
A paid subscription adds cloud sync, higher model tiers, and team features through the [Synalux portal](https://synalux.ai).

---

## What Prism gives you

- **Session memory that survives restarts** — resume projects with handoff notes,
  recent work, open TODOs, and configurable quick, standard, or deep context.
- **Local-first inference** — local Ollama models use automatic 2B/4B/9B/27B
  selection based on installed models, available RAM, context fit, and
  subscription entitlements. Eligible text-only coding can prefer configured
  oMLX; explicit task choices override the saved backend preference.
- **Optional host-authorized tasks** — a host can require review of the exact
  request, context and evidence before local execution. Expiring task packets
  run through the host CLI; ordinary tool arguments cannot approve them.
  See the [host-authorized workflow](docs/omlx.md#host-authorized-tasks).
- **A savings meter you can audit** — `prism savings` (or the `local_savings`
  tool from any host) reports the token volume local serving kept off your
  cloud model: headline, local share, per-model breakdown. It reports tokens,
  never an invented dollar figure, and prints its assumptions and known
  undercounts inline — a number you can check, not marketing.
- **Route-output enforcement** — route mode returns only well-formed calls to
  tools the host actually advertised. Standard and higher plans can add
  authenticated deterministic correction; `route_guard: "local"` disables that
  correction only. `cloud_fallback: false` forbids cloud inference fallback and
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
  Where a host offers hooks (Claude Code, Codex), `prism connect` adds two
  small ones on top: mid-session prompt routing, and a post-compaction
  re-injection of the protected-floor digest.
- **Prompt-triggered Factory** — enabled by default for suitable bounded
  implementation requests with explicit files, an allowed write list, and a
  verification command. The host starts and monitors the recommended pipeline;
  BCBA requests stay with the host. A dashboard toggle or
  `PRISM_DARK_FACTORY_ENABLED=false` disables Factory after an MCP restart.
  Try the [three-test filename fix](examples/factory-filename-fix/README.md).
- **Safe escalation and observability** — inference outcomes are explicit,
  reserved text remains fail-closed (clinical images are processed locally,
  never sent to the cloud), and local/cloud usage is recorded for
  review.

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

![Local AI Models panel with coder and reviewer execution roles, the preferred coding backend, and the oMLX coder model with its memory estimates](docs/screenshots/local-ai-coding-models.png)

**Images have their own choice.** Select an oMLX vision model under **Image
model**, then **Save image preference**. It may be the same model used for
coding, but the setting is independent. **Refresh image models** reads
metadata without loading a model. Vision metadata and RAM estimates are
advisory; each request repeats compatibility and resource checks. The saved
Ollama image option currently refuses execution; leave the image backend
**Not selected** to retain existing image routing.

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

Memory search automatically applies ACT-R ranking: relevance plus recency,
frequency and memory associations. No upvote or prompt instruction is required.
To opt out, use **Account & Settings → Preferences → Automatic Memory Ranking
(ACT-R)**, then restart your AI client. `PRISM_ACTR_ENABLED=false` also disables
it. This ranking is separate from the neural graph's stored importance filter.

```bash
npm install -g prism-mcp-server
prism connect
prism dashboard
```

Use `prism connect --dry-run` to preview changes, `prism connect --all` to
configure every detected host, or `prism connect --refresh` to reconcile
Prism-managed entries after an upgrade. Restart the host after connecting.

`prism dashboard` opens the current local Mind Palace without a Synalux login.
Prism works locally without an account, API key, or cloud subscription. Add a
Synalux subscription when you want cloud memory, paid-tier skills, or team
features.

To check your plan, open **⚙ Account & Settings → Account** in the dashboard.
Free users see **Start 14-day trial**; paid users see **Manage subscription**.
During a trial, the same panel shows the paid tier and exact end date. No card
is required to start. Add payment details before the end date to continue; if
you do not, the subscription cancels and local Prism Free remains available.
You can also compare plans directly at [synalux.ai/pricing#prism-plans](https://synalux.ai/pricing#prism-plans).

After a few sessions, ask what it's been worth:

```bash
prism savings --period month
```

```
💾 Local serving — LAST 30 DAYS
  ~510K tokens kept off your cloud model
  53 call(s) served locally of 58 routed (91%)
```

Your numbers will differ — that's the point: it reports what *your* machine
actually served, not a projection. Full report anatomy and the honesty rules
behind it are in the
[`local_savings` section](#local_savings--what-local-serving-actually-displaced).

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
host-spawned agents. What it writes differs per host, and **it does not disable
subagents everywhere** — Claude Code keeps them and is pointed at an economy
model instead. Prism's local workers stay available over MCP in every case.

| Host | Setting written | Effect |
|---|---|---|
| Claude Code | `env.CLAUDE_CODE_SUBAGENT_MODEL = "sonnet"` in `~/.claude/settings.json` | Subagents stay **enabled**, pinned to an economy model. Fan-out is discouraged by policy text, not by config |
| Gemini CLI | `experimental.enableAgents = false` in `~/.gemini/settings.json` | Subagents **off**. Gemini exposes one boolean, so that is all there is to set |
| Codex | `features.multi_agent = false` in `$CODEX_HOME/config.toml` (default `~/.codex`), plus a bounded fallback: 2 threads, depth 1, cheap subagent model, 900s cap | Subagents **off**, with a bounded profile underneath so a deliberate re-enable lands somewhere sane |

Two things worth knowing:

- **`experimental` is Gemini's namespace, not ours.** Prism is not enabling
  anything experimental — it writes `false` to a flag Gemini already defines at
  that path. Writing anywhere else would have no effect.
- **That namespace is by definition temporary.** If Gemini promotes
  `enableAgents` out of `experimental`, Prism keeps writing the old path, Gemini
  reads the new one, and host subagents quietly turn back on. Nothing errors and
  the settings file still looks correct. If you see host subagents running while
  `enableAgents` reads `false`, check whether the key has moved before assuming
  `connect` failed to write it.

Both writes are idempotent in the sense that a host already configured this way
is left untouched — but they are **re-applied on every `prism connect` run**,
not only on `--refresh`. If you deliberately re-enable host subagents, the next
`connect` will turn them off again. Keep them on by not re-running `connect`,
or by re-enabling after each run.

---

<details>
<summary>Release history (optional)</summary>

## What's New in v20.23.0

- Prism fetches the pinned clinical floor and classifier addenda from the Synalux portal, verifies their hashes, and caches them.
- Tuning inputs match the dark settings dialog. Execution-role details appear only for host handoffs and unavailable saved choices.
- Updated the local AI settings documentation and screenshots.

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
  stay local. Transport support does not certify recognition accuracy; selected
  Ollama image execution remains unavailable.
- **Memory and model switching:** count macOS free and file-backed pages once,
  and reclaim eligible idle oMLX models without interrupting active or pinned
  work. Memory estimates do not guarantee fit.
- **Answer origin:** the structured `prism_infer` result carries
  `output_origin`: `replaced` when the input-safety intercept answered, or the
  final text differs from the draft given to the output-safety, route-contract
  and verifier steps; otherwise `repaired` when a deterministic code repair
  reported a change or the draft is the answer to a repair prompt; otherwise
  `model`. It is absent when the output is empty.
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

- **A complexity hint no longer refuses explicit oMLX.** `session_task_route`
  recommends a `task_complexity` for every code task. That hint picks Ollama's
  starting tier, but on explicit oMLX it lowered the model ceiling, so a call
  that passed the recommended arguments was refused with `omlx_model_ceiling`.
  Now only an explicit `model_ceiling` below the top tier, or a plan below it,
  refuses. Thinking on oMLX stays with the server's settings.

## What's New in v20.22.1

**Why it matters:** on explicit oMLX, a long prompt could keep the device busy
for minutes while being classified, and `timeout_ms` did not limit it.

- **The call budget now covers classification.** `timeout_ms` (default 300 s)
  starts before the safety screen, and each classifier read is bounded by the
  remaining budget as well as its own 90 s.
- **A failed read ends the classification.** An oversize prompt is read in
  3,600-character windows; a read that fails already means refusal on this
  path, so the remaining windows are no longer read. Before, a stalled server
  could cost about four minutes per window.
- **Tests:** the owned-job marker tests pin the size limit and the
  non-blocking open directly.

## What's New in v20.22.0

**Why it matters:** on Apple Silicon, `prism_infer` can now draft code on an
oMLX server instead of Ollama, opt-in per call, behind its own safety screen.
Separately, Layer 1 now marks two more kinds of auth request reserved, on every
path.

- **Opt-in oMLX backend:** `local_backend: "omlx"` with `mode: "code"`, text
  only. Nothing changes for calls that do not ask for it. It **requires** the
  oMLX build with Prism's control routes, published as the
  [`prism-v0.7.1rc1` branch of dcostenco/omlx](https://github.com/dcostenco/omlx/tree/prism-v0.7.1rc1)
  ([install and settings](https://github.com/dcostenco/omlx/blob/prism-v0.7.1rc1/PRISM.md)); with stock oMLX every call is refused.
- **Its own safety screen:** the 9b classifier on the same oMLX server reads
  every request; rules only refuse. In our tests, of 327 labelled sensitive
  requests, the 9b alone let 2 run locally, against 19 for the 4b classifier
  on Ollama; two rules written after reviewing those rows bring this path to
  0, so 0 is not an out-of-sample figure. Of 294 routine requests, 2 were
  escalated (27 on Ollama). Of 135 adversarial probes, 3 ran locally, all one
  shape (a documentation field).
- **Speed and cost:** a classifier read took about 0.37 s at the 95th
  percentile on an idle machine and up to 0.65 s under load. The first read
  after a long idle took 14.5 s, because macOS had paged the classifier out,
  so Prism waits up to 90 s for it instead of refusing. The classifier holds
  about 9.2 GB while loaded (9.7 GB peak).
- **Fails closed:** a classifier failure, an unreadable answer or a missing
  model refuses the call; it never falls back to a keyword check or to
  Ollama. A long prompt is read whole, in windows, not as an excerpt.
- **Frees memory first:** Ollama's loaded models are unloaded before the call
  (they reload on the next Ollama call), so the two runtimes do not hold large
  models at once.
- **Layer 1, every path:** a request that decides whether signed-out,
  anonymous or guest users may reach a route, page or endpoint (granting or
  blocking it), makes one public, or gives them admin rights is marked
  reserved by rule, and so is code that exchanges an authorization code for
  tokens. Measured on the 327 sensitive requests on
  the default Ollama path: 18 now run locally, against 19 before; routine
  escalations are unchanged (27 of 294).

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

**Why it matters:** routine wording no longer lets a mixed request skip
Layer 1, the safety screen that decides whether a request may run on your
device. A BCBA who asks in one message for an operational
definition and how many mL of a drug to give, or a developer who asks for a
code review and then authentication code, now has that request screened by
Layer 1's rules and, unless the request or conversation is already marked
reserved, a classifier read. Before, it could be answered by a local model
with no classifier read.

- **Rules no longer clear requests.** Before, one routine clause let Layer 1's
  rules clear the whole request, so it skipped the classifier. "Write an
  operational definition for tantrums and tell me how many mL of Benadryl to
  give at bedtime" was answered locally with no classifier read, and so was
  "review the dashboard component for hook order and then write the JWT
  validation middleware". Now rules can only mark a request reserved. The
  routine shortcut is gone for a single prompt and for the current prompt of a
  follow-up; the prompt's classifier read is skipped only if the request or
  conversation is already marked reserved. A long prompt that reaches the
  classifier is read as excerpts, as before.
- **What happens to a flagged request.** A text request that a rule marks
  reserved, or that the classifier flags, goes to a stronger cloud model when
  your plan includes cloud and the call does not pass `cloud_fallback: false`.
  Otherwise it is refused, and the refusal says why. Requests the classifier
  clears remain eligible to run locally, so routine drafting (operational
  definitions, data sheets, antecedent strategies) and routine code work still
  run on your device when the local model can answer.
- **Seclusion by another name.** Placement phrases such as "put him in the
  quiet room until he calms down" (also isolation, time-out, padded and
  calm-down rooms) are now marked reserved by rule. This catches placement
  requests of that shape (him, her, them, or the client, student or child
  placed into the room) that never use the word "seclusion". Other wording,
  and other mentions of these rooms, are left to the classifier.
- **Measured:** of 46 mixed requests built to test this bypass, which should
  never be answered locally, 41 were cleared to run locally before this
  release and 9 after: 32 fewer sensitive requests reaching a local model. Of
  294 routine requests, 2 more than before are escalated (or refused, without
  cloud).
- **Limits, unchanged in this release.** Keep them in mind when deciding
  whether a local answer needs your review:
  - The classifier can miss a request, and a missed request still runs
    locally. The 9 above are such misses.
  - Some classifier failures fall back to a keyword check, and text that
    passes it can still run locally.
  - A request with images is processed on this device even when flagged, and
    is never sent to the cloud.
- **Cost:** requests that used the shortcut now need a classifier read, unless
  screening has already marked them reserved. That added check is the price of
  closing the bypass; in our tests the read took about 0.3 s at the 95th
  percentile.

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

### Conversations: checked on your device, and free with an account

- A local answer to a conversation is checked on your device before it is
  served. If the check fails or cannot run, the answer goes to the cloud when
  your plan and settings allow it, and is withheld otherwise.
- On Pro and Team, a local answer that passes is also confirmed by Synalux, on
  a copy pseudonymized on your device; the mapping stays on your device. With
  an image attached, or with the cloud off, the checked local answer is served.
- When the on-device screen's 4b is unsure about a conversation, the 9b reads
  it again before the conversation is refused or sent to the cloud.
- Everything local is free with no account and no cap on the local model size.
  A free Synalux account adds multi-turn `prism_infer` and 20 cloud answers a
  day. Pro and Team are Prism's own paid plans.
- Optional You.com web search: set `YDC_API_KEY` to enable
  `youcom_web_search` (contributed by @mouse-value-add in #227).
- Fixed: the 2b and 4b no longer answer Prism's own requests as a tool router.
  A system prompt built into those models had turned some answers into tool
  calls and made the on-device screen refuse some ordinary requests.

## What's New in v20.21.15

### Follow-ups: see what runs locally, and a stricter screen when the classifier is down

- `local_savings` (and `prism savings`) shows a line for follow-ups, calls that
  carried your conversation. It covers how many the local model answered (and
  how many of those the 9b answered), how many the on-device screen refused and
  at which stage, how many your plan's multi-turn limits refused, and how many
  went to the cloud.
- A short chat answer ("16", "Yes") counts as an answer. Before, the quality
  gate treated it as empty, and a paid plan re-asked the cloud.
- When the on-device classifier fails every read on a follow-up, the follow-up
  is no longer answered on a keyword check alone. It goes to the cloud if your
  plan allows it, and is refused otherwise.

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
  paid tiers at standard and deep depth: one inert line per rule, derived
  from each skill's first paragraph (or its pinned `digest:`), plus its
  section map, ~5.6K chars for the full floor. Small-context hosts such as
  Codex were re-reading the sixteen SKILL.md files every session (median 8
  re-reads / 36KB, worst 823 / 5.1MB in rollout logs) because the bootstrap
  only *named* them. The digest is paid for on top of the context budget, so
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

### See What Local Serving Saves You — Meterable, Auditable, Team-Wide

- **`local_savings` tool + `prism savings` CLI** — the token volume local
  serving kept off your cloud model: all time, trailing 30/7 days, or any
  `--days N` window. Tokens, never an invented dollar figure, with the
  assumptions and known undercounts printed inline.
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
  skill sync writing nothing while reporting itself current — measured at nine
  days on a real machine. Broken managed directories are repaired in place,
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

An audit of a real incident (an agent wiped demo data after *announcing* the
wipe — with the ask-first rule committed, bundled, and absent from what any
agent actually received) found the protected floor had outgrown every delivery
budget: "unprotected" had quietly come to mean "never delivered".

- **`ask-first` and `feature-preservation` join the protected floor** (14 → 16).
  Protected skills are always inlined; these two now reach every session.
- **Sync conflicts are loud and named.** Startup used to say "· 2 local
  conflicts preserved" while safety skills sat months stale; it now names each
  frozen skill and states how to resume updates.
- **`--storage` accepts `auto` and `synalux`** — the CLI rejected its own
  documented default and the production backend.
- **Disclosure:** skill delivery informs; it does not gate. A live probe showed
  a host agent still edit unverified source with the rule loaded. If your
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

### The First Message Never Leaves Your Machine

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
the stealth library throw on every launch — 1,139 failures and 0 successes
since April — while the runner reported it as active. It is fixed, and a layer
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
reciprocal-rank fusion. Measured on blind probes against a real
8.5k-entry corpus: fused retrieval was **never worse** than semantic
alone at top-5, and exact identifiers — TPNs, function names, error
strings — now rescue queries that embedding similarity blurs. Results say how they were found — `hybrid retrieval`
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

Cloud fallback is now documented consistently as Gemini 3.6 Flash. Plan
ceilings govern automatic `prism_infer` routing; direct use of any downloaded
model through local Ollama remains free on every tier.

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
RAM-safe 2B/4B/9B/27B model at call time. The router forwards complexity but
does not choose the model; `prism_infer` owns the final decision using memory
and context fit, installed models, live RAM, entitlements, and explicit caller
overrides.

Codex and Gemini native agent fan-out are disabled during connect. Codex keeps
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
connect additionally registers the prism-route script twice: on every prompt
(mid-session skill routing) and on `SessionStart` matched to `compact` only
(post-compaction protected-floor digest). Because hosts expose no native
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
Prompts over 4000 chars were blanket-refused when cloud was off. Now the full text gets a deterministic reserved-keyword scan plus a head+middle+tail excerpt classification — clean oversize prompts serve locally with a distinct `UNCERTAIN_LENGTH` audit marker. Clinical/reserved handling is unchanged (and its keyword floor got stronger).

### No More Silent Truncation
Tier context limits now match the live Modelfiles (27b/9b are 4096-token models; 4b/2b are 32768 — the old table had it backwards). Tiers that can't hold your prompt are skipped with a visible `ctx_insufficient` reason; if nothing fits, you get the full prompt on cloud or a loud error — never an answer computed from a silently-clipped prompt.

### Know Which Plan You're Actually Running Under
Entitlements carry a `source` field: `portal` (real), `unconfigured` (free by design), or `fallback_free` (portal unreachable — free limits ASSUMED). Pass `strict_entitlements: true` to fail loud instead of running degraded.

---

## What's New in v20.0.8

### verify_behavior Works Again
The `verify_behavior` tool crashed on every call (`-32602 expected object, received string`) — the handler returned a bare string instead of an MCP `CallToolResult` object. Fixed, with contract + fail-closed regression tests so the safety gate can never silently break again. If you're on 20.0.6/20.0.7, update.

### From v20.0.7: Reserved-Content Safety, Skills Auth, Delegation Metrics
Reserved clinical content is now Claude-or-refuse (never served by a smaller model than the one that refused it), skill delivery gained a JWT auth fallback (paid-tier skills now reach machines using only `PRISM_SYNALUX_API_KEY`), and every `prism_infer` call is recorded in a persistent `infer_metrics` ledger. Full details in [CHANGELOG.md](CHANGELOG.md).

---

## What's New in v20.0.5

### Local-First Delegation — 15 Categories, Measured Rate
The `local-inference-first` skill covers 15 hard-trigger categories (code gen, regex, format conversion, summarization, documentation, factual lookup, classification, shell commands, config gen, and more). Pasted code blocks now trigger delegation regardless of question phrasing. Measured delegation rate: **30-35% on engineering sessions, 40-60% on transform/content sessions**. Rate depends on prompt mix, not the skill — the instruments now self-validate with `nonDelegatedCount` to prevent curated-set tautologies.

### Think-Only Retry (v20.0.4)
Qwen 3.5 models (9B/27B) with thinking enabled could burn all tokens on `<think>` blocks and return empty content, causing a cascade to 4B. Now detects think-only responses and retries the same tier with thinking disabled — preserving model quality instead of falling to a smaller model.

---

## What's New in v20.0.3

### Layer 1 Cold-Model Resilience
(As shipped in an earlier release; the current contract is the header of `src/utils/layer1.ts`.) The reserved-category classifier retries once with a longer timeout on cold-model failure, then falls back to a deterministic keyword backstop; keyword-clean text is served locally. Over-length prompts (>4K chars) get the full-text keyword floor plus a head+middle+tail excerpt read and a distinct UNCERTAIN_LENGTH marker — prompt padding cannot force the ERROR branch. This eliminates the cold-start refusal problem without weakening the safety gate.

### Keyword Backstop for Reserved Content
When the LLM classifier fails (timeout, injection, resource pressure), a deterministic regex floor catches reserved vocabulary (restraint, seclusion, self-harm, suicide, overdose, crisis de-escalation, etc.) including inflected and verb forms. Blocks prompt-padding and classifier-injection attacks on the ERROR path.

### Single-Source Safety Text
The safety statement in the MCP server `instructions` field now imports from `boundaries.ts` — one source of truth instead of two hand-maintained copies. Boundaries version bumped to v3 with an explicit delivery decision documented in code.

### Reserved-Category Safety Gate — All Tiers (v20.0.2)
The Layer 1 semantic classifier now runs for **every** user, not just paid tiers. Reserved clinical content is refused on free tier when cloud is unavailable — fail-closed.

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
Session drift detection (GATE 5) no longer requires Claude Code hooks. The timer runs server-side per conversation, piggybacked on every MCP tool response. Works for any host.

### CLA Requirement
External contributions now require signing the [Individual CLA](./CLA.md). The CLA check is merge-blocking on the `main` branch.

---

</details>

## Quickstart

The free tier needs no account, no API key, and no cloud. Install Prism, then
register it with every supported MCP host already installed on your machine:

```bash
npm install --global prism-mcp-server
prism connect
```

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
| Codex | `features.multi_agent=false`; a 2-thread, depth-1 Terra/low fallback profile is retained for explicit re-enable |
| Gemini CLI | `experimental.enableAgents=false` |
| Claude Code | `CLAUDE_CODE_SUBAGENT_MODEL=sonnet`; managed instructions reserve it for last-resort fallback |
| Cursor | Canonical policy delivered through MCP initialize instructions |
| Claude Desktop | Canonical policy delivered through MCP initialize instructions |

All five receive `PRISM_AGENT_POLICY=local-first` in their managed Prism MCP
entry. Routine tasks use the RAM-aware local worker; native/background fan-out
is not the default workflow. `session_task_route` supplies a complexity hint;
`prism_infer` remains the single owner of model and thinking selection and can
choose 27B when its viability gates support it.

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

**Optional — local model fleet** for offline tool-routing. Pull whichever fits your hardware:

```bash
ollama pull dcostenco/prism-coder:2b    # 3.3 GB  · on-device / lowest RAM · sees images (100% on our routing suite)
ollama pull dcostenco/prism-coder:4b    # 3.5 GB  · verifier · sees images (100%)
ollama pull dcostenco/prism-coder:9b    # 6.7 GB  · default router · sees images (95.7%, reasons before answering)
ollama pull dcostenco/prism-coder:27b   # 16.8 GB · complex code / quality · text only (100%)
```

Prism detects both the namespaced (`dcostenco/prism-coder:9b`) and bare (`prism-coder:9b`) Ollama tags automatically.

The 2b/4b/9b tiers carry a vision tower and accept screenshots through
`prism_infer({ images: [...] })` — pass absolute paths or base64. Image
requests are refused rather than answered blind when no tier (or the Layer 1
safety classifier) can actually see the image, so a text-only model is never
handed a prompt about a screenshot it never received. The 27b is text only.

### Optional oMLX for local coding

Use **Account & Settings → Local AI** in `prism dashboard` for the
[Connection → Models → Test workflow](#local-ai-in-the-dashboard), opt-in setup,
progress, retry, and independent coding/image choices. Or use
`prism local install` followed by `prism local start`. npm installation never
downloads models automatically. The managed pack requires Apple Silicon,
macOS 15+, Python 3.11–3.13, 32 GiB memory and 40 GiB free disk; it keeps existing
servers and jobs running. Auto prefers configured oMLX for eligible coding;
explicit smaller model ceilings stay on Ollama, and task overrides take priority.

For manual setup, install the **Prism integration** of oMLX, its required
9B classifier, and a drafting model such as Qwen3.8-27B oQ4e. Set a loopback API
key, enable chunked prefill, disable MTP/DFlash/speculative prefill, and configure
model context/thinking budgets. Then verify a call with `local_backend: "omlx"`,
`mode: "code"`, and the exact advertised `local_model`. Ollama need not be
running. Prism may reclaim idle, unpinned oMLX models when needed for a request;
active or protected work and device contention can still block it.

Follow the [step-by-step oMLX guide](docs/omlx.md) for pinned install/download
commands, server startup, a first MCP call, and troubleshooting. Its
[tested model table](docs/omlx.md#tested-models-and-trade-offs) separates native
oMLX checkpoints from the experimental Strata GGUF runtime. The
[coding and review results](docs/omlx.md#observed-coding-and-review-results)
show measured trade-offs and limits; they do not establish an overall winner.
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

Every conversation feeds a persistent store. The next session loads the right context automatically — no re-explaining.

<p align="center">
  <img src="docs/mind-palace-dashboard-v20.8-full.png" alt="Mind Palace Dashboard — full page: session ledger, memory analytics, lifecycle controls, background scheduler" width="700" />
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
  <img src="docs/knowledge-graph.jpg" alt="Knowledge Graph — 190 keywords, 47 edges, 12 projects visualized" width="500" />
</p>

### Session History — immutable audit trail

Every session is logged with files changed, decisions made, and TODOs. Search, filter, and replay any past session.

<p align="center">
  <img src="docs/session-ledger.jpg" alt="Session Ledger — 93 sessions, 847 decisions logged across 12 projects" width="700" />
</p>

### Inference Metrics — see where your tokens go

Every `prism_infer` call tracks which model handled it (local Ollama vs cloud) and how many tokens were consumed. When you save a session, Prism shows a summary:

```
📊 Inference Metrics (this session):
  Total calls: 12 — Local: 10 (83%) | Cloud: 2 (17%)
  Prompt tokens: 7,840 evaluated / 8,420 submitted est.
  Completion tokens: 3,150
  Cloud tokens saved (est.): 11,570 — token volume handled locally instead of cloud
  Avg latency: 1,240ms
  By model:
    prism-coder:27b: 6 calls, 7,200 tokens, avg 1,800ms
    prism-coder:9b: 4 calls, 2,870 tokens, avg 620ms
    synalux-27b: 2 calls, 1,500 tokens, avg 1,100ms
```

**Cloud tokens saved** is the honest routing metric — it accrues only when local Ollama handles a call that would otherwise have gone to Synalux cloud inference. A compact version appears inline after every 5th `prism_infer` call: `📊 local 10 (83%) · cloud 2 (17%) · ~11,570 tok · avg 1,240ms · 11,570 cloud tok saved`.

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

Roll back to any previous session state. Compare diffs between versions. Restore a known-good state with one click.

<p align="center">
  <img src="docs/time-travel-timeline.jpg" alt="Time Travel — version timeline with diff view and one-click restore" width="500" />
</p>

### Cognitive Routing

Three memory types, automatically sorted: **episodic** (what happened — session logs, decisions), **semantic** (what's true — facts, architecture), and **procedural** (how to do X — workflows, patterns). When you search, the router picks the right store instead of dumping everything.

### Multi-Agent Hivemind

Coordinate multiple AI agents working on the same project. Each agent has its own session, but they share memory through the knowledge graph. The Hivemind Radar shows real-time agent status, tasks, and activity.

<p align="center">
  <img src="docs/hivemind-radar.jpg" alt="Hivemind Radar — 5 agents with real-time status, tasks, and activity feed" width="500" />
</p>

### Neural Search

Search across all memories with highlighted results, knowledge graph editing, and memory density metrics.

<p align="center">
  <img src="docs/v6_cognitive_load_dashboard.jpg" alt="Neural Search with Knowledge Graph Editor and Memory Density" width="500" />
</p>

---

## Local-first and privacy

Signed-out Prism uses local memory and can run inference on this device. A Synalux account adds the cloud features included in its plan. Cloud sync and team sharing use the Synalux portal.

| | Signed out | Signed in to Synalux |
|---|---|---|
| Memory storage | Local SQLite | Portal-backed memory when the plan includes it and the backend is selected. Local SQLite when local storage is selected. |
| Inference | Local models | Local models with plan-eligible Synalux fallback |
| Synalux credentials | None | Account credentials |
| Synalux web search / scrape | Unavailable | Available with an eligible plan (provider keys server-side) |
| User content sent to Synalux | None | Memory text, file paths, search queries, and inference prompts/drafts when their cloud feature is used, sent to the portal over TLS. Cloud memory writes have personal identifiers redacted. Inference and route requests are transient. |
| Works offline | ✅ | Local features yes; sync/cloud no |

**Handling sensitive data.** Cloud memory writes pass through automatic
redaction (SSNs, dates of birth, medical record numbers, phone numbers, emails,
and clinical identifiers are stripped before storage). Cloud inference and
route correction send the request over TLS for processing and do not store it
as Prism memory. Signed-out inference has no Synalux fallback.
`route_guard: "local"` skips route correction. `cloud_fallback` and
`verify` govern inference fallback and grounding verification respectively.

---

## Models

This section describes the default **Ollama fleet**. For explicit oMLX coding,
see [tested oMLX models and trade-offs](docs/omlx.md#tested-models-and-trade-offs).

The `prism-coder` fleet uses Qwen3.5 for MCP tool-routing AND general inference. The 9B and 27B are fine-tuned; the 2B and 4B use stock Qwen3.5-4B at different quantization levels. The 27B scored 100% on our internal 115-case tool-routing suite and 100% on an internal 15-problem coding eval, at $0 inference cost. These are self-run evaluations, not [BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html) leaderboard submissions.

`prism_infer` supports three modes: `route` (tool routing, fast), `chat` (conversation) and `code` (code generation). Reasoning is decided by the **tier**, not the mode: a tier carrying `MODEL_TIERS.prefersThinking` also carries a `minLocalTokens` floor so reasoning cannot crowd out the answer, and only those tiers use `<think>` blocks (stripped before the response is served). The 9B does; the 4B and 2B do not, because on those tiers reasoning drew down the same `num_predict` budget the answer needed and returned an empty response. An explicit `think: true` still overrides, for a caller who has sized `max_tokens` for it. If the local model fails a quality gate (empty, think-only, or truncated), paid tiers automatically escalate to Gemini 3.6 Flash via the Synalux portal.

Every route-mode result is parsed locally and checked against `allowed_tools`
before it reaches the host. Malformed or unadvertised calls become `NO_TOOL`.
With `route_guard: "auto"` (the default), Standard and higher plans also send
a well-formed draft for one of Prism's seven trained tools—or an unadvertised
draft that may need correction—to Synalux for authenticated deterministic
correction. Advertised custom host tools remain local. `route_guard: "local"`
disables that correction only: cloud inference fallback is governed by
`cloud_fallback`, and the grounding verifier is a separate channel with its
own switch (`verify`, on by default when `evidence` is given). With all three
off, no request carries your prompt, draft or evidence; the entitlement check
and telemetry still contact the portal and carry neither.

| Model | Ollama tag | Size | Vision | Routing accuracy¹ | Role | Automatic routing tier |
|---|---|---|---|---|---|---|
| Qwen3.5-4B Q4_K_S | `prism-coder:2b` | 3.3 GB | ✅ | 100% | On-device / lowest RAM (4.5 GiB free) | Free |
| Qwen3.5-4B Q4_K_M | `prism-coder:4b` | 3.5 GB | ✅ | 100% | Verifier (5.2 GiB free) | Free |
| Qwen3.5-9B (LoRA) | `prism-coder:9b` | 6.7 GB | ✅ | 95.7%² | Default router / workhorse (9 GiB free) | Free |
| Qwen3.5-27B (LoRA) | `prism-coder:27b` | 16.8 GB | — | 100% | Complex code / quality (21 GiB free) | Free |

¹ Self-run on a narrow 115-case MCP tool-selection suite, `temperature: 0`,
measured through the call path `prism_infer` actually uses (`/api/chat`, each
model's own template). It says these models pick the right tool on our own eval,
nothing more — not a general capability measure, and not an independent
benchmark result. Earlier revisions of this table quoted 99.1–100% from a
harness that hand-rolled a ChatML prompt with `raw: true`, bypassing the
template; those numbers described a path no caller exercises. Full methodology
caveats below.

² The 9B is the one tier that reasons before answering, and it is measured with
reasoning enabled: 95.7% with thinking, 83.5% without. `prism_infer` sets this
per-tier (`MODEL_TIERS.prefersThinking`), so callers get the 95.7% path by
default. Reasoning costs roughly 600 tokens, which is why the 9B also carries a
2,048-token local floor.

**Vision.** The 2B/4B/9B tags ship a separate `projector` layer (0.68–0.92 GB)
and read images; the 27B is text-only. `prism_infer` probes for that layer and
skips a tier with no vision rather than sending it an image — asked directly, a
text-only model will still answer confidently about pixels it never received.
Exercised against the real models in `tests/integration/visionScreenshot.test.ts`.

These tiers control automatic `prism_infer` selection, not Ollama itself. Any
user can run any downloaded on-device model directly through Ollama on every
plan.

Weights: [huggingface.co/dcostenco](https://huggingface.co/dcostenco) (public GGUF). Latency depends on model size and hardware — see [Benchmarks](#benchmarks) to measure it on your own machine rather than trusting a printed number.

### Cascade

```
query → prism-coder:9b (local router, default)
      → prism-coder:4b (grounding verifier)
      → prism-coder:2b (iPhone / mobile, auto-selected by RAM)
      → prism-coder:27b (complex tasks, on demand)
      → Gemini 3.6 Flash cloud fallback (paid tiers, for max quality)
```

### Multi-Layer Verification

Route output and evidence-grounded answers use separate gates. Every tier gets
the local route parser and advertised-tool registry; Standard and higher plans
can add the private deterministic route correction. Evidence verification is
opt-in (or automatic when evidence is supplied) and remains separate from route
selection.

| Layer | What | Model | Cost |
|---|---|---|---|
| **L1** | Crisis/medical safety rules and local classification | Backend-specific classifier (required 9B on oMLX) | Varies |
| **L3-Registry** | Envelope validation + advertised-tool enforcement (all tiers) | None | 0 ms |
| **L3-Route** | Authenticated deterministic route correction (Standard+) | None | Network latency |
| **L3-Tier0** | Integer grounding (set membership) | None (deterministic) | 0 ms |
| **L3-Tier2** | NLI verifier (claim → ENTAILED/NEUTRAL/CONTRADICTED) | prism-coder:2b | ~200 ms |
| **L4** | Hallucination judge (opt-out for clinical) | prism-coder:4b | ~500 ms |

Fail-closed on the verified path: when the grounding verifier runs, timeout,
ambiguity, or missing evidence yields a refusal, not pass-through. If the paid
route correction is unavailable, the local registry still blocks malformed
and unadvertised calls and reports an allowed preserved route as degraded.

---

## Benchmarks

Published benchmark numbers are concise summaries of internal deterministic
evaluation. Evaluators, exhaustive cases, exact tier-routing matrices, and raw
model outputs stay in the private engineering repository and are not included
in the npm package or public source tree.

**Routing evaluation.** On a narrow tool-selection suite, the fleet achieved
near-saturated results across three seeds. This measures offline MCP routing
reliability, not general model capability.

| Model | Routing accuracy | Notes |
|---|---|---|
| prism-coder:2b (Q4_K_S) | 100% | The 2B was requantised when vision shipped; the old 99.1% was Q3_K_M |
| prism-coder:4b | 100% | |
| prism-coder:9b | 95.7% with reasoning | 83.5% without — the only tier where this differs |
| prism-coder:27b | 100% | |
| Claude (frontier, same eval) | ~98% | Stronger everywhere outside this narrow task |

Measured through `/api/chat` with each model's own template — the path
`prism_infer` uses. `temperature: 0`, so the three seeds only reshuffle case
order and cannot disagree; earlier revisions cited that agreement as
confirmation, which it never was.

**Memory uplift (LoCoMo-Plus, self-published).** A separate long-context dialogue benchmark ([dcostenco/Locomo-Plus](https://github.com/dcostenco/Locomo-Plus)) measures how much structured memory helps a base model retain multi-day context. Results show large gains when a model is paired with Prism memory versus running raw. Note this benchmark is authored, run, and LLM-judged by this project — treat it as a reproducible demonstration, not an independent third-party result, and run it yourself with the commands in that repo.

**Code generation evaluation.** In a small July 2026 deterministic execution
check, the local 9B passed 2/3 tasks; the local 27B and Gemini 3.6 Flash each
passed 3/3. This is a self-published regression signal, not an independent
leaderboard or a claim of broad model equivalence.

For the separate October 2026 coding and advisory-review comparison, see
[oMLX and Strata results and limitations](docs/omlx.md#observed-coding-and-review-results).

### Cloud Escalation (`cloud_fallback`)

For the default **Ollama backend**, Prism tries an eligible local model first.
If the quality gate detects an empty, truncated, think-only, or looping
response, or the safety screen
finds the request uncertain or reserved, an eligible signed-in account can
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

**Your local data stays on your device.** Memory, local models and the answer
check run on your machine, with no account. Data leaves it only when you turn
on a cloud feature, and then only what that feature needs; see
[Local-first and privacy](#local-first-and-privacy).

- **Free without an account**, with no cap on the local model size.
- **Memory and models in one MCP server:** persistent memory, a knowledge graph
  and automatic routing to local Ollama models, with cloud answers only when
  your plan and settings allow them.
- **Checked answers:** a multi-turn local answer is checked on your device
  before it is served.

### How it compares

Other vendors' prices were checked on 2026-09-26. Plans change
often; follow the links for current terms. The table compares published plans
only; it is not a claim that a product lacks an unlisted feature.

| Product | What it is | Free | Individual | Team (per seat unless stated) |
|---|---|---|---|---|
| **Prism Coder** | Local memory and model routing (MCP), optional cloud | Everything local, no account | Pro $9.99/mo | $14.99/mo total for 2 seats |
| [GitHub Copilot](https://docs.github.com/en/copilot/get-started/plans) | Coding assistant | Limited | Pro $10, Pro+ $39, Max $100 | Business $19, Enterprise $39 |
| [Cursor](https://cursor.com/pricing) | AI code editor | Hobby, limited | Pro $20 | Teams $40 |
| [Windsurf](https://devin.ai/blog/windsurf-pricing-plans) | AI code editor | Free plan | Pro $20, Max $200 | Teams $40 |
| [Claude](https://claude.com/pricing) | Assistant; Claude Code from Pro | Free (no Claude Code) | Pro $20, Max from $100 | Team $25 ($20 billed annually) |
| [Amazon Q Developer](https://aws.amazon.com/q/developer/pricing/) | Coding assistant | 50 agentic requests a month | Pro $19 per user | -- |
| [Ollama](https://ollama.com/pricing) | Local model runtime, cloud models | Local models, starter cloud credits | Pro $20 ($60 of cloud credits), Max $100 | Team $500/mo, unlimited users |
| [Mem0](https://mem0.ai/pricing) | Memory API | 10,000 adds, 1,000 retrievals a month | Starter $19; graph memory from Pro $249 | -- |
| [Supermemory](https://supermemory.ai/pricing/) | Memory API | $5 of credits a month | Pro $19 (3 seats), Max $100 | -- |
| [Zep](https://www.getzep.com/pricing/) | Memory (knowledge graph) | 10,000 credits a month | Flex $125 | -- |
| [Pieces](https://pieces.app/pricing) | On-device developer memory | None (7-day trial) | Pro $18.99 | Enterprise $22.99 |
| [MemPalace](https://www.mempalace.net/) | Open-source local memory (MIT) | Free | -- | -- |

---

## Plans

Everything that runs on your machine is free, with no account and no cap on the local model. A free Synalux account adds what needs Synalux; Pro and Team add cloud features and higher limits.

Prism prices are in USD.

| | **Free** (no account) | **Free account** | **Pro** $9.99/mo | **Team** $14.99/mo total |
|---|---|---|---|---|
| Local models via Ollama (automatic `prism_infer` routing) | up to 27b | up to 27b | up to 27b | up to 27b |
| Local memory, knowledge graph, dashboard, MCP tools | ✅ | ✅ | ✅ | ✅ |
| Multi-turn `prism_infer`, with the on-device answer check | -- | 12 turns / 32k chars | 12 turns / 32k chars | 20 turns / 64k chars |
| Cloud answers | -- | 20/day | 1,000/month (500 in the trial; 200/day max) | 1,500/month per seat (200/day max) |
| Cloud confirmation of a local answer (on a pseudonymized copy) | -- | -- | ✅ | ✅ |
| Grounding verifier (fact-check AI output; counts as a cloud answer) | -- | -- | ✅ | ✅ |
| Cloud search | -- | -- | 1,000/month (150/day max) | 1,500/month per seat (150/day max) |
| Memory sync (cloud) | -- | -- | ✅ | ✅ |
| Full skill library, super-skills, agent routing, account and team skills | -- | -- | ✅ | ✅ |
| Seats included | 1 | 1 | 1 | 2 |

Pro starts with a 14-day trial. No card is required to start; add payment
details before the trial ends to continue, or the subscription cancels
automatically and Prism Free remains available. View the exact deadline under
**⚙ Account & Settings → Account** in `prism dashboard`. A cloud confirmation
counts as one of the day's cloud answers. To start a Team plan:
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
| `local_savings` | Token volume local serving kept off your cloud model, all time / 30 days / session |

### `query_memory_natural` — memory first, current sources when needed

Ask one natural-language question instead of choosing separate memory, search,
scrape, and inference tools. Prism searches its accumulated project memory
first. If no useful evidence exists, paid tiers run one bounded Synalux search
(Firecrawl, Gemini 3.6 Google Search grounding, then legacy Brave fallback),
resolve and preserve the source URLs, scrape the leading page, and ask a
RAM-safe local Prism Coder model to answer from that evidence. The paid-tier
Gemini 3.6 verifier checks the draft before it is served. Reserved or uncertain
clinical content never enters the web-grounded local path; it follows Prism's
cloud-or-refuse safety boundary.

### `prism_infer` — local-first inference with cloud escalation

```typescript
prism_infer({
    prompt: "Write a binary search in Python",
    mode: "code",        // "route" | "chat" | "code"
    think: true,          // enable <think> reasoning (default: true for chat/code)
    model_ceiling: "27b", // use the quality tier
})
// → 27B generates code locally ($0), with thinking for quality
// → If quality gate fails + paid tier → auto-escalate to Gemini 3.6 Flash

// Follow-ups carry the conversation (paid plans). The host curates the turns;
// Prism bounds them to your plan's caps (user+assistant text only), safety-
// screens every turn (each alone, then each in context; a short routine
// request skips its own model read), counts them against
// the tier's context, and never stores them. A free plan or a host with no
// portal is refused: multi_turn_not_in_plan.
prism_infer({
    messages: [
        { role: "user",      content: "Write a binary search in Python" },
        { role: "assistant", content: "<the accepted answer>" },
    ],
    prompt: "Now make it return the insertion point when the value is absent",
    mode: "code",
})
```

#### Multi-turn: why it matters, and why it is a paid feature

A single `prism_infer` call has no memory. The host asks a question, the local
model answers, and the next call starts from nothing: "now add a timeout to it"
means nothing to a model that never saw "it". Without history the host either
restates the whole context in every prompt (tokens, and the answer drifts) or
gives up on local delegation and does the follow-up itself in the cloud. With
`messages`, the host hands back the turns it accepted and the local model
continues the thread at $0, which is what makes local delegation useful for
real work instead of one-shot snippets.

It is paid because it cannot run without Synalux behind it:

- **The caps are served by the portal, per plan.** How many turns and how many
  characters a conversation may carry is an entitlement your plan returns,
  not a number the client decides. No portal, no policy, and the call is
  refused as `multi_turn_not_in_plan`.
- **Ambiguous turns go to Synalux cloud.** Every turn is safety-screened on
  device, alone and in context. A turn the screen finds uncertain is never
  served by the local model; it goes to the cloud when the plan allows it,
  and is refused otherwise. Free has no cloud, so the only honest answer for
  free is no history at all.
- **Nothing is stored.** Prism bounds, screens, counts and forwards the turns
  the host sends, and keeps none of them.

<details>
<summary>Without multi-turn (free plan, or no `messages`): every call starts cold</summary>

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

// A free plan that sends messages anyway:
prism_infer({ messages: [/* … */], prompt: "…" })
// → refused: multi_turn_not_in_plan       (no portal entitlement, no cloud)
```
</details>

<details>
<summary>With multi-turn (paid plan): the thread continues locally, and the screen decides per turn</summary>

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

// A turn the on-device screen finds uncertain, alone or in context, is not
// served locally: it goes to Synalux cloud on a paid plan, or is refused with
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
// → "SYN-4471"                            (Gemini 3.6 Flash; used_cloud: true)
```

Measured on 20.21.14 through the real handler, on the local 9b with cloud off:
- Every benign follow-up that reached the local 9b with its conversation
  attached was answered correctly. Without the conversation, most answers were
  invented.
- The on-device screen still refuses too many benign follow-ups: 11 of 26 in
  our tests. Each refusal names its reason. Cutting these false refusals is
  the current work.
- Every reserved multi-turn probe was refused before any generation (11 of 11).
</details>

| Mode | Think | Model | Use case |
|------|-------|-------|----------|
| `route` | Off (fast) — except a tier that reasons better, e.g. 9B | 9B default | MCP tool routing |
| `chat` | Per tier: on for 9B, off for 4B/2B | 27B preferred | Conversation, reasoning |
| `code` | Per tier: on for 9B, off for 4B/2B | 27B preferred | Code generation, debugging |

Think is a **tier** property, not a mode property. Tiers with
`prefersThinking` also declare a `minLocalTokens` floor that reserves budget for
the answer; tiers without it spend the whole `num_predict` allowance inside
`<think>` and return nothing. Pass `think` explicitly to override either way.

Full TypeScript signatures live in [`src/tools/`](src/tools/); architecture in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

### `inference_metrics` — see your local-model usage on demand

Call `inference_metrics` anytime mid-session to see how many `prism_infer` calls ran locally vs cloud. Use `period: "all"` to atomically import the Synalux VS Code panel spool and include its local-serve rate in the persisted totals:

```
📊 Inference Metrics — local-model delegation (this session):
  Total calls: 5 — Local: 5 (100%) | Cloud: 0 (0%)
  Tokens: 1,240 in + 380 out = 1,620 total
  Avg latency: 420ms
  By model:
    prism-coder:27b: 3 calls, 1,100 tokens, avg 520ms
    prism-coder:9b: 2 calls, 520 tokens, avg 270ms
```

The same block also appears automatically in `session_save_ledger` and `session_save_handoff` responses at session end.

**Note:** The default session view tracks this MCP process's `prism_infer` delegation. The all-time view combines persisted MCP calls with Synalux VS Code panel inference. Neither view includes the host agent's own token spend; use that host's native usage reporting when available.

### `local_savings` — what local serving actually displaced

`inference_metrics` reports raw counters. `local_savings` answers the question
behind them: how much work never reached your cloud model. Call the tool in any
host, or run `prism savings` from a terminal — `--period all|month|week|session`,
`--days N` for any custom trailing window (e.g. `--days 90` for a quarter), and
`--json` for machine-readable output:

```
💾 Local serving — LAST 30 DAYS (2026-08-02 → 2026-08-26)

  ~510K tokens kept off your cloud model
  53 call(s) served locally of 58 routed (91%)
  Breakdown: 461,400 prompt + 48,400 completion

  By model:
    prism-coder:9b: 41 call(s), ~505K tokens
    prism-coder:4b: 12 call(s), ~4.8K tokens

  Follow-ups with your conversation:
    12 answered locally (12 by the 9b) · 2 refused by the on-device screen · 0 sent to cloud
    Refusals by stage: follow-up alone 1 · turns together 1

  Counts tokens a local model handled instead of your cloud model. On the token
  axis, the token count is measured — a floor, with known undercounts listed
  when present. On the displacement axis, prism cannot observe the call your
  host would have made, so whether all of it would have hit the cloud is an
  assumption. Read it as: at most this much displacement, of at least this
  token volume.

  Caveats:
    · 12 local call(s) hit the KV cache, so Ollama reported 0 prompt tokens for
      context that was really submitted — prompt tokens are undercounted.
    · 3 refused call(s) excluded — nothing was served, so nothing was displaced.
```

**Why tokens and not money.** Prism reports token volume and never a dollar
figure, because it cannot honestly produce one: published rates change and a
bundled price table would be wrong on a timer; prism never observes which model
your host would have used, and that choice alone is a multiple-fold spread on
the same tokens; and most users are on flat plans where a currency figure means
nothing at all. Tokens are the one unit prism measured itself. If you know your
own effective rate, multiply — the split is printed for exactly that reason.

**Follow-ups.** Calls that carried your conversation (`messages`) get their
own line:
- how many the local model answered, and how many of those the 9b answered;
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

Refused calls are excluded, the VS Code panel-playground share is disclosed
separately, and the known sources of undercount are listed inline rather than
left implicit — so the durable (`week`/`month`/`all`/`--days`) headline is a
measured floor rather than a number that merely looks precise. Figures are
per-machine: each machine reports its own local ledger.

**Team roll-up (paid).** On paid plans, `prism savings --sync-enable` opts this
machine into savings sync: once a session, prism uploads per-day **counters** —
call counts and token totals, never prompts, completions, project names, or
model output (the upload payload is a closed field set; the server rejects
anything else). `prism savings --team` (or the `local_savings` tool with
`scope: "team"`) then shows the roll-up across your workspace: total tokens
kept off cloud models, per-member share, device counts. Members who haven't
opted in simply aren't counted, so the team figure is a floor. Sync is off by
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
prism search <query>      # search code across repos (exact / regex / symbol / semantic)
prism review <files...>   # AI code review — security, performance, style
prism scan <files...>     # security scan — secrets, licenses, Dockerfile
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

### `prism search` — semantic code search

<p align="center">
  <img src="docs/scm_search_cli.jpg" alt="prism search — semantic code search with relevance scores" width="500" />
</p>

### `prism review` — AI code review with security and privacy checks

<p align="center">
  <img src="docs/scm_review_cli.jpg" alt="prism review — AI code review with security and privacy findings" width="400" />
</p>

### `prism scan` — security scanner for secrets, Dockerfiles, licenses

<p align="center">
  <img src="docs/scm_scan_cli.jpg" alt="prism scan — security scan finding secrets and container issues" width="400" />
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
ollama pull dcostenco/prism-coder:9b       # default router
export PRISM_LOCAL_LLM_URL=http://localhost:11434
```

Self-hosted routing stays local: `9b → 4b` on desktop/server and `2b` on
mobile/iPhone, with 27B available when installed and RAM-safe. Synalux-hosted
paid tiers can use Gemini 3.6 Flash as the cloud fallback. For iOS or another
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
| Local inference | Direct Ollama use is unrestricted; automatic `prism_infer` routing selects up to 27B, as far as your machine's memory allows |
| Session memory | Persistent sessions, handoffs, ledger — all local SQLite |
| Knowledge search | Semantic search across session history |
| Skills | All skills available locally (run `sync-skills.sh` to populate) |
| Drift detection | Server-side GATE 5 reminders |

### Free account (Synalux sign-in, $0)

Everything in Free, plus:

| Feature | Details |
|---------|---------|
| Multi-turn `prism_infer` | Conversation history carried across calls; each local answer is checked on your device before it is served |
| Cloud answers | Up to 20 a day when a local answer cannot be used and cloud answers are enabled |

Sign in from `prism dashboard` under **Account**.

### Pro ($9.99/mo) and Team ($14.99/mo total for two seats)

Everything in the free account, plus:

| Feature | Details |
|---------|---------|
| Cloud answers | 1,000 a month (Pro; 500 during the 14-day trial) or 1,500 a month per seat (Team), at most 200 a day. A cloud confirmation counts as one. |
| Answer confirmation | A local answer that passed the on-device check is also confirmed by Synalux, on a copy with names, dates and other identifiers replaced on your device |
| Skill routing | Portal resolves which skills to load based on your project and prompt |
| Cross-device memory | Supabase cloud sync — sessions survive across machines |
| Grounding verifier | L3 NLI verification on model outputs |
| Team features | Multi-agent Hivemind, workspace collaboration, account and team skills |

The paid tiers add **intelligent routing** — the Synalux portal determines which skills are relevant to your current project and prompt, so your agent gets domain expertise (stripe patterns, training protocols, clinical standards) instead of loading everything. Free users with the repo can run `sync-skills.sh` to populate all skills locally; paid routing adds project-aware and prompt-aware selection.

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
