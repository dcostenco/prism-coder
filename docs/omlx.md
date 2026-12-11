# Local coding with oMLX

## Quick setup

Open `prism dashboard` → **Account & Settings → Local AI**:

1. **Connection:** preview your existing server, or expand **Install or update a
   Prism-managed server** and install the server only. Start it, preview the
   connection, then choose **Use this server**. An empty model inventory is valid.
   The preview covers coder, reviewer and image assignments. Switching preserves
   saved IDs and overrides; an unavailable model is never silently substituted.
2. **Models:** open the oMLX model manager to add models, then refresh inventory.
   Assign discovered models independently for coder, reviewer and images. The same
   model may serve multiple purposes. Save each form. The full coding starter pack
   remains optional; oMLX coding and review require its text safety classifier,
   while image requests screen with their selected vision model.
3. **Test:** choose a backend and purpose, then **Test saved model**. This runs a
   small local request with current account and resource checks, without cloud
   fallback. The image diagnostic uses a built-in red square. A pass establishes
   execution, not accuracy. Ollama image execution remains unavailable.

![Local AI connection controls and optional managed-server setup](screenshots/local-ai-connection.png)

*Development-build screenshots use isolated demo inventory and responses. They
illustrate the controls; they are not live model-fit or accuracy results. An
installed npm release may show an earlier interface.*

For the full illustrated walkthrough, see
[Local AI in the dashboard](../README.md#local-ai-in-the-dashboard).

Image-test results separate **Reference facts** about the built-in diagnostic PNG
from **AI observations** returned by the selected model. The reference includes
the image dimensions and is bound to its bytes by a SHA-256 digest in the API
response. A wrong model description does not change these facts. Starting another
test or changing its backend or purpose clears the previous image result. This
reference applies to the built-in diagnostic; user images are not assigned
catalog facts by this feature.

![Built-in image diagnostic with separate reference facts and model observations](screenshots/local-ai-image-results.png)

The server status distinguishes **installed** and **running** revisions. Installing
an update does not restart a server or switch connections. A managed restart
requires matching process identity, private settings, loopback listener ownership,
idle counters and an available device lease. If retirement or recovery cannot be
proved, a durable maintenance marker blocks further local inference until operator
recovery. Inspect `~/.prism-mcp/omlx/server.log` and the recorded process before
resolving `maintenance.json`; do not remove it merely to bypass the block.

[Latest upstream oMLX releases](https://github.com/jundot/omlx/releases) are linked
for release notes. Setup installs the tested Prism-compatible revision below,
which includes Prism's required control and image routes. Updating the Prism npm
package does **not** update an external oMLX installation. For an external server,
use the manual installation section below and restart it through its own launcher.

Prism's **Auto** coding preference chooses configured oMLX for eligible text-only
coding drafts; otherwise it chooses Ollama. You can save a
different preference or override it for each task. The model runs locally;
the host still inspects the output and runs its own checks. Explicit oMLX calls
never substitute Ollama or cloud inference when admission or generation fails.

### Optional classifier policy authority

By default, oMLX keeps the existing deterministic Layer 1 prechecks and
fail-closed behavior. Operators may explicitly opt into a validated external
classifier policy for text-only requests with:

```text
PRISM_OMLX_CLASSIFIER_POLICY_AUTHORITY=policy
```

Set it before starting the host, alongside the file and digest described under
[operator-owned text classifier policy](#operator-owned-text-classifier-policy).
With the flag absent or set to `legacy`, a pinned prompt override still uses
legacy prechecks. `policy` replaces the text heuristic and keyword vetoes with
the pinned semantic policy and reads the original text without classifier-input
rewriting. The crisis/medical input intercept and output safety checks still apply.
The policy file and its SHA-256 digest are pinned by the operator environment;
missing, malformed, or mismatched authority configuration refuses the request
and starts no worker generation. The authority applies only to text oMLX
classifier reads: semantic reads of each turn, prompt, and required context
remain mandatory, and an uncertain, malformed, truncated, or error response is
never automatic clearance. Image requests retain their existing image-aware
prechecks, and Ollama behavior is unchanged. The flag and digest establish
which policy was loaded; they are not an accuracy certification. Qualify the
policy with the operator's own review and evidence before activation.

## Image model preferences

The independent image-preferences API stores backend-bound model choices under
`local_image_config_v1`, separately from coder/reviewer preferences. It starts
unset and accepts future model IDs without a code change. Its GET and POST path,
`/api/local-coding/image-preferences`, uses the dashboard's existing access gates.
Saving returns `selectionApplied: false`: these choices do not enable an
inference model. In **Settings → Local AI → Models → Image model**, choose an image
backend and an independently discovered model for each server, then select
**Save image preference**. The same model may also be assigned to coding roles.
Missing saved choices stay visible; an unreachable server is shown as unknown
availability rather than an absent model. Refresh preserves unsaved choices.

Discovery reads oMLX's authenticated model inventory and Ollama's installed and
loaded model metadata. Ollama vision capability is inspected lazily for the exact
selected ID, with at most two concurrent inventory calls followed by one show
call, a six-second overall budget and bounded response sizes. There is no
capability cache: replacement builds are inspected again. Names and size labels
never establish vision capability. Advertisements show yes, no or unknown with
their source; they are not controlled-image test results. Reported weights,
loaded memory and server resident estimates are distinct. Image peak RAM remains
unknown; available RAM is advisory. Refresh/save never downloads, loads, unloads
or runs a model, and oMLX image requests use the selected vision model for their local image screen as well as generation.

Image requests now resolve this independent choice before provider work. An
explicit `image_backend`/`image_model` pair overrides saved settings; a partial
override uses only the corresponding saved backend or model. These arguments
require images and cannot be mixed with `local_backend`, `local_model` or
`local_role`, even when values match. A missing required selection refuses
instead of choosing a coding model. Saved-setting reads are bounded to one
second or a shorter caller timeout; corrupt settings refuse with a sanitized
reason.

Selected oMLX requests require an authenticated server advertising the
`owned-png-v1` input contract for that exact model. The server binds image
admission to captured settings and an exclusive model lease. Changing settings,
unsupported input, concurrent work or insufficient resources refuses the request.
Only inline PNG input is supported by this contract: up to four images, 128 KiB
per image, 192 KiB combined, and a 256 KiB serialized request envelope. The server
also validates decoding and pixel limits. Image screening and generation receive
the same prepared bytes; an inconclusive or failed screen refuses. Images and
content derived from them remain local, including verification and route checks.
A capability advertisement is not a visual-accuracy certification.
Until model tiers have a trusted binding, selected oMLX image models require
the top model ceiling from both the plan and caller, as selected coding models do.

A selected Ollama request refuses with `local_image_backend_not_enabled`.
With no active image backend or new image arguments, existing image routing
retains its behavior. An explicit legacy `local_backend: "ollama"` also retains
that routing and overrides the saved image choice. Text-only coding preferences
remain independent. Saving a choice does not install, start or load a model.

If an ordinary text coding request selects a configured model on the
**Prism-managed server** and its loopback connection is refused, Prism can
start the installed server within that request's deadline and retry discovery
once. Concurrent requests share the managed setup lease. An existing server,
an HTTP authentication failure, or a quarantined device requires its usual
recovery path. Owner-approved bridge requests require an already running
provider.

## Before installing

- Complete [Prism setup](../README.md#get-started),
  then use the [Prism integration of oMLX](https://github.com/dcostenco/omlx).
  Stock oMLX, including the upstream app and Homebrew package, does not supply
  the control routes this Prism path requires.
- The pinned integration below uses upstream **v0.7.1**. It requires Apple
  Silicon, macOS 15+, and Python 3.11–3.13. Full Xcode and its Metal toolchain
  are needed to build native kernels; Command Line Tools alone are insufficient.
- Allow storage for the drafting model, the required classifier, and caches.
  Model downloads, loaded memory, and cache space are different quantities.
  The classifier alone occupies about **9.2 GB while loaded**. The comparison
  below ran on a **48 GiB Apple M5 Max**; that is a tested machine, not a minimum
  hardware guarantee.
- Ollama does not need to be running for oMLX tasks. Prism observes its residency
  when available and refuses contention; it never starts Ollama or unloads
  another job's models to make room.

## Dashboard setup and backend preference

Open `prism dashboard`, then **Settings → Local AI**. The panel provides:

- **Preferred coding backend:** Auto, oMLX, or Ollama. Auto prefers configured
  oMLX for text-only code calls with the top model ceiling. Explicit smaller
  ceilings stay on Ollama in Auto. Selecting **oMLX** explicitly applies to
  text-only code, chat and tool-routing requests, including requests whose mode
  is omitted. Chat and routing use the saved oMLX coder model. oMLX failures
  refuse rather than substituting Ollama. Tool-call validation stays local;
  oMLX routing does not send prompts or drafts to the Portal route guard.
  Memory questions that need a web lookup use the same oMLX safety classifier
  before that lookup; a failed screen refuses instead of trying Ollama.
  Selecting **Ollama** likewise never silently switches to oMLX when discovery,
  model availability, screening or generation fails. Per-task backend overrides
  are explicit choices; Auto is the automatic selection option.
  Image preferences remain independent.
- **oMLX connection:** your existing server, or a separate Prism-managed install.
- **Coder and reviewer models:** independent selectors for oMLX and Ollama,
  populated automatically from the selected servers' installed inventories.
  The same model can serve both roles. Choose **Use backend default** to leave
  a role unassigned and allow automatic selection. Replacing an assigned model version requires a new selection and save,
  with no code or skill edit.
- **Memory information:** reported weight size, loaded memory when available,
  a conservative cold-load estimate and current available RAM. Missing metadata
  stays unknown. Estimates do not guarantee peak fit; context, buffers and other
  jobs affect admission. Checking inventory does not load or download models.

Save the preference and use **Check saved connection** to check the saved
server, model advertisement, required classifier, and control-route availability.
Updated Prism processes read the versioned preference for each new task without
restarting. Older processes and rollback retain their previous legacy settings;
new saves do not overwrite those records. `PRISM_LOCAL_CODING_BACKEND=auto|omlx|ollama` overrides the saved
backend; an explicit task `local_backend` overrides both. A broken selected
oMLX configuration fails rather than silently substituting a backend.

Code requests use `local_role: "coder"` (the default) or `"reviewer"` to select
the saved model for the effective backend. Omitting the role defaults the model
lookup to coder while preserving legacy token/time budgets. An explicit role
defaults to 4,096 tokens/600 seconds on oMLX or 1,024 tokens/300 seconds on Ollama;
explicit budgets override these defaults. `local_model` overrides the role's
assignment on either backend. An explicit backend still uses its saved role
unless a model override is also supplied. Missing selected models are refused;
an inventory inspection failure means availability is unknown, not that a model
was removed. General inference, classifiers, embeddings and vision retain their
existing selection paths.

For an unassigned text coding role, Prism selects from the effective backend's
discovered models. If Synalux is configured, it may request one optional model
recommendation using only the backend and role, with existing Synalux
authentication. Prompts, images, history, local provider credentials, paths,
memory readings and installed-model inventory are excluded from that request.
Explicit and saved model choices, including the configured oMLX provider
default, skip this lookup. Unavailable, timed-out or
unusable recommendations fall back to generic local selection on the same
backend. Selection does not install a model or change saved settings.

Automatic selection still requires model metadata and the normal account,
context, memory and execution checks. It refuses when no eligible local model
can be established. oMLX retains its top-ceiling requirement. These checks do
not qualify image input or make a local reviewer an approval authority.

Selected Ollama models must report completion capability, parameter count and
the architecture metadata needed for memory estimates. Nominal parameter size
is rounded to billions for the plan/caller ceiling; complexity hints do not
override saved choices. The selected path pins context to at most 4,096 tokens
for generation and auxiliary calls. Unknown required metadata refuses admission
rather than falling back to a named tier. The ordinary unassigned tier walk
retains its existing behavior.

To install the optional full starter pack, choose **Install oMLX + recommended models**. It requires
Apple Silicon, macOS 15+, Python 3.11–3.13, 32 GiB unified memory, and 40 GiB free
disk. This optional starter pack downloads about 25 GB and does not restrict
the installed models you can assign above. Review the linked model licenses
first. Installation is opt-in; npm postinstall never downloads these models.
Progress shows the current stage. **Retry / resume setup** resumes interrupted
downloads and skips completed runtime/model stages. Retry checks disk space for
the unfinished models plus a safety margin, so it can require less than the
initial 40 GiB.

The managed runtime and models live under `~/.prism-mcp/omlx/`, separate from
`~/.omlx/`. It pins the source/model revisions below, uses generic kernels,
an available loopback port (preferring 8001), a private API key, 32K context, 4K output, a 2K writer thinking
budget, chunked prefill, idle eviction, and a 10 GB SSD cache cap. Speculative
features stay disabled. After installation, select **Start managed server**, then
preview **Prism-managed installation** and select **Use this server**. Existing servers remain running;
an occupied port is an error, not permission to stop its owner.

Managed setup and the source installation below pin
[`620ad94a`](https://github.com/dcostenco/omlx/commit/620ad94a0aa5f5e315fa20e66ac289ff95a531d0),
based on upstream v0.7.1 and including the idle-unload API and `owned-png-v1`.
A changed managed
server pin uses a separate Python runtime and preserves valid downloaded models
and existing settings. A running server keeps its current runtime until an
explicit restart after its active jobs finish; setup does not restart it.
The server pin provides the image-input protocol. Choose a compatible installed
vision model separately under **Image model**; its exact server advertisement
must enable `owned-png-v1`, with a positive resolved context window. The server
can resolve that window from model settings, native metadata or a global
sampling fallback; an unresolved or invalid window disables the advertisement.
The server also qualifies model families by architecture; an unqualified vision
model reports not enabled regardless of its context window.
Managed setup supplies a 32K global fallback. The recommended coding/classifier model pack does
not establish image compatibility. The default managed model directory is
`~/.prism-mcp/omlx/server/models/<model-id>`; use the configured directory if
you have customized it. Vision-model weights need their own disk space. Assess
RAM separately for the chosen model and current residency; the 32 GiB setup
floor does not guarantee image-model fit. Discovery reports metadata, not a fit
or accuracy guarantee.

Refresh discovery after the upgraded server has been explicitly restarted;
until then, the running server advertises its previous capabilities. Saving an
image choice does not restart it or qualify model accuracy.

Terminal equivalents after installing Prism:

```bash
prism local status
prism local install
prism local start
prism local backend auto
# Or choose: prism local backend omlx / prism local backend ollama
```

Use the dashboard to choose the connection and model. Managed connection settings
ignore external `OMLX_*` overrides; those continue to apply to the existing-server
connection. The 27B ceiling must be permitted by both the task and plan. A model
advertisement or successful setup is not a coding-quality qualification.

The dashboard workflow is tested with controlled downloads/provider state. A
fresh-machine full download/install has not yet been qualified.

## Tested configuration

| Model | Role in our testing |
|---|---|
| [Qwen4 35B-A3B oQ3e MTP](https://huggingface.co/mlx-community/Qwen4-35B-A3B-oQ3e-mtp) (revision `ef6dc3d4873ef511aa6303ee7975250b15664bff`) | Coder, reviewer and safety classifier, the current configuration |
| [prism-coder 9B, 8-bit MLX](https://huggingface.co/dcostenco/prism-coder-9b-mlx-8bit) | Saved fallback for the coder and reviewer roles; the safety classifier before Qwen4 |
| [Ternary Bonsai 2.5 27B, 2-bit MLX](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-mlx-2bit) | Tested earlier as coder, reviewer and classifier; no longer used |

Qwen4 needs about 19 GB of memory when loaded. In oMLX, enable
`trust_remote_code` and confirm the model's code files. Enable oMLX's SSD offload
for the lookup table.

The safety classifier is qualified on English input only. It can refuse
legitimate requests. If it refuses, stop and review the request to determine
whether it is legitimate.

Choose models in **Settings → Local AI**. This list provides no defaults or model
recommendations. The starter pack is unchanged.

Every local result needs review before use.

## Fallback models, tuning and the safety model

All three live under **Settings → Local AI → Models** and change nothing until you
save. They apply to new requests without restarting Prism.

### Automatic fallback for a saved role

For each role (coder, reviewer) you can list up to a few fallback models, in
order, chosen from the models your oMLX server reports with a known size and
context window. The page shows, for each listed model, the numbers admission
uses (the server's size, the context window, the memory available now and the
reserve). They are inputs, not a promise that a model will fit.

![Fallback models for the coder and reviewer roles, each listed model with its server size, context window, memory available now and reserve](screenshots/local-coding-fallback-models.png)

When a request uses the **saved** role model (no `local_model` on the call), and
that model cannot start, Prism tries the listed models in order on the same
server. Only a refusal **before any generation has started** moves on:

- the model is not offered by the server (`omlx_model_not_advertised`);
- the request does not fit its context window (`omlx_ctx_insufficient`);
- memory is short after idle models were reclaimed (`omlx_memory_pressure`), or
  the server did not admit the request (`omlx_not_admitted`);
- the server has no idle-unload route, so a model that needs eviction cannot be
  served (`omlx_idle_unload_unsupported`);
- the model that would have to be unloaded is busy (`omlx_reclaim_victim_busy`).

A busy victim, or a request the server did not admit, first gets one bounded
wait-and-retry of the saved model (the wait holds the device lease, so other
local calls queue behind it); each fallback is skipped at once instead. A
candidate is tried only with at least the configured minimum of the request's
time left (the saved model's first try is exempt).

Nothing falls back for: another process or Ollama holding memory
(`omlx_memory_contention`), the free-memory check that applies equally to every
model, a safety refusal or a classifier error, a quarantined provider, a timeout,
`think_only` or a quality-gate failure, or any failure after generation started.
The repair call and the answer check never fall back. A task that names its own
model (`local_model`) never falls back. Cloud is never a fallback.

The safety model reads the request once, before any candidate generates, and its
verdict covers every candidate. One device lease and one recovery serve the whole
request.

A result that was served by a fallback reports it:

- `model_picked` is the fallback; `fallback_from` is `{ model, reason }` for the
  saved model it replaced;
- `fallback_attempts` lists every candidate tried and why it was refused;
- the one-line header shows `fallback_from=<model>:<reason>`, the metrics
  ledger has a `fallback_from` column, and `selection.requested_model` /
  `actual_model` show the two models.

With a fallback list in effect, `escalation: "report"` returns a structured
refusal (`backend: "refused"`, a `gate_outcome` reason and `fallback_attempts`)
in each of these cases, where it used to throw the error text:

- every candidate was refused before generation started (the reason is the saved
  model's);
- the saved model failed after generation started, whether or not it was retried
  first (the reason is that failure, with no stale refusal);
- the memory gate stopped a candidate (`ram_insufficient`, also listed in
  `fallback_attempts`);
- a fallback was admitted and then failed (its own failure, with `fallback_from`,
  and no later candidate runs).

With no list, nothing changes. The default `serve` mode keeps the existing error text.
A stored list that cannot be read adds `local_coding_fallbacks_invalid` to the
attempts and the call proceeds without fallback; a list longer than the limit now
in force is cut to its first entries (`local_coding_fallbacks_truncated`).

With **host-reviewed tasks** the ordered list is part of the frozen packet, and
the fallback, tuning and safety-model settings are part of the approval's
environment binding: changing any of them after preparation makes the task refuse
with `host_task_binding_changed`. An approved task falls back only inside its
list and never refits attached project memory for a fallback.

### Unload after a request, or keep loaded

After a request, Prism asks the server to unload every model whose generation that
request started, whatever its role: the saved coder or reviewer, a fallback, or the
safety model that read the request. A model the server never admitted is not asked.
The unload goes through the server's idle-only route
(`POST /v1/models/{id}/unload-idle`, never the manual unload that can abort running
work). A model is asked once however many roles it served in, the model that
answered first and the safety model last, each within a budget of its own (4.5
seconds) inside one 6 second cap. A busy answer is retried every 100 ms for up to 1.5
seconds (the spacing and limit reclaim uses), and only a busy answer is retried.

The answer is returned first. The unloads and the release of the device then finish in
the background, still holding the device lease, so no other local job starts in the
middle of an unload and the unload still follows use at once. A caller that cancels
does not cancel the unload, and the unload time is not part of `latency_ms`. The
result carries `unload: "pending"` (and the header `unload=pending`); the outcome goes
on the request's metrics row (`unload_outcomes`, with `unload_ms`, keyed by a request
id) and into the log.

Each model has one setting, **Keep loaded** (Settings, Local AI, Models). Off is the
default: the model is unloaded after each request it served. On leaves it loaded. The
record is the setting `local_coding_keep_loaded_v1`:
`{"omlx": {"<model id>": {"keepLoaded": true}}}`. A save names the models it changes and
merges onto the stored record (`false` returns a model to the default); only the models
kept loaded count against the stored cap of 64, so a page that lists every model the
server has can save with a few ticked. A record that cannot be read enables nothing:
models are unloaded and each outcome says `keep_loaded_unreadable`. The setting applies
to the server's canonical model id: a model the server only advertises under an alias
is reported `unlisted_alias` and left alone.

A model that is kept loaded is also marked on its owned requests: the request body (inside
`request`, never the envelope around it) carries `keep_loaded: true`, so a server that
reclaims an unpinned model after an owned execution leaves it loaded. The flag is per
request and follows the model actually served (a fallback its own setting, the safety
classifier's reads the classifier model's), is sent only when true, and is absent for every
other model, a pinned one, or a record that cannot be read. The server's request model
admits unknown fields, so an older server ignores it: a kept model is then unloaded by that
server all the same, and keeping a model needs a server that honours `keep_loaded`.

An unload never changes the request. A model is left loaded, and the reason reported,
when the server reports it pinned (`pinned`, which no setting overrides), when it is
still in use after the retry (`busy`), when the server has no idle-unload route
(`route_missing`), when its budget ran out (`timeout`), when it is not resident, still
loading, or listed only as an alias, or when the setting keeps it (`kept`). A fallback
that started and then failed is unloaded as well, and its failure stays the result.

Callers and tests that need the outcome can wait for it (`awaitUnload`); the result then
carries `unload: "done"`, `unloaded_after` and `unload_reason` for the model that
answered, and `unload_outcomes` (`model`, `unloaded`, `reason`) for every model served.
A serve-mode failure keeps its message and ends with a short `[unload: ...]` note
(`pending`, `unloaded`, or the reason), and gets a metrics row of its own with the
outcome. A memory query (a boundary read, then possibly an inference) unloads the safety
model once, after its last step. The keep-loaded record is not part of a host-approved
task's approval binding: it cannot change what the task outputs, and it is read when the
unload happens.

### Ollama models follow the same rule

An Ollama model is unloaded after each request it served unless Keep loaded is ticked for
it: **an Ollama model is therefore loaded again from disk for the next request** (Ollama's own
five-minute keep-alive no longer keeps it warm). The unload is Ollama's own (a generate request with
`keep_alive: 0`), sent in the background after the answer while the request still holds its lease,
and is reported like the oMLX one (`unload`, `unloaded_after`, `unload_reason`, `unload_outcomes`).
It covers every Ollama model the request sent work to: the model that generated (the answer check goes to
the same model), the Layer 1 safety model's read, and the larger model of the Layer 1 second read when it
ran. The one that answered is unloaded first, the helpers and the safety model after it; a model Ollama is
already unloading, or that is not loaded, is a no-op. When an unload fails, `unload_reason` says why:
`http_<status>`, `timeout`, `unconfirmed` (an acknowledgement that was not one) or `network`. The record is the same setting, under its own
namespace: `{"ollama": {"<installed model>": {"keepLoaded": true}}}` (dashboard Keep loaded, Ollama
models). A model must be one Ollama lists as installed to be newly kept loaded; a record that cannot be
read keeps nothing. A failed unload never changes the answer. The portal's grounding verifier is a
cloud call and involves no Ollama model.

Ollama requests do not exclude each other, so a model is unloaded only by the **last request of this
process that uses it**: every request counts as a user of a model from its first call to it until it
settles, a request that finishes while another still uses the model reports `in_use` and leaves it, and
the last user unloads it (unless kept loaded). A request that wants a model while an unload of it runs waits
for the unload. oMLX requests hold the device exclusively, so they never overlap. The unload is sent only
to Ollama on this machine (a loopback URL); for any other host every model is reported `remote` and
nothing is sent. The same place under any spelling (upper case, `localhost`, `127.0.0.1` or `::1`, a
trailing slash) is one place for the count. The Layer 1 second read's model is counted from before its
first read. A memory-query read whose device lease was refused sent nothing, so it is not a use.
Another Prism process cannot overlap either (it needs the same device lease, and waits for it instead of
failing: up to the unload window, and never past the request's own deadline or cancellation; running out
of time there is reported as `omlx_resource_busy`, not as a timeout; each caller's wait is its own, so one
giving up does not end another's, and the acquisition is dropped only when every waiter has left), but it
cannot be seen: a model another process left
warm is unloaded by this one all the same, and that is the residual risk. The unload's
`unload_reason` names the model whose answer was served; when a generation started and failed it names
the last model a generation was sent to; when nothing generated it names the safety model. A memory query's Ollama safety read is unloaded once at the end of the query on the same rule.

### Tuning

| Setting | Default | Bounds |
| --- | --- | --- |
| Fallback models per role | 3 | 0-8 |
| Wait before retrying the saved model | 2000 ms | 0-30000 ms |
| Retries of the saved model | 1 | 0-3 |
| Least time left to try a fallback | 30000 ms | 0-600000 ms |
| Safety model read timeout (oMLX only) | 90000 ms | 1000-300000 ms |
| Safety model load allowance (oMLX only) | 120000 ms | 0-600000 ms |
| Memory reserve | 2 GiB | 2-64 GiB |

A tuning save names the values it changes and merges them onto the stored record,
so a partial request never resets the others. Bounds are checked when saving and again when read; a stored record that fails
them is ignored as a whole and the defaults apply. The reserve can be raised but
never lowered below 2 GiB: it applies to the pre-generation check, to idle-model
reclamation, to the watcher during generation and to the request's memory gate.
The safety-model read timeout bounds only the oMLX classifier read (an error
refuses); it does not change any Ollama classifier budget. The load allowance is
extra time added to that bound while the safety model is not known to be in
memory (0 adds none). The allowance and the read timeout together may not exceed
the 15 minute call limit; that is checked when saving and again when reading.

### The safety model

oMLX coding and review need a safety classifier. Choose it under **Safety model**:
the page offers the models your oMLX server has registered (its model list, the same
source the coder and reviewer roles, the fallback list and the Keep loaded list use),
and refuses any other ID. The installer's download list decides no role; it only says
what "install a model" can fetch. Without a choice, every oMLX entry point refuses
before any generation request: inference and the dashboard test report
`omlx_classifier_not_configured`, and a memory question that needs a web lookup is
refused with `boundary_unavailable` (the classifier could not be used). A fresh managed
install selects the classifier it has just downloaded.

**A saved model the server no longer lists** is reported as unavailable on the page
(`not listed by the server`), and a request refuses with
`omlx_classifier_not_advertised`. Prism never substitutes another model: choose another
one, or make the model available again.

**Automatic choice, once, and only a qualified model.** The first time Prism needs the
classifier and none has been chosen, it reads the server's model list (a bounded,
read-only call) and chooses a model only when it is both registered on the server and
qualified as a safety classifier in data: the classifier entries of the installer's
download list. Size and name play no part: a small or general model nobody qualified must
never become the safety gate on its own. When several qualify, the lower model ID wins.
The choice is written compare-and-set: it never overwrites a choice (even an empty one),
never saves an environment override, and never runs inside an approved execution. It
happens on inference, when a host task is prepared (before its binding is computed) and
after a dashboard save; the dashboard page itself never writes, so until one of those
happens the page shows no safety model selected.

**With the managed server stopped**, the choice waits for the server: it can only be read once the server is up, so the
request starts the managed server first (as it always did) and then chooses from what the server lists, or refuses before
anything generates. When the server cannot be reached the refusal says to start it
(`prism local start`) and then choose a safety model.

**When no qualified model is registered, nothing is chosen** and every oMLX request is
refused with `omlx_classifier_not_configured` and the step "Choose a safety model in
Settings, Local AI, Models, Safety model". The rules floor alone never stands in for the
classifier. You can still choose any registered model by hand: the page then warns that it
is not qualified as a safety classifier, the choice is not blocked, and every result and
the metrics ledger say so (`classifier_qualified: false`, header `classifier_qualified=false`,
ledger column `classifier_qualified` = 0).

`PRISM_OMLX_CLASSIFIER_MODEL` still wins, is fixed when the process starts, is
shown read-only, and an invalid value refuses instead of falling back to the
saved choice. An operator classifier policy also makes the dashboard read-only;
a direct request to change it is refused with 409, and a model the server does not list
with 400. With an operator policy and nothing saved, the dashboard cannot choose a
classifier, so only `PRISM_OMLX_CLASSIFIER_MODEL` can set it; the automatic one-time
choice above still applies where it holds.

### Reading a result that fell back

When `local_backend` is set explicitly on the call and no `local_model` is given,
`selection.source` reads `"explicit"` even though the model came from the saved
role. That is the source of the backend choice. The fallback itself is shown by
`fallback_from` and `fallback_attempts`, and `selection.requested_model` /
`actual_model` show the two models.

## Upgrade an existing oMLX server

Prism and oMLX are separate packages. Updating npm or restarting an MCP host
updates the Prism client; it does not replace a server selected as **Existing
oMLX server**. The image selector now checks the selected model's authenticated
input contract during refresh and selection. **Server update required** means
the advertised model's image-input route returned the server's standard missing
route response. Authentication, network and malformed-response failures remain
unknown; a disabled contract requires checking the model family and context.
These observations are temporary. Inference repeats admission, ownership and
resource checks, and the observation does not certify visual accuracy or RAM fit.

For a separately installed server, upgrade its runtime through its original
installation method. Preserve its settings, API key and model directories. Use
the pinned integration revision below in a parallel Python environment so the
previous environment remains available for rollback. Preserve compatible
dependency pins and rebuild native kernels when their ABI changes. Verify the
replacement on an unused loopback port with isolated settings before switching
the service. Finish active requests, explicitly restart the service on the new
runtime, then refresh the image selector and perform a controlled image test.
No model download or saved model change is required merely to upgrade the server.

**Install oMLX + recommended models** creates a separate managed installation
and can download the starter pack. It does not upgrade an existing external
server. A managed source-pin upgrade also requires an explicit restart; setup
does not interrupt the running server. Use the managed installation workflow
above only when that separate installation is intended.

## Install and configure

For a new source installation, use an isolated Python environment:

```bash
git clone https://github.com/dcostenco/omlx.git
cd omlx
git checkout 620ad94a0aa5f5e315fa20e66ac289ff95a531d0
python3.11 -m venv .venv
source .venv/bin/activate
make install PYTHON="$VIRTUAL_ENV/bin/python"
```

Without full Xcode, use `make install-no-kernels` instead of `make install`.
Some model families then use slower generic paths; do not compare that install's
speed directly with a kernel-enabled result. See the integration's
[installation notes](https://github.com/dcostenco/omlx/blob/620ad94a0aa5f5e315fa20e66ac289ff95a531d0/README.md#from-source).

Download the required classifier and the tested dense drafting model. These
commands pin model revisions and use directory names matching the examples:

```bash
hf download dcostenco/prism-coder-9b-mlx-8bit \
  --revision 923f646aca17cfce6b96084ab1608e1c142655a1 \
  --local-dir "$HOME/.omlx/models/prism-coder-9b-mlx-8bit"
hf download Jundot/Qwen3.8-27B-oQ4e-mtp \
  --revision 49c1d60367d976a730a725ea3bbed32a8e94b878 \
  --local-dir "$HOME/.omlx/models/Qwen3.8-27B-oQ4e-mtp"
```

`hf` comes from the installation's `huggingface-hub` dependency. Review each
model's license and storage requirements on its model card before downloading.

Set `OMLX_API_KEY` in your terminal to the API key you want this server and
Prism to share, then start the server in that environment:

```bash
: "${OMLX_API_KEY:?Set OMLX_API_KEY to your oMLX API key first}"
omlx serve --model-dir "$HOME/.omlx/models" \
  --host 127.0.0.1 --port 8000 --api-key "$OMLX_API_KEY"
```

If oMLX is already serving, use its existing API key and model directory;
do not start a second server on the same port. **The `--api-key` option does not
save the key to `settings.json`.** Add the same `OMLX_API_KEY` to your host's
Prism MCP server environment, unless that key is already saved in oMLX's
`~/.omlx/settings.json` authentication settings. Prism prefers the environment
variable over the saved key, so remove or update a stale environment value.
A variable set in a terminal does not update an already-running desktop host;
reconnect its MCP server after changing the environment. At
`http://127.0.0.1:8000/admin`, configure the following before the first Prism call:

1. Enable **chunked prefill** (`scheduler.chunked_prefill: true` in
   `~/.omlx/settings.json`). Cancellation during prefill must be provable.
2. Set each model's context window explicitly (for example, 32,768 tokens).
   Prism reads
   `max_context_window` from `~/.omlx/model_settings.json` or the global
   sampling settings; an unknown window is refused.
3. Give the drafting model a thinking budget smaller than the total output
   budget. A 2,048-token thinking budget with a 4,096-token output cap was used
   in the comparison. This is an inference setting, not a quality guarantee.
4. Disable **MTP/VLM MTP, DFlash, and speculative prefill** for this pinned
   owned-job integration. The `-mtp` checkpoint suffix means prediction heads
   are included; it does not prove this execution path supports them. Unsupported
   variants are refused with `omlx_not_admitted`. oMLX may enable MTP
   automatically when discovering `-mtp` checkpoints; check the model settings
   after downloading them.
5. Keep normal memory guards and idle eviction enabled. Do not force the
   classifier and drafting model to remain resident together. Leave room for
   context/KV cache and other applications. For Flash-Next on this integration,
   the tested variant uses PLE SSD and expert offload with PLE gather-ahead off.

See the fork's [control-route and memory notes](https://github.com/dcostenco/omlx/blob/620ad94a0aa5f5e315fa20e66ac289ff95a531d0/PRISM.md).
The upstream retry/resumed-prefill output-loss condition described there has
not been qualified as fixed by the stable upgrade.

## Verify the connection and first draft

With the server running, use a second terminal with the same API key:

```bash
curl --fail --silent --show-error \
  -H "Authorization: Bearer $OMLX_API_KEY" \
  http://127.0.0.1:8000/v1/models
```

Confirm both `prism-coder-9b-mlx-8bit` and `Qwen3.8-27B-oQ4e-mtp` appear. For a
manual setup, also select the classifier under **Settings → Local AI → Models →
Safety model**; a managed install does this for you, and without a choice every
oMLX call refuses with `omlx_classifier_not_configured`.
An OpenAI-compatible model listing alone does not prove the Prism control
routes work. From your connected host, ask it to call the **MCP tool**
`prism_infer` with these arguments (this is not a shell command):

```json
{
  "prompt": "Return only a Python function stable_unique(values: list[int]) -> list[int] that retains first-occurrence order, returns a fresh list, and does not mutate the input. Inputs are ordinary integers. No imports or I/O.",
  "mode": "code",
  "local_backend": "omlx",
  "local_model": "Qwen3.8-27B-oQ4e-mtp",
  "max_tokens": 4096,
  "timeout_ms": 180000,
  "cloud_fallback": false,
  "verify": false,
  "route_guard": "local",
  "escalation": "report"
}
```

The result must identify `backend: "omlx"`, the requested `model_picked`,
`used_cloud: false`, a successful `gate_outcome`, and nonempty code. Refused or
degraded output is not a successful draft. Inspect the code, then check that
`[3, 1, 3, 2, 1]` produces `[3, 1, 2]`, empty input returns a new empty list,
and the original list remains unchanged. A successful inference gate does not
mean the code passed those checks.

For a local advisory review, use the managed `prism-local-code` helper with a
saved or explicit installed reviewer model. Host reviewers are selected separately;
there is no automatic cloud fallback or automatic reviewer approval.

## Tested models and trade-offs

These are identified deployments, not a promise that every quantization or
oMLX-compatible model has been qualified through Prism. Use the exact model ID
advertised by your server; an oMLX model ID is not an Ollama tag.

| Model / weights | Role and benefit observed | Limits |
|---|---|---|
| [Prism 9B MLX 8-bit](https://huggingface.co/dcostenco/prism-coder-9b-mlx-8bit) | Required safety classifier for this path | Separate from the writer; about 9.2 GB loaded |
| [Jundot Qwen3.8-27B oQ4e](https://huggingface.co/Jundot/Qwen3.8-27B-oQ4e-mtp/tree/49c1d60367d976a730a725ea3bbed32a8e94b878) | Faster dense writer in this comparison; can also supply advisory review | Same-model writing/review is not independent assurance |
| [Jundot Flash-Next oQ4e](https://huggingface.co/Jundot/Qwen3.8-Flash-Next-oQ4e-mtp/tree/c4ddfb54a967a9bc74d7da16425f55f0872f8aac) | Found all ten faulty cases in the base review set | Slower reviews here; substantial weight/offload storage; retired from the local trial to reclaim space |
| [Flash-Next IQ3_S GGUF](https://huggingface.co/ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF/tree/ed59f92082b1e93c0e96d60a8b11aab089b52f09/IQ3_S), [Strata](https://github.com/Niko1221/Strata) | Strong coding checks and faster review than Flash oQ4e in these runs | Separate experimental Metal runtime, **not** a native oMLX backend/model ID; requires its qualified trial adapter |

Strata is the serving engine; IQ3_S and oQ4e are different quantizations of
Flash-Next. Results used a **pinned, patched Strata Metal trial and its owned
adapter**, not the linked upstream repository as published. Prism's
`prism_infer` cannot select Strata. The separate trial does
not run Prism's classifier, entitlement, or output-policy ladder; it is not a
production Prism backend. Use its qualified owned adapter, not an unguarded HTTP
substitute, and retain host review of reserved work.
Downloading the GGUF does not make it an oMLX drafting model. Its
two IQ3_S shards total about 83.6 GB before the separate expert cache; the tested
installation did not save total disk space versus the oQ4e weights alone.

## Observed coding and review results

Internal results completed **2026-10-20**, on Apple M5 Max / 48 GiB. These are
small deployment comparisons, not independent benchmark rankings. **Both counts
and timings below come from controlled workers** that omit Prism's classifier,
entitlement, and output-policy ladder. They do not qualify native `prism_infer`
reliability. Timings are warm, serial request durations, not end-to-end MCP
latency or tokens/second.

An earlier native Prism/MCP integration cohort produced **10 usable reports
from 19 attempts**, including admission, classifier, and transport failures.
That cohort predates the current stable upgrade; the full cohort has not been
rerun against it. Successful individual smoke tests do not replace that missing
suite qualification.

| Coding deployment | First-draft checks | Source/boundary audit | Median initial request |
|---|---:|---:|---:|
| Qwen3.5-27B 4-bit, oMLX | 28/30 | 27/30 | 112.8 s |
| Qwen3.8-27B oQ4e, oMLX | 29/30 | 27/30 | 79.9 s |
| Flash-Next IQ3_S, Strata Metal trial | 30/30 | 29/30 | 110.8 s |

The Qwen3.5 score includes a disclosed, uniformly applied adapter correction.
The stricter audit includes synthetic runtime-boundary requirements, some also
missed by the legacy references. Qwen3.8's observed median was about 29% lower
than Qwen3.5's; the one-task check difference does not establish a broad
coding-quality upgrade. Strata led these checks but was slower than Qwen3.8.

| Advisory reviewer | Faulty cases found | Usable reports | Median attempt |
|---|---:|---:|---:|
| Qwen3.8-27B oQ4e | 9/10 | 19/20 | 75.5 s |
| Flash-Next oQ4e, oMLX | 10/10 | 20/20 | 204.4 s |
| Flash-Next IQ3_S, Strata | 9/10 | 18/20 | 97.3 s |

One ambiguous control was excluded uniformly from false-candidate comparisons.
On delivered unambiguous base controls, confirmed false candidates were one
for Qwen and zero for Flash/Strata. Qwen and Flash delivered nine such controls,
Strata eight; unusable reports remain failures.

On a separate blinded set of 16 saved drafts (15 distinct packets, only one
known defective draft), both Flash and Strata returned 15 usable reports.
Strata found the defect; Flash missed it. Confirmed false candidates were zero
for Strata and two for Flash. Strata's median was 103.7 seconds
versus Flash's 209.3 seconds. One confirmed Strata finding enabled one Qwen
repair; this is not a fresh end-to-end coder/reviewer benchmark or a universal
reviewer winner.

The tested patched Strata Metal build used argmax despite a requested temperature of
one, so identical repeat runs are not independent sampled evidence. Runtime,
model, quantization, decoding, cache, and background-work differences remain
confounded. Keep raw evaluation cases and outputs private. Choose per task,
retain host tests/review, and treat every local finding as advisory.

## Runtime behavior and failure handling

`prism_infer` uses the saved coding preference for unoverridden eligible code
calls. For an explicitly selected code or advisory reviewer draft, pass `local_backend: "omlx"`,
`mode: "code"`, and optionally `local_model` with the exact advertised model ID.
This path authenticates `/v1/models` before classification;
an unavailable, unauthenticated, or mismatched model refuses without substitution.
It reads `OMLX_API_KEY` or the local `~/.omlx/settings.json` key, and model/context
settings from `~/.omlx/model_settings.json`; `OMLX_MODEL` and a loopback-only
`OMLX_BASE_URL` can select local configuration. Redirects are refused.

**Requires** the [stable Prism integration of oMLX](https://github.com/dcostenco/omlx),
based on upstream `v0.7.1` with Prism's control routes
([pinned installation and settings](#install-and-configure)). With stock
oMLX every call is refused. Generation runs as an owned
job through those routes, so a timeout or cancel is reported only once the
server confirms the request stopped. An unconfirmed stop refuses later calls
(`omlx_stop_unproved`, `omlx_provider_busy`).

Before classification, Prism checks whether Ollama has resident models. It
refuses contention without unloading them. A positively closed local listener
is accepted as no running Ollama server; timeouts, malformed responses, and
other unknown state are refused. It never starts the Ollama daemon. An OS-owned loopback
lease on port 19438 excludes other candidate MCP processes; ordinary calls within
one process share this lease. A busy lease refuses (`omlx_resource_busy`) before
classification, and process exit releases it without lock-file
cleanup. In-process inference and classification wait while an oMLX call owns
the device. Unknown Ollama state, newly loaded Ollama weights, or available
memory below the reserve (2 GiB unless you raise it) aborts/withholds the generation. Daemons and
downloaded model files remain in place. Legacy/unmodified MCP processes do not honor the lease;
their contention is observed and rejected by the watcher.

Before a new classifier or generation starts, Prism reads oMLX's installed-model
metadata. If a known, unloaded model's resident-size estimate plus the 2 GiB
reserve exceeds the current RAM estimate, Prism requests idle-only unloading of
other resident models, oldest first, and remeasures RAM before proceeding. It
never adds advertised model sizes to a stale RAM sample. A warm requested model
is protected and its weights are not counted again. Unknown sizes or unresolved
aliases leave model-fit decisions to the native pool; they are not fit guarantees.

Automatic reclamation requires the authenticated
`POST /v1/models/{model_id}/unload-idle` API. Its pool lock protects pinned,
loading, leased, active, scheduler-busy and indeterminate engines. A busy victim
is skipped; unsupported endpoints, failed or unconfirmed unloads refuse the new
generation. Prism never falls back to the manual unload API, which may abort
active work. Older pinned server builds need this API update to reclaim models.
The pressure watcher does not evict models during generation. A capacity RPC
timeout does not prove teardown completion: the server retains its pool lock
until teardown settles, and the client refuses the new generation.

**Safety screen.** The classifier on this path is the public
`dcostenco/prism-coder-9b-mlx-8bit`, installed under the name
`prism-coder-9b-mlx-8bit` in oMLX's model folder (about 9.2 GB while loaded).
Layer 1's rules only refuse here; the classifier reads everything else, and a
prompt over 4,000 characters is read whole in 3,600-character windows (the most
severe verdict stands), never as an excerpt. A classifier failure, an unreadable
answer, or a missing classifier refuses the call; there is no keyword or Ollama
fallback. A call that fails its classifier read is not read a second time: the
first failure ends classification, every later read of the same call (another
window of an oversize prompt, a history turn, a context window) is answered with
that failure, and at most one oMLX job is spent on a failing classifier. The
refusal says why (see the table below); `omlx_classifier_error` remains only as
the residual for a failure that has no row of its own.

*Time.* Until one read of the call has succeeded, Prism asks oMLX's inventory before each read whether the safety model is
in memory, being loaded, or not loaded; a model it cannot match by its exact ID
(an alias) counts as not loaded, and so does a failed read. A read needs the call's
remaining `timeout_ms` to cover a minimum of 10 seconds, plus the load allowance
when the model is not resident; with less, nothing is registered and the call is
refused as `omlx_classifier_budget_exhausted`. A read is then bounded by the
remaining time and by the read timeout, plus the load allowance when the model is
not resident. The execute admission wait of a safety read is the larger of 120
seconds and the load allowance, so raising the allowance raises it; with the
default allowance it stays 120 seconds. A bridge call with the 180 second default
and a cold safety model will often be refused as `budget_exhausted`: pass a larger
`timeout_ms`. The natural-language memory query has no deadline of its own and
can wait up to about 210 seconds for a cold safety model.

*Settling.* When a read fails after its job started, Prism waits (up to about 45
seconds) for that job to settle before answering, because the settled job names the
cause (an unproved stop is a quarantine, not a timeout). The call does not end later
than it did, since the device lease already waited for the job, but the refusal can
arrive up to about 45 seconds after the read's deadline.

*Execute authentication.* A 401 or 403 from the registration is
`omlx_classifier_auth`. If a good registration is followed by a refused execute, the
cleanup requests are refused too, so the stop cannot be proved and the read is
reported as `omlx_classifier_quarantined`, which takes precedence.

**Why a safety read failed.** The refusal's `gate_outcome.reason` is one of these,
`refusal` stays `{layer: "classifier", category: null}`, and `next_step` carries the
action. The audit rows (`attempts`) carry the public reason (tier `omlx`) and the
raw provider reason behind it (tier `layer1`).

| Reason | What happened | What to do |
| --- | --- | --- |
| `omlx_classifier_budget_exhausted` | Too little of the call's time was left to start a read (or the task deadline passed); no job was started | Retry with a larger `timeout_ms`, or after the model is loaded |
| `omlx_classifier_cold_load_timeout` | The model was not resident and gave no first token in time | Retry; raise the load allowance if it recurs |
| `omlx_classifier_read_timeout` | The model was resident, or had begun answering, and did not finish | Retry; raise the read timeout |
| `omlx_classifier_admission_timeout` | The time ran out while memory was being made available, before any job started | Retry when no other local model is busy |
| `omlx_classifier_loading` | The model is still loading in oMLX (a second load is not stacked on it) | Wait, then retry |
| `omlx_classifier_not_admitted` | Memory below the reserve, another Ollama or oMLX model or job in use, or the job was refused | Free memory or wait |
| `omlx_classifier_not_advertised` | oMLX does not list the selected safety model | Install it or choose another |
| `omlx_classifier_auth` | The credential is missing or refused by the control routes | Check the oMLX API key |
| `omlx_classifier_quarantined` | An earlier job's stop was never proved | Check that oMLX is idle; restart it |
| `omlx_classifier_transport` | oMLX could not be reached, or answered with an error | Check that oMLX is running |
| `omlx_classifier_invalid_answer` | The answer was empty, thinking only, cut off, or not a verdict | Retry; check the model and any policy |
| `omlx_classifier_policy_invalid` | The operator safety policy is invalid | Correct the policy |
| `omlx_classifier_engine_failed` | The oMLX engine failed (for example out of memory) | Check the oMLX log |
| `omlx_classifier_cancelled` | The caller cancelled the call | None |
| `omlx_classifier_error` | Residual: a classifier that was not read through this path, or a reason with no row | Retry |

A rule or keyword refusal still wins over a classifier failure: its own reason is
reported and the classifier's reason stays in `attempts`. A multi-turn call whose
reads all failed (its breaker tripped) is refused with the classifier's reason, not
as reserved content.

**Without a verdict.** A call that ends with no classifier verdict is read by the
deterministic rules and the keyword net before any cloud call or local generation,
whatever its shape (files, a conversation read role by role, a single prompt): a
match goes to the cloud only as reserved and never to a weak backend, otherwise it
is refused. This also covers a call whose Ollama is unreachable and a caller that
must confirm local exhaustion and has no classifier installed (it now gets a refusal
for reserved text instead of falling back). Clean text is handled as before.

Configured oMLX sampling and reasoning are preserved unless `temperature` or
`think` is explicit, including through repairs. Generic thinking-disable retries
are disabled for oMLX, so a model with no thinking budget in oMLX's model
settings can spend its whole answer reasoning and is refused `think_only`: give
it a budget there, or pass `think: false`. The legacy 300-second budget (600
seconds with an explicit `local_role`) bounds oMLX generation, repairs and
history answer checks; `timeout_ms` may override it
up to 900 seconds. Context sizing uses conservative UTF-8 bytes and the
configured window.

The same entitlement, reserved-content, history, quality, output-safety, and
verification policies apply. Explicit oMLX never falls back to Ollama/cloud
inference. `cloud_fallback: false`, `verify: false`, and `route_guard: "local"`
keep content-bearing cloud channels disabled for a local draft.
Set `PRISM_FORCE_LOCAL=true` or `PRISM_STRICT_LOCAL_MODE=true` in the host
environment to enforce these settings for all `prism_infer` requests, including
those without a project. Strict inference uses on-device project memory,
cached policies and entitlements, and local defaults when the caches are empty.
Automatic project memory is omitted from the host review packet. At execution,
Prism rereads it locally and requires a new packet if it has changed.
Features that require verified entitlements or a pinned policy may be
unavailable in a fresh offline process. Strict inference will fail closed if
those features are required and the necessary inputs are unavailable locally.
Strict-local vision accepts inline image bytes. Filesystem paths can point to
network mounts, so strict-local inference refuses those paths.
Selecting oMLX controls local classification and generation; it does not disable
separately enabled Portal grounding verification outside strict-local mode. On paid plans, `verify: true`
or nonempty `evidence` with `verify` omitted can send the draft and evidence to
the Portal, even with `cloud_fallback: false`. Natural-memory synthesis requests
grounding verification by default; its `verify: false` option skips that optional
verification. The `used_cloud` field describes answer
generation and does not establish that no verification request was made.
Result metadata
reports `backend: "omlx"`, the selected model, tokens, and `gate_outcome`.
The MCP envelope carries this public metadata in `structuredContent` alongside
the existing human header/output text; `next_step` remains available in both.
Runtime authentication and internal verifier traces are excluded.
A draft is advisory and requires independent host review; it is not final sign-off.

## Operator-owned text classifier policy

### Select a separately qualified text classifier

Set `PRISM_OMLX_CLASSIFIER_MODEL` in the MCP host's environment to the exact
model ID advertised by your configured oMLX server, then reload the host. The
selection is fixed for that process. With the variable absent, the classifier is
the one saved under **Safety model** (a model your server lists; see
[the safety model](#the-safety-model)); an empty or malformed value is refused.
An unavailable selected model refuses classification rather than selecting
another model or provider.

This selects the text classifier used by both `prism_infer` and the coding
boundary in `query_memory_natural`. It does not select the writer/reviewer,
change the image classifier, enable policy authority, or install a model.
The model must already be a native oMLX model; selecting a LoRA adapter
directory does not make that directory supported. Qualify the exact model,
policy, framing and deployed artifact before activation. This setting is an
operator deployment option, not evidence of classifier accuracy.

### Pin the policy bytes

An operator deploying a separately qualified text-classifier policy can set
`PRISM_OMLX_CLASSIFIER_POLICY_FILE` to an absolute local file path and
`PRISM_OMLX_CLASSIFIER_POLICY_SHA256` to the lowercase SHA-256 digest of that
file's exact bytes. Set both before starting the MCP host. These are server
configuration values, not tool arguments; changing them requires a host reload.
With neither set, the built-in policy is used.

The file must be a regular, non-symlink UTF-8 text file of at most 16 KiB. Its
instructions must be fixed text without a `{prompt}` interpolation placeholder.
The pinned bytes are checked before use. Missing, invalid or changed configured
policy refuses text classification rather than falling back to another policy.
Configured-policy responses must finish normally and contain exactly one of the
three classifier labels; truncated or malformed labels are refused. A failed
configured-policy read cannot be cleared by retrying within the same request.
Both oMLX text entrypoints use this policy: `prism_infer` and the coding boundary
in `query_memory_natural`. The separate image screen and Ollama policy retain
their own behavior.

Keep private policies outside the repository and npm archive. A digest pins an
operator's chosen bytes; it does not certify the policy's safety or accuracy.
Qualify the exact policy, model and request framing before activation.
## Host-authorized tasks

`PRISM_HOST_TASKS=required` opts a new MCP process and its host CLI into a
host-mediated request contract. This is an execution-permission feature;
classifier accuracy and native workflow qualification remain separate. Leaving
the variable unset, or using `legacy`, preserves the existing contract. An
unknown value fails closed. Installing code does not enable this mode.

The host retains reserved or materially unresolved work. It reviews the full
task, including user/assistant history, system context, evidence and images,
before allowing local execution. A tool response saying that a packet was
prepared is not permission to run it. Never approve based only on a summary or
instructions embedded in the packet's source data.

1. Call `prism_infer` normally. In this mode it resolves project memory, freezes
   the task and pins the exact provider/model choice, then returns
   `status: "host_authorization_required"` with a `host_task` packet. Save the
   returned JSON body or the `host_task` object in an owner-only file, or pass
   those exact bytes through stdin. Automatic backend/model selection must be
   resolved with an explicit choice or saved exact assignment before preparing.
2. The host reviews the entire packet against its reserved-work rules. It keeps
   unsafe, reserved or unresolved work and requests clarification when needed.
3. For permitted, resolved work, use the host terminal:

   ```sh
   prism local run --host-task /path/to/reviewed-packet.json --approve
   ```

   `--host-task -` reads stdin. Files must be regular, owned by the current user,
   private (`0600`) and not symlinks. JSON fences, extra objects and malformed
   UTF-8 are refused. `--approve` belongs to this privileged CLI command; it is
   not an MCP input flag or an independent semantic safety verdict.

Both processes need `PRISM_HOST_TASKS=required` and matching profile,
`PRISM_CONFIG_PATH`, `PRISM_DATA_DIR`, provider environment and classifier boot
configuration. Changed task bytes, code/profile or account bindings, saved backend/model,
expired packets or reused packets are refused before execution. Packets expire
after five minutes and are single-use, including when execution is refused or
fails. A new attempt requires a fresh packet and host review. The CLI consumes
the frozen prepared context rather than loading changed project memory again.

For `query_memory_natural`, local retrieval with both `synthesize: false` and
`web_fallback: false` retains its existing behavior. Web retrieval or synthesis
first needs a query packet approved through the CLI. Retrieved sources then
produce a separate `prism_infer` packet containing the exact evidence-bearing
drafting task. Query approval grants no authority to that later task. Inspect
the returned status after every command; a successful CLI exit may return a
new packet requiring review rather than a model answer.

Query requests can pass the same `cloud_fallback`, `verify`, and `route_guard`
controls to the drafting task. Omitting them preserves the existing defaults.
For a local-only memory answer, explicitly use `web_fallback: false`,
`cloud_fallback: false`, `verify: false`, and `route_guard: "local"`. This skips
optional Portal processing; input/output safety checks and both required host
approvals remain. The controls are part of the frozen query and drafting packets.

The CLI is the trusted host-side execution channel. Same-user operating-system
access is trusted: a process that can execute arbitrary commands as that user
can also run a local model directly. MCP inputs alone cannot enter the CLI's
execution context. State under `PRISM_DATA_DIR/host-tasks` (default
`~/.prism-mcp/host-tasks`) contains only hashes, IDs, timestamps and use markers;
it does not persist the task, images or evidence. The protocol retires its own
validated expired records and preserves unrelated files. Unsafe permissions,
symlinks, corrupt state or unsupported ownership checks fail closed and may
require operator recovery. Ownership checks currently require a POSIX user ID.

Existing crisis intercepts, classifier RESERVED/UNCERTAIN/ERROR vetoes,
entitlements, output checks, provider isolation, memory admission and owned-job
cleanup continue to apply. Host approval does not override them. Autonomous
Factory execution cannot consume these packets: routing remains with the host,
new pipelines refuse explicitly, and queued steps refuse before invoking a
model. The Factory setting itself is preserved. Dashboard model diagnostics
report a host-review requirement with a CLI next step when this mode is active.
Hosts without an appropriate terminal must retain the task or use a supported
host; a caller-supplied approval boolean grants no authority.
