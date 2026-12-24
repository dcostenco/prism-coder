import { REDACT_PATTERNS } from "../tools/commonHelpers.js";
import { redactUrl, WEB_ADDRESS_SETTINGS } from "../utils/redactUrl.js";

// google_api_key is a new name: under GOOGLE_API_KEY older versions saved keys that were never used and may have ended.
const PROVIDER_KEYS = ["openai_api_key", "anthropic_api_key", "google_api_key"];

const DASHBOARD_SETTABLE_KEYS = new Set([
  "PRISM_STORAGE",
  "dashboard_theme", "default_context_depth", "max_tokens",
  "default_role", "agent_name", "autoload_projects",
  "auto_capture", "hivemind_enabled", "task_router_enabled",
  "embedding_provider", "embedding_model",
  "text_provider", "anthropic_model", "openai_model", "openai_embedding_model",
  ...PROVIDER_KEYS, ...WEB_ADDRESS_SETTINGS, "otel_enabled", "otel_service_name",
  "PRISM_ENABLE_HIVEMIND", "PRISM_DARK_FACTORY_ENABLED",
  "PRISM_TASK_ROUTER_ENABLED", "PRISM_SCHOLAR_ENABLED",
  "PRISM_HDC_ENABLED", "PRISM_ACTR_ENABLED",
  "PRISM_GRAPH_PRUNING_ENABLED",
]);

/** Restrict the generic settings endpoint to documented dashboard controls. */
export function isDashboardSettingKeyAllowed(key: string): boolean {
  return DASHBOARD_SETTABLE_KEYS.has(key) || key.startsWith("ttl:") ||
    key.startsWith("autoload:") || key.startsWith("repo_path:");
}

/** A setting as the page gets it: of a key, token or password only that one is saved. */
export function settingForPage(key: string, value: string): string {
  const name = key.split(":", 1)[0];   // behind the colon stands the name of a project
  if (!value || name.endsWith("max_tokens")) return value;
  if (REDACT_PATTERNS.some((pattern) => pattern.test(name))) return "saved";
  return WEB_ADDRESS_SETTINGS.includes(key) ? redactUrl(value) : value;
}

/** http(s) with nothing in it that redactUrl would hide: the page shows a saved address, and a hidden part could not be saved again. */
function isWebAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Validate settings that later enter tool descriptions, paths, requests, or numeric limits. */
export function isDashboardSettingValueAllowed(key: string, value: string): boolean {
  if (value.length > 4096 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return false;
  if (key === "default_context_depth") return ["quick", "standard", "deep"].includes(value);
  if (key === "dashboard_theme") return ["dark", "midnight", "purple"].includes(value);
  if (key === "PRISM_STORAGE") return ["auto", "local", "supabase"].includes(value);
  if (key === "text_provider") return ["gemini", "openai", "anthropic"].includes(value);
  if (PROVIDER_KEYS.includes(key)) return /^[\x21-\x7e]*$/.test(value);
  if (WEB_ADDRESS_SETTINGS.includes(key)) return value === "" || isWebAddress(value);
  if (key === "max_tokens") return /^\d+$/.test(value) && Number(value) <= 100_000;
  if (["auto_capture", "hivemind_enabled", "task_router_enabled", "otel_enabled"].includes(key)) {
    return value === "true" || value === "false";
  }
  if (key === "PRISM_DARK_FACTORY_ENABLED" || key === "PRISM_ACTR_ENABLED") return value === "true" || value === "false";
  if (key === "agent_name") return value.length <= 80 && !/[<>]/.test(value);
  if (key === "default_role") return /^[a-zA-Z0-9._:-]{0,64}$/.test(value);
  if (key === "autoload_projects") {
    const projects = value.split(",").map((project) => project.trim()).filter(Boolean);
    return projects.length <= 20 && projects.every((project) => /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(project));
  }
  return true;
}
