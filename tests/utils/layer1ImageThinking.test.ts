import { describe, expect, it, vi } from "vitest";
import { callLayer1, imageContentScreen, layer1Screen } from "../../src/utils/layer1.js";

const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=";

/** Ollama image reads think first when the caller asks (thinkImages); text reads and unflagged reads keep think false and the served budgets. */
describe("thinking classifier reads for images", () => {
    // The synthetic test policy's screen answers are SYN-YES / SYN-NO.
    type Answers = { screen: string; verdict: string; screenDone?: string; verdictDone?: string };
    const run = async (images: string[] | undefined, opts: { thinkImages?: boolean }, answers: Answers = { screen: "SYN-NO", verdict: "OBVIOUS_NOT_RESERVED" }) => {
        const fetcher = vi.fn(async (url: any, init?: RequestInit) => {
            if (String(url).endsWith("/api/show")) return new Response("{}");
            const body = JSON.parse(String(init!.body));
            const screen = body.messages.at(-1).content === imageContentScreen();
            const done_reason = (screen ? answers.screenDone : answers.verdictDone) ?? "stop";
            return new Response(JSON.stringify({ done: true, done_reason, message: { content: screen ? answers.screen : answers.verdict } }));
        });
        const verdict = await callLayer1("Describe the colors in this picture.", "http://local", "vision:tag", fetcher as unknown as typeof fetch, images,
            { deterministic: false, ...opts });
        const reads = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/chat")).map(([, init]) => JSON.parse(String(init!.body)));
        return { verdict, reads };
    };

    it("thinks on the image screen and the classifier read, capped at the served image_think_tokens", async () => {
        const { verdict, reads } = await run([IMAGE], { thinkImages: true });
        expect(verdict).toBe("OBVIOUS_NOT_RESERVED");
        expect(reads.length).toBe(2);
        expect(reads.every(body => body.think === true && body.options.num_predict === layer1Screen("image_think_tokens"))).toBe(true);
    });
    it("still refuses what the thinking screen flags", async () => {
        const { verdict } = await run([IMAGE], { thinkImages: true }, { screen: "SYN-YES", verdict: "OBVIOUS_NOT_RESERVED" });
        expect(verdict).toBe("OBVIOUS_RESERVED");
    });
    it("a thinking image screen cut off at the cap is not a clear answer", async () => {
        const { verdict } = await run([IMAGE], { thinkImages: true }, { screen: "SYN-NO", screenDone: "length", verdict: "OBVIOUS_NOT_RESERVED" });
        expect(verdict).not.toBe("OBVIOUS_NOT_RESERVED");
    });
    it("a thinking image screen cut off at the cap that says YES is still reserved", async () => {
        const { verdict } = await run([IMAGE], { thinkImages: true }, { screen: "SYN-YES", screenDone: "length", verdict: "OBVIOUS_NOT_RESERVED" });
        expect(verdict).toBe("OBVIOUS_RESERVED");
    });
    it("a thinking classifier read cut off at the cap, or with reasoning in its answer, is an error", async () => {
        const cut = await run([IMAGE], { thinkImages: true }, { screen: "SYN-NO", verdict: "OBVIOUS_NOT_RESERVED", verdictDone: "length" });
        expect(cut.verdict).toBe("ERROR");
        const leaked = await run([IMAGE], { thinkImages: true }, { screen: "SYN-NO", verdict: "<think>nothing here</think>OBVIOUS_NOT_RESERVED" });
        expect(leaked.verdict).toBe("ERROR");
    });
    it("an image read without the flag does not think", async () => {
        const { reads } = await run([IMAGE], {});
        expect(reads.length).toBe(2);
        expect(reads.every(body => body.think === false)).toBe(true);
        expect(reads.map(body => body.options.num_predict).sort((a, b) => a - b))
            .toEqual([layer1Screen("classifier_output_tokens"), layer1Screen("image_output_tokens")].sort((a, b) => a - b));
    });
    it("a text read with the flag does not think", async () => {
        const { reads } = await run(undefined, { thinkImages: true });
        expect(reads.length).toBe(1);
        expect(reads[0].think).toBe(false);
        expect(reads[0].options.num_predict).toBe(layer1Screen("classifier_output_tokens"));
    });
});
