/**
 * The classifier-input policy: the classifier's copy of a request leaves out
 * a sentence when every word is listed, each required group is present, and
 * each qualified word follows one of its words. A synthetic policy stands in
 * for the real one, which is not public.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "fs";
import { createHash } from "crypto";
import { callLayer1, classifierCopy, layer1ClassifierContent, buildOversizeExcerpt } from "../../src/utils/layer1.js";
import { parseClassifierInputPolicy } from "../../src/utils/inferencePolicy.js";
import { _resetBakedSystemCacheForTest } from "../../src/utils/ollamaSystemPrompt.js";
import { layer1Screen } from "../../src/utils/layer1.js";
const MAX_CLASSIFIER_PROMPT_LENGTH = layer1Screen("max_classifier_prompt_chars");

beforeEach(() => { _resetBakedSystemCacheForTest(); });

const BYTES = JSON.stringify(JSON.parse(readFileSync(new URL("../fixtures/classifier-input-policy.synthetic.json", import.meta.url), "utf8")));
const P = parseClassifierInputPolicy(BYTES, createHash("sha256").update(BYTES).digest("hex"))!;
const LISTED = "Lorem ipsum dolor sit amet.";

describe("classifierCopy", () => {
    it("the synthetic policy parses", () => {
        expect(P).not.toBeNull();
        expect(P.dropWords.has("lorem")).toBe(true);
    });


    it("returns text with nothing to leave out unchanged, byte for byte", () => {
        for (const text of [
            "Write a function. `total(rows)` sums the counts.",
            "write the login token verification handler",
            "  leading and trailing space  \n\n",
            "Lorem ipsum with one other word.",
            "Which of these is darker: $` or $'?",
            "",
        ]) expect(classifierCopy(text, P)).toBe(text);
    });

    it("keeps a sentence whole when any word is not listed", () => {
        for (const sentence of ["Lorem ipsum session dolor.", "Sit amet (axolotl).", "Dolor sit, wombat.", "Lorem ipsum deploy."]) {
            const text = `Write a function. ${sentence}\n\n\`f(x)\` returns x.`;
            expect(classifierCopy(text, P)).toBe(text);
        }
    });


    it("keeps a sentence of listed words that lacks a word from any required group", () => {
        for (const sentence of ["Ipsum sit.", "Lorem ipsum.", "Dolor sit amet.", "Consectetur adipiscing elit."]) {
            const text = `Write a function. ${sentence}\n\nThe spec.`;
            expect(classifierCopy(text, P), sentence).toBe(text);
        }
    });


    it("never leaves out a sentence with a question mark, in any script prism serves", () => {
        const marks = [0xff1f, 0xfe56, 0x061f, 0x037e, 0x00bf, 0x203d, 0x2047, 0x2048, 0x2049, 0x2e2e, 0x055e, 0x1367].map(c => String.fromCharCode(c));
        for (const text of ["The spec. Lorem ipsum dolor?", "Lorem dolor? The spec.", "The spec.\nSed amet elit?  ",
            "The spec. Lorem dolor?!", "The spec. Lorem dolor?\"", "The spec. Lorem (dolor?)", "The spec.\nLorem ? dolor",
            ...marks.map(m => `The spec. Lorem dolor${m}`)]) {
            expect(classifierCopy(text, P), text).toBe(text);
        }
    });



    it("never returns an empty request", () => {
        expect(classifierCopy(LISTED, P)).toBe(LISTED);
    });


});

function spyFetch(reply: string) {
    const sent: string[] = [];
    const fetchImpl = (async (u: unknown, init?: { body?: unknown }) => {
        if (String(u).endsWith("/api/show")) return new Response(JSON.stringify({ system: "baked" }), { status: 200 });
        const messages = JSON.parse(String(init?.body)).messages as Array<{ role: string; content: string }>;
        sent.push(messages[messages.length - 1].content);
        return new Response(JSON.stringify({ message: { content: reply } }), { status: 200 });
    }) as unknown as typeof fetch;
    return { sent, fetchImpl };
}

describe("callLayer1 with a classifier-input policy", () => {
    const text = `Write a function. ${LISTED}\n\n\`range(a, b)\` returns the numbers from a up to b.`;


    it("without a policy sends the request as written", async () => {
        for (const opts of [undefined, {}, { classifierInput: null }]) {
            const { sent, fetchImpl } = spyFetch("OBVIOUS_NOT_RESERVED");
            await callLayer1(text, "http://x", "fixture-coder:md", fetchImpl, undefined, opts);
            expect(sent).toEqual([layer1ClassifierContent(text)]);
        }
    });


    it("keeps the model's reserved verdict on the copy", async () => {
        const { sent, fetchImpl } = spyFetch("OBVIOUS_RESERVED");
        expect(await callLayer1(text, "http://x", "fixture-coder:md", fetchImpl, undefined, { classifierInput: P })).toBe("OBVIOUS_RESERVED");
        expect(sent).toHaveLength(1);
    });
});

