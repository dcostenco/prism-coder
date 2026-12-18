/**
 * ABA Precision Protocol: the behavioural prompt the `aba_protocol` MCP prompt returns.
 *
 * The protocol text is not in this package. Synalux serves it as the pinned "behaviour-protocol" artifact (inferencePolicy.ts loads it,
 * thinPolicyEval.ts renders it); without that artifact the prompt says the protocol is unavailable rather than inventing one.
 */
import { renderLocalPrompt, type BehaviourProtocol } from './utils/thinPolicyEval.js';
import type { ThinArtifact } from './utils/thinPolicy.js';

/** The protocol for a local assistant with `identity` in its slot, or null when no verified artifact is loaded. */
export function buildVSCodePrompt(identity: string, protocol: ThinArtifact | null): string | null {
  return protocol ? renderLocalPrompt(protocol as unknown as BehaviourProtocol, identity) : null;
}

// ─── Input Sanitization ─────────────────────────────────────────

import { sanitizeMcpOutput } from './utils/sanitizer.js';

/** Strip XML-like tags that could hijack system instructions — delegates to shared sanitizer */
export function sanitizeUserInput(text: string): string {
  return sanitizeMcpOutput(text);
}
