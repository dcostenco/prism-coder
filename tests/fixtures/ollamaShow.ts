/** A synthetic Ollama that answers only /api/show, for tests of the thinking capability check. */
import { createServer, type Server } from "node:http";

const servers: Server[] = [];
/** The models it knows and what each reports; any other model is answered 404, as Ollama does. `during` runs before each answer. */
export async function ollamaShow(capabilities: Record<string, string[]>, during?: () => Promise<unknown>) {
    const requests: Array<{ path: string; model?: string }> = [];
    const server = createServer((req, res) => {
        let text = "";
        req.on("data", chunk => { text += chunk; });
        req.on("end", async () => {
            const model = text ? (JSON.parse(text) as { model?: string }).model : undefined;
            requests.push({ path: req.url!, model });
            await during?.();
            const known = req.url === "/api/show" && model !== undefined && Object.hasOwn(capabilities, model);
            res.writeHead(known ? 200 : 404, { "Content-Type": "application/json" });
            res.end(JSON.stringify(known ? { capabilities: capabilities[model!] } : { error: "not found" }));
        });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}
export async function closeOllamaShow() {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
}
