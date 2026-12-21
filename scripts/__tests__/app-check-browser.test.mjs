// Run after npm run build with Chrome or Edge installed and a clean Prism home.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { APP_CHECK_TOOL } from "../../dist/tools/appCheckDefinitions.js";
import { appCheckHandler } from "../../dist/tools/appCheckHandler.js";

test("the documented mobile FAQ interaction fails under a cover and passes after moving it", async (t) => {
  let covered = true;
  const server = createServer((req, res) => {
    if (req.url !== "/help") return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <button onclick="document.querySelector('h1').hidden=false">Show FAQ</button>
      <h1 hidden>FAQ</h1>
      <aside style="position:fixed;left:0;right:0;top:${covered ? 0 : 120}px;height:60px;background:white">Help</aside>`);
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const spec = JSON.parse(APP_CHECK_TOOL.description.match(/Example spec: (\{.*?\}) config:/)[1]);
  const handle = appCheckHandler();
  const run = async (args) => {
    const response = await handle(args);
    assert.ok(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text);
  };
  const first = await run({ origin, start: "/help", config: "M390", spec });
  assert.equal(first.category, "tap_intercepted");
  assert.equal(first.transition_occurred, false);
  covered = false;
  const replay = await run({ compare_to: first.run_id });
  assert.equal(replay.test_id, first.test_id);
  assert.equal(replay.transition_occurred, true);
  assert.equal(replay.repair_verdict, "passed_frozen_test");
});
