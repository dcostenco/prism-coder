/**
 * One definition of "never send this over plaintext".
 *
 * It must not live only inside storage/index.ts, or only the storage path
 * applies it. Anything that publishes PRISM_SYNALUX_BASE_URL from the settings
 * store (startup hydration) would otherwise bypass the control: a self-hosted
 * portal stored as `http://portal.internal.example` would be published
 * unchanged, and the search client would POST the query plus
 * `Authorization: Bearer <JWT>` to it in the clear.
 *
 * Loopback is exempt because there is no network to intercept.
 */
import { debugLog } from "./logger.js";

export function upgradeInsecureCloudUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return raw;
    const host = parsed.hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return raw;
    parsed.protocol = "https:";
    const upgraded = parsed.toString().replace(/\/+$/, "");
    debugLog(`[Prism] Upgraded ${raw} to ${upgraded}: content is never sent over plaintext to a remote host.`);
    return upgraded;
  } catch {
    return raw;
  }
}
