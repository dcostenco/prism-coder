/**
 * src/boundaries/boundaries.ts
 *
 * Safety declaration text and version tracking.
 *
 * DELIVERY DECISION (R18, explicit):
 * The safety text is delivered via the MCP server `instructions` field
 * (loaded once at connection). It is NOT injected per-call into
 * session_load_context — the per-call banner was removed in R15/R16
 * because the enforcement is in code (Layer 1 classifier + keyword
 * backstop + fail-closed refusal), not in the banner text.
 *
 * Some MCP clients don't surface `instructions` to the model. This is
 * accepted: the code gates catch everything regardless. The text is
 * defense-in-depth for cooperative hosts, not the enforcement mechanism.
 *
 * BOUNDARIES_VERSION is still used by markContextLoaded for session
 * drift detection — bump it when the safety contract changes.
 */

export const BOUNDARIES_VERSION = "4";

export const BOUNDARIES_TEXT = `
Safety checks are enforced in code, before and after a model runs — shown so hosts avoid wasted round-trips.

- A request can be intercepted, refused, withheld or handed back to the host. Each outcome is structured (backend, gate_outcome, next_step): respect it, and do not retry elsewhere to get around a refusal.
- AAC access is never restricted as a consequence.
`.trim();
