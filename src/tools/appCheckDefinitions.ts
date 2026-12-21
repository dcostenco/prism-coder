import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { CONFIGS } from "../appcheck/configs.js";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "../appcheck/limits.js";
import { MAX_COUNT, MAX_DEADLINE_MS, MAX_STEPS, MAX_TEXT, ROLES } from "../appcheck/specPolicy.js";

const faqHeading = { by: "role", role: "heading", name: "FAQ" };
const EXAMPLE_SPEC = { steps: [
  { op: "goto", path: "/help" },
  { op: "check", expect: { kind: "hidden", locator: faqHeading } },
  { op: "activate", locator: { by: "role", role: "button", name: "Show FAQ" } },
  { op: "check", expect: { kind: "visible", locator: faqHeading } },
] };

const closed = (properties: Record<string, unknown>) => ({ type: 'object' as const, properties, required: Object.keys(properties), additionalProperties: false });


const nonEmptyString = { type: 'string' as const, minLength: 1, maxLength: MAX_TEXT };
const pathStr = { type: 'string' as const, pattern: '^/', maxLength: 512 };
const deadlineMs = { type: 'integer' as const, minimum: 1, maximum: MAX_DEADLINE_MS };
const countN = { type: 'integer' as const, minimum: 0, maximum: MAX_COUNT };

const locatorSchema = {
  oneOf: [
    closed({ by: { const: 'role' }, role: { enum: ROLES }, name: nonEmptyString }),
    closed({ by: { const: 'text' }, text: nonEmptyString }),
    closed({ by: { const: 'label' }, label: nonEmptyString }),
    closed({ by: { const: 'testid' }, testid: nonEmptyString })
  ]
};

const expectSchema = {
  oneOf: [
    closed({ kind: { enum: ['visible', 'hidden'] }, locator: locatorSchema }),
    closed({ kind: { const: 'path_is' }, path: pathStr }),
    closed({ kind: { const: 'text_contains' }, locator: locatorSchema, text: nonEmptyString }),
    closed({ kind: { const: 'count' }, locator: locatorSchema, n: countN })
  ]
};

const stepSchema = {
  oneOf: [
    closed({ op: { const: 'goto' }, path: pathStr }),
    closed({ op: { const: 'activate' }, locator: locatorSchema }),
    closed({ op: { const: 'check' }, expect: expectSchema }),
    closed({ op: { const: 'wait_for' }, deadline_ms: deadlineMs, locator: locatorSchema }),
    closed({ op: { const: 'wait_for' }, deadline_ms: deadlineMs, path: pathStr })
  ]
};

const specSchema = closed({ steps: { type: 'array' as const, items: stepSchema, minItems: 1, maxItems: MAX_STEPS } });
/** prism_app_check: one generic tool; checks run in an installed Chrome or Edge on this machine. */
export const APP_CHECK_TOOL: Tool = {
  name: "prism_app_check",
  description:
    "Test interactions on a local web app using mobile touch or desktop clicks in your installed Chrome or Edge browser with the option to retest after edits " +
    "and report where and why it failed. Works offline and without an account; installs nothing. It really taps and clicks, so the app may change its data. " +
    "Two call forms. (1) First run: supply origin (required), spec (required), and config (required); start is optional and must equal the first goto path in spec.steps when supplied; timeout_ms is optional. " +
    "(2) Retest after changing the app: compare_to set to the first run_id of that check (timeout_ms optional) and nothing else; it replays the same check and adds repair_verdict. " +
    "origin is an http origin on 127.0.0.1, localhost or [::1] with scheme, host and port only; start is a path. " +
    `spec is {steps:[...]} with at most ${MAX_STEPS} steps, the first being {op:"goto",path:<start>}. Steps: {op:"goto",path}, {op:"activate",locator}, ` +
    `{op:"wait_for",locator,deadline_ms} or {op:"wait_for",path,deadline_ms} (deadline_ms ≤ ${MAX_DEADLINE_MS}), {op:"check",expect}. ` +
    "expect is {kind:\"visible\"|\"hidden\",locator}, {kind:\"path_is\",path}, {kind:\"text_contains\",locator,text} or {kind:\"count\",locator,n}. " +
    "locator is {by:\"role\",role,name}, {by:\"label\",label}, {by:\"text\",text} or {by:\"testid\",testid}. " +
    `role is one of ${ROLES.join("|")}. Names, labels, texts and test ids are 1–${MAX_TEXT} characters; n is 0–${MAX_COUNT}. ` +
    "Paths are same-origin and absolute, URL-encoded, may include a ?query, never a #fragment. " +
    `Example spec: ${JSON.stringify(EXAMPLE_SPEC)} ` +
    "config: M390 emulates a 390x844 touch phone in Chromium (activate = one tap); D1280 is a 1280x800 desktop (activate = one click). Neither is a real device. " +
    "The output holds identifiers, executor versions, snapshot digests, the verdict, failure category, step indices, counts, element boxes and a short summary. " +
    "It never contains page text, element names, paths, URLs or error messages; refusal reasons stay on this machine.",
  inputSchema: {
    type: "object",
    properties: {
      origin: { type: "string", description: "Exact http origin on a loopback host, e.g. http://127.0.0.1:3000." },
      start: { type: "string", description: "An optional explicit navigation target that, when omitted on first run, defaults to the first validated goto step's path from the spec." },
      spec: specSchema,
      config: { type: "string", enum: Object.keys(CONFIGS) },
      compare_to: { type: "string", minLength: 1, description: "run_id of the first completed run of the same check; supply nothing else except timeout_ms." },
      timeout_ms: { type: "integer", minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, default: DEFAULT_TIMEOUT_MS, description: "Normally omit." },
    },
    additionalProperties: false,
    if: { required: ["compare_to"] },
    then: { properties: { origin: false, start: false, spec: false, config: false } },
    else: { required: ["origin", "spec", "config"] },
  },
  // Taps and clicks may change or delete application data, so the tool is not read-only, additive or idempotent.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};
