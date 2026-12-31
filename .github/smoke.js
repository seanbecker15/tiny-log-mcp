/**
 * Checks an installed copy of the package the way an agent and an app use it.
 * The release workflow runs it on what npm serves before the MCP Registry lists it.
 *
 *   node .github/smoke.js <package folder> <version>
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const [folder, version] = process.argv.slice(2);
const bin = join(resolve(folder), "bin", "tiny-log-mcp.js");
const start = (...args) =>
  spawn(process.execPath, [bin, ...args], {
    env: { ...process.env, TINY_LOG_PORT: "0" },
    stdio: ["pipe", "pipe", "inherit"],
  });
setTimeout(() => {
  console.error("timed out");
  process.exit(1);
}, 60_000).unref();

const session = start();
const waiting = new Map();
createInterface({ input: session.stdout }).on("line", (line) => {
  const message = JSON.parse(line);
  waiting.get(message.id)?.(message);
});
function request(method, params) {
  const id = waiting.size + 1;
  session.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((done) => waiting.set(id, done));
}
async function call(name, args = {}) {
  const { result } = await request("tools/call", { name, arguments: args });
  assert.ok(!result.isError, result.content[0].text);
  return result.content[0].text;
}

const { result } = await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke", version },
});
assert.equal(result.serverInfo.version, version);

const [, url] = /listening at (\S+)/.exec(await call("listen"));
const waited = call("await_logs", { until: "build done", timeout_ms: 20_000 });
const pipe = start("pipe", "--source", "api", "--url", url);
pipe.stdin.end("starting\nERROR boom\nbuild done\n");
assert.deepEqual(await once(pipe, "exit"), [0, null]);
assert.match(await waited, /build done/);
const errors = await call("read_logs", { level_min: "error" });
assert.match(errors, /ERROR api .*boom/);
assert.doesNotMatch(errors, /starting/);

for (const path of ["/", "/activity", "/client.js"]) {
  assert.equal((await fetch(url + path)).status, 200, path);
}
const headers = { origin: "http://evil.example" };
assert.equal((await fetch(`${url}/logs`, { headers })).status, 403);

session.stdin.end();
assert.deepEqual(await once(session, "exit"), [0, null]);
console.log(`tiny-log-mcp ${version} works`);
