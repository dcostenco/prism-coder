/** Settings that hold a web address: an address can carry a name, a password or a token. */
export const WEB_ADDRESS_SETTINGS = ["openai_base_url", "otel_endpoint"];

/** An address as a log, a page or an export may show it: without a name, a password and what stands behind "?" or "#". */
export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!/^https?:$/.test(parsed.protocol)) return "[invalid URL]";
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    if (parsed.search) parsed.search = "***";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "[invalid URL]";
  }
}
