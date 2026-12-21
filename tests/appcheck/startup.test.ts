/**
 * Prism startup must not load the browser engine: playwright-core is imported only when a
 * prism_app_check call first needs it, so starting the server and listing tools work even when it cannot load.
 */
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("playwright-core", () => { throw new Error("playwright-core loaded at server startup"); });

describe("server startup", () => {
    it("creates the server and lists prism_app_check without loading playwright-core", async () => {
        const { createServer } = await import("../../src/server.js");
        const server = createServer();
        const client = new Client({ name: "app-check-no-engine", version: "1" }, { capabilities: {} });
        const [left, right] = InMemoryTransport.createLinkedPair();
        try {
            await server.connect(right);
            await client.connect(left);
            expect((await client.listTools()).tools.filter(t => t.name === "prism_app_check")).toHaveLength(1);
        } finally { await client.close(); await server.close(); }
    });
});
