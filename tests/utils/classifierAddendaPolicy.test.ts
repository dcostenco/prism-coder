/** classifier-addenda/1: the pinned policy REPLACES the compiled table. Synthetic model ids and texts only. */
import { resetClassifierAddenda, setClassifierAddendaPin } from "../fixtures/policyTestHooks.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { callLayer1, LAYER1_PROMPT } from "../../src/utils/layer1.js";
import { omlxLayer1Fetch, omlxLayer1Options } from "../../src/utils/omlxLayer1.js";
import { activeClassifierAddenda, classifierAddendumFor, parseClassifierAddendaPolicy, registerClassifierAddenda } from "../../src/utils/classifierAddenda.js";
import type { LocalGeneration, OmlxRequest } from "../../src/utils/omlxProvider.js";

const policy = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock("../../src/utils/omlxClassifierPolicy.js", async original => ({ ...await original<typeof import("../../src/utils/omlxClassifierPolicy.js")>(), readOmlxClassifierPolicy: () => policy.text }));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const LISTED = "synthetic-listed-model", OTHER = "synthetic-other-model";
const TEXT = "Synthetic addendum: treat a display-only label as not reserved.";
const art = (edit: (a: Record<string, any>) => void = () => {}) => {
    const a: Record<string, any> = { schema: 1, evaluator: "classifier-addenda/1", addenda: { [LISTED]: TEXT } };
    edit(a);
    const bytes = JSON.stringify(a);
    return { bytes, sha: sha(bytes) };
};
const parse = (edit?: (a: Record<string, any>) => void) => { const x = art(edit); return parseClassifierAddendaPolicy(x.bytes, x.sha); };
const STANDARD_SYSTEM = LAYER1_PROMPT.slice(0, LAYER1_PROMPT.indexOf("\n\nRequest:"));

beforeEach(() => { resetClassifierAddenda(); policy.text = undefined; });
afterEach(() => { resetClassifierAddenda(); });

describe("accepting a classifier-addenda artifact", () => {
    it("accepts exactly the pinned bytes, with exact model-id keys", () => {
        const x = art();
        expect(parseClassifierAddendaPolicy(x.bytes, x.sha)).toEqual({ [LISTED]: TEXT });
        expect(parseClassifierAddendaPolicy(x.bytes, "0".repeat(64))).toBeNull();
        expect(parseClassifierAddendaPolicy(x.bytes + " ", x.sha)).toBeNull();
    });
    it("rejects an unknown field, a wrong schema or evaluator, and no entry", () => {
        expect(parse(a => { a.extra = 1; })).toBeNull();
        expect(parse(a => { a.schema = 2; })).toBeNull();
        expect(parse(a => { a.evaluator = "classifier-addenda/2"; })).toBeNull();
        expect(parse(a => { a.addenda = {}; })).toBeNull();
        expect(parse(a => { a.addenda = []; })).toBeNull();
        expect(parse(a => { delete a.addenda; a.table = { [LISTED]: TEXT }; })).toBeNull();
    });
    it("rejects a key that is not an exact model id: whitespace, wildcard-ish, control characters, empty", () => {
        for (const key of [" synthetic", "has space", "tab\there", "", "a\nb", "x".repeat(201)]) {
            expect(parse(a => { a.addenda = { [key]: TEXT }; }), JSON.stringify(key)).toBeNull();
        }
    });
    it("rejects an empty, non-string or oversized text, and too many entries", () => {
        expect(parse(a => { a.addenda = { [LISTED]: "" }; })).toBeNull();
        expect(parse(a => { a.addenda = { [LISTED]: 5 }; })).toBeNull();
        expect(parse(a => { a.addenda = { [LISTED]: "x".repeat(2_001) }; })).toBeNull();
        expect(parse(a => { a.addenda = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, "x"])); })).toBeNull();
    });
});

describe("the pinned table replaces the compiled one (default path of the adapter)", () => {
    function read(prompt: string, model: string) {
        const requests: OmlxRequest[] = [];
        const generate = vi.fn(async (request: OmlxRequest): Promise<LocalGeneration> => { requests.push(request); return { ok: true, text: "OBVIOUS_NOT_RESERVED", doneReason: "stop" }; });
        // no table argument: the adapter must use the pinned policy
        return callLayer1(prompt, "http://127.0.0.1:11434", model, omlxLayer1Fetch(generate), undefined, omlxLayer1Options()).then(verdict => ({ verdict, requests }));
    }
    it("with no policy loaded no model has an addendum (the prompt is byte-identical to the standard one)", async () => {
        expect(Object.keys(activeClassifierAddenda())).toEqual([]);
        const { requests } = await read("write a function that sorts an array", LISTED);
        expect(requests[0].messages[0].content).toBe(STANDARD_SYSTEM);
    });
    it("a loaded pinned table adds its text for exactly that model id, and no other", async () => {
        const x = art(); setClassifierAddendaPin(x.sha);
        registerClassifierAddenda(parseClassifierAddendaPolicy(x.bytes, x.sha)!, "disk", x.sha);
        const listed = await read("write a function that sorts an array", LISTED);
        expect(listed.requests[0].messages[0].content).toBe(`${STANDARD_SYSTEM}\n\n${TEXT}`);
        const other = await read("write a function that sorts an array", OTHER);
        expect(other.requests[0].messages[0].content).toBe(STANDARD_SYSTEM);
    });
    it("a request cannot supply or alter it: the key is the model id Prism chose, never request text", () => {
        const x = art(); setClassifierAddendaPin(x.sha);
        registerClassifierAddenda(parseClassifierAddendaPolicy(x.bytes, x.sha)!, "disk", x.sha);
        for (const key of [OTHER, LISTED.toUpperCase(), ` ${LISTED}`, "constructor", "__proto__", "toString"]) expect(classifierAddendumFor(key)).toBeUndefined();
        expect(classifierAddendumFor(LISTED)).toBe(TEXT);
    });
    it("an operator policy still gets no addendum", async () => {
        const x = art(); setClassifierAddendaPin(x.sha);
        registerClassifierAddenda(parseClassifierAddendaPolicy(x.bytes, x.sha)!, "disk", x.sha);
        policy.text = "Synthetic operator policy.\n";
        const { requests } = await read("write a function that sorts an array", LISTED);
        expect(JSON.stringify(requests[0].messages)).not.toContain(TEXT);
    });
});
