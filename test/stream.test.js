import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { after, afterEach, before, test } from "node:test";
import { eraseLogs } from "../src/activity.js";
import { startServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { runTail } from "../src/tail.js";
import { collector, observers, within } from "./helpers.js";

let store;
let listener;
before(async () => {
  store = createStore();
  listener = await startServer(store, { port: 0 });
});
after(() => listener.close());
// A socket still closing would pass for the next test's connection.
afterEach(() => within(2000, observers(listener.activity, "streams", 0), "closing sockets"));

const wsUrl = (query) =>
  `${listener.url.replace(/^http/, "ws")}/stream?${new URLSearchParams(query)}`;

/** Opens a socket and collects frames until it closes or `count` frames arrived. */
function collect(query, count, { origin } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(query), origin ? { headers: { origin } } : undefined);
    const frames = [];
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    ws.addEventListener("open", () => {
      if (count === 0) finish({ frames, ws, opened: true });
    });
    ws.addEventListener("message", (event) => {
      frames.push(String(event.data));
      if (frames.length >= count) finish({ frames, ws, opened: true });
    });
    ws.addEventListener("close", (event) =>
      finish({ frames, ws, code: event.code, reason: event.reason, opened: false }),
    );
    ws.addEventListener("error", () => finish({ frames, ws, error: true, opened: false }));
    setTimeout(() => reject(new Error("timed out")), 5000).unref();
  });
}

test("/stream starts over when `after` comes from before a restart", async () => {
  store.add({ text: "seen after the restart" });
  const { frames, ws } = await collect(
    { after: store.cursor + 100, include: "after the restart" },
    1,
  );
  assert.match(frames[0], /seen after the restart/);
  ws.close();
});

test("/stream pushes one frame per matching entry as it arrives", async () => {
  const pending = collect({ include: "sig", level_min: "info" }, 2);
  await observers(listener.activity, "streams", 1);
  store.add({ text: "noise" });
  store.add({ text: "signal 1", level: "warn", source: "web" });
  store.add({ text: "debug sig", level: "debug" });
  store.add({ text: "signal 2", level: "error" });
  const { frames, ws } = await pending;
  assert.equal(frames.length, 2);
  assert.match(frames[0], /^#\d+ \d\d:\d\d:\d\d\.\d{3} WARN {2}web signal 1$/);
  assert.match(frames[1], /ERROR signal 2$/);
  ws.close();
});

test("/stream reports an active monitor and records the exact delivered frame", async () => {
  listener.activity.clear();
  const pending = collect({ include: "observed" }, 1);
  await observers(listener.activity, "streams", 1);
  let state = await fetch(`${listener.url}/activity-state`).then((r) => r.json());
  assert.equal(state.presence.streams, 1);
  assert.equal(state.presence.monitors, 1);

  store.add({ text: "observed payload", level: "warn", source: "web" });
  const { frames, ws } = await pending;
  state = await fetch(`${listener.url}/activity-state`).then((r) => r.json());
  assert.equal(state.deliveries.at(-1).channel, "stream");
  assert.equal(state.deliveries.at(-1).text, frames[0]);

  ws.close();
  await observers(listener.activity, "streams", 0);
  state = await fetch(`${listener.url}/activity-state`).then((r) => r.json());
  assert.equal(state.presence.streams, 0);
});

test("/stream replays from `after` and closes itself on `until`", async () => {
  store.erase("test");
  const first = store.add({ text: "step 1" });
  store.add({ text: "step 2" });
  const result = await (async () => {
    const pending = collect({ after: String(first.seq - 1), until: "done", format: "json" }, 99);
    await observers(listener.activity, "streams", 1);
    store.add({ text: "all done" });
    return pending;
  })();
  assert.equal(result.opened, false);
  assert.equal(result.code, 1000);
  assert.equal(result.reason, "until matched");
  assert.deepEqual(
    result.frames.map((f) => JSON.parse(f).text),
    ["step 1", "step 2", "all done"],
  );
});

test("/stream refuses cross-origin browsers and bad filters, allows same-origin", async () => {
  const foreign = await collect({}, 0, { origin: "http://evil.example" });
  assert.equal(foreign.opened, false);
  const same = await collect({}, 0, { origin: listener.url });
  assert.equal(same.opened, true);
  same.ws.close();
  const bad = await collect({ include: "(" }, 0);
  assert.equal(bad.opened, false);
  const notFound = await new Promise((resolve) => {
    const ws = new WebSocket(`${listener.url.replace(/^http/, "ws")}/nope`);
    ws.addEventListener("open", () => resolve("opened"));
    ws.addEventListener("error", () => resolve("refused"));
  });
  assert.equal(notFound, "refused");
});

test("/stream frames arrive intact at every WebSocket length encoding", async () => {
  store.erase("test");
  const texts = [10, 125, 126, 5000, 65_535, 65_536, 200_000].map((n) => "é".repeat(n));
  const first = store.cursor;
  for (const text of texts) store.add({ text });
  const { frames, ws } = await collect({ after: String(first), format: "json" }, texts.length);
  assert.deepEqual(
    frames.map((frame) => JSON.parse(frame).text),
    texts,
  );
  ws.close();
});

test("/stream ends on until even when include hides that line", async () => {
  const pending = collect({ include: "step", until: "finished" }, 99);
  await observers(listener.activity, "streams", 1);
  store.add({ text: "step 1" });
  store.add({ text: "finished" });
  const { frames, code } = await pending;
  assert.equal(code, 1000);
  assert.equal(frames.length, 2);
});

/** Sends a raw upgrade request and resolves with the first bytes of the answer. */
function upgrade(path, host = "localhost") {
  return new Promise((resolve) => {
    const socket = net.connect(listener.port, "127.0.0.1", () =>
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
      ),
    );
    socket.on("error", () => {});
    socket.once("data", (data) => resolve({ socket, head: data.toString() }));
  });
}

test("a malformed upgrade is refused without taking the process down", async () => {
  assert.match((await upgrade("//")).head, /^HTTP\/1\.1 4\d\d/);
  assert.match((await upgrade("/stream?levl=error")).head, /unknown parameter: levl/);
  const rebound = await upgrade("/stream", "evil.example");
  assert.match(rebound.head, /^HTTP\/1\.1 403/);
  assert.equal((await fetch(`${listener.url}/health`)).status, 200);
});

test("a client that floods or half-closes its socket is dropped", async () => {
  const flood = await upgrade("/stream");
  const closed = new Promise((resolve) => flood.socket.once("close", resolve));
  const header = Buffer.from([0x81, 0xff, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  flood.socket.write(Buffer.concat([header, Buffer.alloc(100_000)]));
  await within(1000, closed, "dropping a flood");

  const half = await upgrade("/stream");
  const ended = new Promise((resolve) => half.socket.once("close", resolve));
  half.socket.end();
  await within(1000, ended, "closing a half-open socket");
  await within(1000, observers(listener.activity, "streams", 0), "presence");
});

test("runTail prints frames and resolves when until closes the stream", async () => {
  store.erase("test");
  const output = collector();
  const pending = runTail({
    url: listener.url,
    query: { include: "TL", until: "finished" },
    output: output.stream,
  });
  await observers(listener.activity, "streams", 1);
  store.add({ text: "[TL] one" });
  store.add({ text: "other" });
  store.add({ text: "[TL] finished" });
  assert.equal(await pending, true);
  assert.match(output.text(), /^.*\[TL\] one\n.*\[TL\] finished\n$/);
});

test("runTail blames the right thing", async () => {
  const output = collector().stream;
  await assert.rejects(runTail({ url: "127.0.0.1:1", output }), /cannot connect/);
  await assert.rejects(
    runTail({ url: listener.url, query: { include: "(" }, output }),
    /include is/,
  );
  await assert.rejects(
    runTail({ url: listener.url, query: { max_chars: "x" }, output }),
    /max_chars/,
  );
  await assert.rejects(runTail({ url: "http://", output }), /not a listener URL/);
});

test("a ping larger than the protocol allows ends the connection", async () => {
  const socket = net.connect(listener.port, "127.0.0.1");
  socket.write(
    "GET /stream HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
  );
  await once(socket, "data");
  // Masked with zeros: 0x89 is a ping, 126 says that a 16-bit length follows.
  socket.write(
    Buffer.concat([Buffer.from([0x89, 0x80 | 126, 0, 200, 0, 0, 0, 0]), Buffer.alloc(200)]),
  );
  const [reply] = await within(2000, once(socket, "data"), "the close frame");
  assert.deepEqual([...reply], [0x88, 2, 1002 >> 8, 1002 & 0xff]);
  await within(2000, once(socket, "close"), "closing");
});

test("a watch whose pattern keeps being slow ends and says why", async () => {
  const pending = collect({ include: "(\\w+\\s?)+:" }, 100);
  await observers(listener.activity, "streams", 1);
  for (let i = 0; i < 20; i++) store.add({ text: "a".repeat(61) });
  const { code, reason } = await pending;
  assert.equal(code, 1008);
  assert.match(reason, /patterns took too long/);
});

test("/stream passes on markers and erases, whatever the filter", async () => {
  const pending = collect({ include: "nothing matches this", until: "fix" }, 2);
  await observers(listener.activity, "streams", 1);
  store.mark("before the fix", "agent");
  eraseLogs(store, listener.activity, "the user");
  const { frames, ws, opened } = await pending;
  assert.equal(opened, true, "a label does not end a watch");
  assert.match(frames[0], /^--- #\d+ \S+ agent: before the fix ---$/);
  assert.match(frames[1], /^--- #\d+ \S+ the user: erased the logs/);
  const last = /** @type {any} */ (listener.activity.recent().at(-1));
  assert.deepEqual([last.args, last.seqs], [{}, []], "its patterns can quote what was erased");
  ws.close();
});
