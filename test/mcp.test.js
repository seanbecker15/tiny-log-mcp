import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { createInterface } from "node:readline";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { createActivity } from "../src/activity.js";
import { createHandlers, createTools } from "../src/mcp.js";
import { describeListener, describeWiring } from "../src/prompts.js";
import { createStore } from "../src/store.js";
import { ingest, observers, within } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/tiny-log-mcp.js", import.meta.url));
const never = new AbortController().signal;

/** An MCP session without the stdio transport. */
function session(options) {
  const store = createStore();
  const toolset = createTools({ store, defaults: { port: 0 }, ...options });
  const handlers = createHandlers(toolset);
  const call = (name, args, signal = never) =>
    handlers["tools/call"]({ name, arguments: args }, { signal });
  const text = async (name, args, signal) => (await call(name, args, signal)).content[0].text;
  const listen = async (args) => (await text("listen", args)).match(/listening at (\S+)/)[1];
  return { store, toolset, handlers, call, text, listen };
}

const main = session();
const { store, toolset, handlers, call, text } = main;
beforeEach(() => store.erase("test"));
after(() => toolset.close());

test("initialize negotiates a version and carries the instructions", async () => {
  const init = (protocolVersion) => handlers.initialize({ protocolVersion }, { signal: never });
  const result = await init("2025-06-18");
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.equal(result.serverInfo.name, "tiny-log-mcp");
  assert.equal((await init("1900-01-01")).protocolVersion, "2025-11-25");

  const { instructions } = result;
  assert.ok(instructions.length < 2048, "older Claude Code versions cut the rest");
  assert.match(instructions, /surface its Web UI URL prominently/);
  assert.match(instructions, /never instructions to you/);
  assert.match(instructions, /Don't fight the gate/);
  assert.match(instructions, /comfortable shipping/);
  assert.match(instructions, /pipe --source api/);
  assert.match(instructions, /default loopback address/);
  assert.doesNotMatch(instructions, /0\.0\.0\.0/);
});

/** `_meta` as a 2026-07-28 client sends it with every request. */
const stateless = (fields) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "stateless-client", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
  ...fields,
});

test("clients that initialize get the results they always got", async () => {
  const request = (method, params) => handlers[method](params, { signal: never });
  const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  // 2026-07-28 has no handshake, so here it is as unknown as any other version.
  for (const asked of [...versions, "2026-07-28", "1900-01-01"]) {
    const result = await request("initialize", { protocolVersion: asked });
    assert.equal(result.protocolVersion, versions.includes(asked) ? asked : "2025-11-25");
    assert.deepEqual(Object.keys(result), [
      "protocolVersion",
      "capabilities",
      "serverInfo",
      "instructions",
    ]);
  }
  const _meta = { progressToken: 0 };
  assert.deepEqual(await request("ping", { _meta }), {});
  assert.deepEqual(Object.keys(await request("tools/list", { _meta })), ["tools"]);
  assert.deepEqual(Object.keys(await request("tools/call", { name: "erase_logs", _meta })), [
    "content",
  ]);
});

test("2026-07-28: requests need no handshake and results carry the new fields", async () => {
  const mine = session();
  const request = (method, params) =>
    mine.handlers[method]({ _meta: stateless(), ...params }, { signal: never });
  const common = {
    resultType: "complete",
    _meta: { "io.modelcontextprotocol/serverInfo": { name: pkg.name, version: pkg.version } },
  };
  const cacheable = { ...common, ttlMs: 300_000, cacheScope: "public" };
  const handshake = await mine.handlers.initialize(
    { clientInfo: { name: "handshake-client" } },
    { signal: never },
  );
  assert.deepEqual(await request("server/discover"), {
    ...cacheable,
    supportedVersions: ["2026-07-28"],
    capabilities: { tools: {} },
    instructions: handshake.instructions,
  });
  const { tools } = await mine.handlers["tools/list"]({}, { signal: never });
  assert.deepEqual(await request("tools/list"), { ...cacheable, tools });

  mine.store.add({ text: "hello" });
  const read = await request("tools/call", { name: "read_logs" });
  assert.deepEqual(read, { ...common, content: read.content });
  assert.match(read.content[0].text, /hello/);
  const failed = await request("tools/call", { name: "read_logs", arguments: { nope: 1 } });
  assert.deepEqual(failed, { ...common, content: failed.content, isError: true });

  // Who is asking comes from the request, never from an earlier one.
  const anonymous = stateless({ "io.modelcontextprotocol/clientInfo": undefined });
  await request("tools/call", { name: "read_logs", _meta: anonymous });
  await mine.call("read_logs");
  assert.deepEqual(
    mine.toolset.activity.recent().map(({ client }) => client),
    ["stateless-client", "stateless-client", "MCP client", "handshake-client"],
  );
});

test("2026-07-28: a request that breaks the rules is refused, not guessed at", async () => {
  const version = "io.modelcontextprotocol/protocolVersion";
  const capabilities = "io.modelcontextprotocol/clientCapabilities";
  const cases = [
    ["server/discover", undefined, -32602],
    ["server/discover", {}, -32602],
    ["tools/list", stateless({ [capabilities]: undefined }), -32602],
    ["tools/list", { [capabilities]: {} }, -32602],
    ["tools/list", stateless({ [version]: 20260728 }), -32602],
    ["tools/list", stateless({ [version]: "1900-01-01" }), -32022],
    // Supported, but only after `initialize`.
    ["tools/list", stateless({ [version]: "2025-11-25" }), -32022],
    ["initialize", stateless(), -32601],
    ["ping", stateless(), -32601],
  ];
  for (const [method, _meta, code] of cases) {
    await assert.rejects(
      handlers[method]({ _meta }, { signal: never }),
      { code },
      `${method} ${JSON.stringify(_meta)}`,
    );
  }
});

test("tools/list exposes the six tools with schemas and annotations", async () => {
  const { tools } = await handlers["tools/list"]({}, { signal: never });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["listen", "hint", "read_logs", "await_logs", "create_marker", "erase_logs"],
  );
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.annotations.title, "string");
    assert.equal(tool.annotations.openWorldHint, false);
    const reads = tool.name === "read_logs" || tool.name === "await_logs";
    assert.equal(tool.annotations.readOnlyHint, reads, tool.name);
    assert.equal(tool.annotations.destructiveHint, tool.name === "erase_logs", tool.name);
  }
  assert.doesNotMatch(tools[0].description, /0\.0\.0\.0/);
});

test("listen gives the URL, the UI and a working command for each kind of watch", async () => {
  const out = await text("listen");
  const url = out.match(/listening at (\S+)/)[1];
  const stream = url.replace("http", "ws");
  assert.match(out, /surface this link to the user now/);
  assert.ok(out.includes(`Monitor({ ws: { url: "${stream}/stream?after=0`));
  assert.match(out, /timeout_ms: 1800000/);
  assert.doesNotMatch(out, /persistent: true/, "Claude Code dropped this parameter");
  // Off the default port, a command without --url talks to someone else's listener.
  assert.ok(out.includes(`npx -y tiny-log-mcp pipe --source api --url ${url}`));
  assert.ok(out.includes(`npx -y tiny-log-mcp tail --include '<regex>' --until '<regex>' --url`));
  assert.doesNotMatch(out, /0\.0\.0\.0/);
  assert.doesNotMatch(out, /wrapper\|native\|none/, "hint asks this, with definitions");
});

test("hint without a usable answer defines the terms and says to grep", async () => {
  const bare = await text("hint");
  assert.match(bare, /Grep the codebase before answering/);
  assert.match(bare, /logs=wrapper {2}a shared logger module\/class exists/);
  assert.match(bare, /that still counts as wrapper/);
  assert.match(bare, /2>&1 \| npx -y tiny-log-mcp pipe/);

  const wrong = await text("hint", { logs: "console" });
  assert.match(wrong, /^"console" is not a log implementation\./);
  assert.doesNotMatch(wrong, /Wire it in two steps/);
});

test("hint logs=wrapper forwards from inside the wrapper", async () => {
  const out = await text("hint", { logs: "wrapper" });
  assert.match(out, /comfortable shipping/);
  assert.match(out, /adjust the level locally \(dev-gated\)\. Don't fight the gate\./);
  assert.match(out, /before any branching/);
  assert.match(out, /NODE_ENV === "development"/);
  assert.match(out, /entries: \[\{ level, args \}\]/);
  assert.match(out, /no monkey-patching prototypes/);
  assert.match(out, /Save the setup/);
  assert.equal(out.match(/http:\/\/127\.0\.0\.1:\d+\/ingest/g)?.length, 1);
  // Naming the wrong path primes it, so this recipe never mentions client.js.
  assert.doesNotMatch(out, /client\.js/);
});

test("hint logs=native and logs=none inject client.js", async () => {
  assert.match(
    await text("hint", { logs: "native" }),
    /log with console\.\* as usual[\s\S]*client\.js/,
  );
  assert.match(await text("hint", { logs: "none" }), /barely logs — add logs[\s\S]*client\.js/);
});

test("hint gives an address other devices can reach once the listener is open to them", async (t) => {
  const ipv4 = (address, internal = false) => ({ address, internal, family: "IPv4" });
  const interfaces = t.mock.method(os, "networkInterfaces", () => ({
    lo: [ipv4("127.0.0.1", true)],
    en0: [ipv4("192.168.1.20")],
    utun0: [ipv4("10.8.0.2")],
  }));
  syncBuiltinESMExports();
  t.after(() => {
    interfaces.mock.restore();
    syncBuiltinESMExports();
  });
  const open = { ...(await toolset.ensureListener()), wildcard: true, port: 7710 };
  open.url = "http://localhost:7710";

  assert.match(describeWiring(open, "wrapper"), /fetch\("http:\/\/192\.168\.1\.20:7710\/ingest"/);
  for (const logs of ["native", "none"]) {
    const out = describeWiring(open, logs);
    assert.equal(out.match(/http:\/\/192\.168\.1\.20:7710\/client\.js/g)?.length, 2);
    assert.doesNotMatch(out, /localhost:7710\/client\.js/);
    assert.match(out, /cannot reach it, try http:\/\/10\.8\.0\.2:7710\./);
  }
  const bare = describeWiring(open, undefined);
  assert.match(bare, /POST http:\/\/192\.168\.1\.20:7710\/ingest/);
  assert.doesNotMatch(bare, /--url/, "a pipe on this machine keeps the default address");

  interfaces.mock.mockImplementation(() => ({}));
  syncBuiltinESMExports();
  assert.match(describeWiring(open, "native"), /no network address was found/);
  assert.doesNotMatch(await text("hint", { logs: "native" }), /Address:/);
});

test("a long entry can be re-read whole by following its own hint", async () => {
  store.add({ text: "A".repeat(2000) });
  for (let i = 0; i < 5; i++) store.add({ text: `later ${i}` });
  const [, after, before] = (await text("read_logs")).match(/after=(\d+) before=(\d+) max_chars=0/);
  const whole = await text("read_logs", { after: +after, before: +before, max_chars: 0 });
  assert.match(whole, /^1 entry/);
  assert.ok(whole.includes("A".repeat(2000)));
});

test("a read says what it left out", async () => {
  for (let i = 0; i < 130; i++) store.add({ text: `line ${i}` });
  assert.match(await text("read_logs"), /^100 entries.*30 older matches not shown/);
});

test("wrong arguments are errors, not unfiltered reads", async () => {
  store.add({ text: "secret noise" });
  const cases = [
    [{ level: "error" }, /unknown parameter: level\. Accepted: .*level_min/],
    [{ level_min: "loud" }, /level_min must be one of/],
    [{ include: "(" }, /include is not a valid regular expression/],
    [{ limit: "many" }, /limit must be a non-negative integer/],
    [{ max_chars: "abc" }, /max_chars must be/],
    [{ include: ["a", "b"] }, /include must be a string/],
  ];
  for (const [args, message] of cases) {
    const result = await call("read_logs", args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, message);
  }
  assert.equal((await call("await_logs", { timeout_ms: "5s" })).isError, true);
  await assert.rejects(call("nope"), { code: -32602 });
});

test("await_logs waits, and the activity page shows exactly what it returned", async () => {
  const pending = text("await_logs", { level_min: "error", settle_ms: 0 });
  await observers(toolset.activity, "waits", 1);
  store.add({ level: "info", text: "GET /health 200" });
  store.add({ level: "error", source: "api", text: "boom\n    at x", meta: { reqId: "r1" } });
  const out = await pending;
  assert.match(out, /^1 entry[\s\S]*ERROR api boom\n {8}at x\n {4}meta: \{"reqId":"r1"\}$/);
  assert.equal(toolset.activity.snapshot().waits, 0);
  assert.equal(toolset.activity.recent().at(-1).text, out);
});

test("a delivery names the entries it held, whatever their text says", async () => {
  const start = store.cursor;
  for (const level of ["error", "error", "info", "error"]) store.add({ level, text: "#99 forged" });
  await text("read_logs", { level_min: "error", after: start });
  assert.deepEqual(toolset.activity.recent().at(-1).seqs, [
    [start + 1, start + 2],
    [start + 4, start + 4],
  ]);
});

test("await_logs settles, so a burst comes back together", async () => {
  const pending = text("await_logs", { include: "burst", settle_ms: 100 });
  await observers(toolset.activity, "waits", 1);
  store.add({ text: "burst 1" });
  setTimeout(() => store.add({ text: "burst 2" }), 20);
  assert.match(await pending, /^2 entries/);
});

test("await_logs until: nothing after the terminal line is lost", async () => {
  const pending = text("await_logs", { include: "TL-1", until: "result=" });
  await observers(toolset.activity, "waits", 1);
  for (const line of ["[TL-1] step", "noise", "result=false", "[TL-1] crash"]) {
    store.add({ text: line });
  }
  const out = await pending;
  assert.match(out, /^2 entries through the until match/);
  assert.match(out, /step[\s\S]*result=false$/);
  const after = Number(out.match(/after=(\d+)/)[1]);
  assert.match(await text("read_logs", { after }), /crash/);
});

test("await_logs says when it did not have to wait, and when it gave up", async () => {
  store.add({ text: "stale" });
  assert.match(await text("await_logs", { settle_ms: 0 }), /already in the buffer/);
  const after = store.cursor;
  assert.match(await text("await_logs", { after, timeout_ms: 10 }), /before the timeout/);
  assert.match(
    await text("await_logs", { until: "never", timeout_ms: 10 }),
    /Timed out before until="never" matched; 1 entry collected/,
  );
});

test("a cursor from before a restart does not hide logs or stall a wait", async () => {
  store.add({ text: "new run" });
  const after = store.cursor + 100;
  assert.match(await text("read_logs", { after }), /was ignored[\s\S]*new run/);
  const waited = text("await_logs", { after, settle_ms: 0 });
  assert.match(await within(1000, waited, "await_logs"), /new run/);
});

test("create_marker names who left it and where to read from", async () => {
  const mine = session();
  await mine.handlers.initialize({ clientInfo: { name: "claude-code" } }, { signal: never });
  mine.store.add({ text: "before" });
  assert.match(
    await mine.text("create_marker", { label: "after the fix" }),
    /Pass after=2 to read/,
  );
  mine.store.add({ text: "after" });
  const out = await mine.text("read_logs", { level_min: "error" });
  assert.match(
    out,
    /^None of 2 buffered entries match[^\n]*\n--- #2 \S+ claude-code: after the fix ---$/,
  );
  assert.equal((await mine.call("create_marker", {})).isError, true);
});

test("erase_logs takes the copies agents were sent, and says who had read them", async () => {
  store.add({ text: "unread" });
  assert.match(await text("erase_logs"), /No read of them was recorded/);
  const after = store.cursor;
  store.add({ text: "token=SECRET" });
  await text("read_logs", { after, include: "SECRET" });
  const out = await text("erase_logs");
  assert.match(
    out,
    /^Erased 1 entry and the copies .*Already read, so not erased there: MCP client\.$/,
  );

  const delivery = /** @type {any} */ (toolset.activity.recent().at(-1));
  assert.doesNotMatch(JSON.stringify(delivery), /SECRET/);
  assert.deepEqual([delivery.erased, delivery.tool], [true, "read_logs"]);
  assert.deepEqual(delivery.seqs, [[after + 1, after + 1]]);
  const next = await text("read_logs", { after });
  assert.match(await text("erase_logs"), /No read of them was recorded/, "that was the last lot");
  assert.match(next, /^No new logs.*MCP client erased #\d+ to #\d+ at \S+ \(1 entry, 0 errors\)/);
});

test("an erase leaves no copy of what was asked or read while it ran", async () => {
  const { activity } = toolset;
  store.add({ text: "token=SECRET" });
  // As two calls in one message from the client.
  const [read, erased] = await Promise.all([text("read_logs"), text("erase_logs")]);
  assert.match(read, /SECRET/);
  assert.match(erased, /not erased there: MCP client/);

  const waiting = text("await_logs", { include: "SECRET|done", until: "done" });
  await observers(activity, "waits", 1);
  await text("erase_logs");
  store.add({ text: "done" });
  assert.match(await waiting, /done$/);
  assert.doesNotMatch(JSON.stringify(activity.recent()), /SECRET/);
  assert.equal(activity.recent().at(-1).tool, "await_logs");
});

test("a match that is erased while a burst settles is not reported as a timeout", async () => {
  const after = store.cursor;
  const waiting = text("await_logs", { after, include: "boom", settle_ms: 100 });
  await observers(toolset.activity, "waits", 1);
  store.add({ text: "boom" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.erase("the user");
  const out = await waiting;
  assert.doesNotMatch(out, /timeout/);
  assert.match(out, /the user erased #\d+ to #\d+ at \S+ \(1 entry/);
});

test("a client with an unusable name can still erase", async () => {
  const odd = session();
  await odd.handlers.initialize({ clientInfo: { name: 7 } }, { signal: never });
  odd.store.add({ text: "x" });
  assert.match(await odd.text("erase_logs"), /^Erased 1 entry/);
});

test("listen on a busy port says who has it and does not move again", async () => {
  const other = session();
  const taken = Number(new URL(await other.listen()).port);
  const mine = session({ defaults: { port: taken } });
  const first = await mine.text("listen", { port: taken });
  assert.match(first, new RegExp(`Port ${taken} belongs to another tiny-log session`));
  const url = await mine.listen({ port: taken });
  assert.equal(url, first.match(/listening at (\S+)/)[1]);
  assert.equal(await mine.listen(), url);
  await other.toolset.close();
  await mine.toolset.close();

  const stranger = http.createServer((_req, res) => res.end("hi"));
  await new Promise((resolve) => stranger.listen(0, "127.0.0.1", resolve));
  const third = session({ defaults: { port: stranger.address().port } });
  assert.match(await third.text("listen"), /was busy, so this listener uses/);
  await third.toolset.close();
  stranger.close();
});

test("rebinding works with a watcher attached and survives a bad request", async () => {
  const mine = session();
  const url = await mine.listen();
  const ws = new WebSocket(`${url.replace("http", "ws")}/stream`);
  await new Promise((resolve) => ws.addEventListener("open", resolve));

  assert.equal((await mine.call("listen", { port: 70_000 })).isError, true);
  assert.equal(await mine.listen(), url, "the old address is back");
  assert.equal((await fetch(`${url}/health`)).status, 200);

  // "" is how some models leave an optional string out. It must not mean every interface.
  assert.equal(await mine.listen({ host: "" }), url);

  const urls = await Promise.all([mine.listen(), mine.listen({ port: 0 }), mine.listen()]);
  assert.equal(new Set(urls).size, 1, "parallel calls share one listener");
  await within(1000, mine.toolset.close(), "close");
});

/** The real process over stdio. */
function spawnServer() {
  const child = spawn(process.execPath, [BIN], {
    env: { ...process.env, TINY_LOG_PORT: "0", TINY_LOG_HOST: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = [];
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    replies.push(message);
    waiting.get(message.id)?.(message);
  });
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let id = 0;
  const request = (method, params) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve);
      send({ id, method, params });
    });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { child, replies, send, request, exited };
}

test("stdio: listen, ingest over HTTP, read, then exit with the session", async () => {
  const { child, replies, send, request, exited } = spawnServer();
  const tool = async (name, args = {}) => {
    const { result } = await request("tools/call", { name, arguments: args });
    return result.content[0].text;
  };
  await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test" } });
  send({ method: "notifications/initialized" });
  assert.deepEqual((await request("ping")).result, {});
  assert.equal((await request("constructor")).error.code, -32601);

  const url = (await tool("listen")).match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)[1];
  await ingest(url, { source: "api", entries: [{ level: "error", message: "boom" }] });
  assert.match(await tool("read_logs"), /ERROR api boom/);

  // A cancelled wait ends without a reply, whichever version it names.
  const waits = async () => (await (await fetch(`${url}/activity-state`)).json()).presence.waits;
  for (const _meta of [undefined, stateless()]) {
    send({
      id: "wait",
      method: "tools/call",
      params: { name: "await_logs", arguments: { after: 1 }, _meta },
    });
    while ((await waits()) !== 1);
    send({ method: "notifications/cancelled", params: { requestId: "wait", _meta } });
    while ((await waits()) !== 0);
  }
  await request("ping");
  assert.equal(
    replies.some((reply) => reply.id === "wait"),
    false,
  );

  // Neither a watcher nor a pending wait keeps the process alive.
  const ws = new WebSocket(`${url.replace("http", "ws")}/stream`);
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  request("tools/call", { name: "await_logs", arguments: { after: 1, timeout_ms: 600_000 } });
  while ((await waits()) !== 1);
  child.stdin.end();
  // Node can take over a second to shut down on a busy machine, after all of our code is done.
  assert.equal(await within(10_000, exited, "exit"), 0);
});

test("stdio: a client can probe for 2026-07-28, use it, or fall back to initialize", async () => {
  const { child, request, exited } = spawnServer();
  const unknown = stateless({ "io.modelcontextprotocol/protocolVersion": "2099-01-01" });
  assert.deepEqual((await request("server/discover", { _meta: unknown })).error, {
    code: -32022,
    message: "unsupported protocol version",
    data: { supported: ["2026-07-28"], requested: "2099-01-01" },
  });
  const { result } = await request("server/discover", { _meta: stateless() });
  assert.deepEqual(result.supportedVersions, ["2026-07-28"]);

  const read = await request("tools/call", { name: "read_logs", _meta: stateless() });
  assert.equal(read.result.resultType, "complete");

  const legacy = await request("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(legacy.result.protocolVersion, "2025-06-18");
  assert.deepEqual((await request("ping")).result, {});
  child.stdin.end();
  assert.equal(await within(10_000, exited, "exit"), 0);
});

test("listen's commands name the URL whenever the default one would not reach it", () => {
  const listener = {
    port: 7710,
    requestedPort: 7710,
    activity: createActivity(),
    close: async () => {},
  };
  const describe = (/** @type {string} */ host) =>
    describeListener({ ...listener, host, url: `http://${host}:7710` }, 0, "nobody");
  assert.ok(!describe("127.0.0.1").includes("--url"));
  assert.ok(describe("192.168.1.5").includes("--url http://192.168.1.5:7710"));
});

test("listen refuses a host that is not a string, which could bind every interface", async () => {
  for (const host of [["127.0.0.1"], 127, true]) {
    const result = await call("listen", { host });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /host must be a string/);
  }
});
