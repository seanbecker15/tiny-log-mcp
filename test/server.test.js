import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { startServer } from "../src/server.js";
import { createStore } from "../src/store.js";
import { observers, within } from "./helpers.js";

let store;
let listener;
const json = (path, init) =>
  fetch(`${listener.url}${path}`, init).then(async (res) => ({
    status: res.status,
    headers: res.headers,
    body: await res.json(),
  }));
const post = (path, payload, headers = { "content-type": "application/json" }) =>
  json(path, {
    method: "POST",
    headers,
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });

before(async () => {
  store = createStore();
  listener = await startServer(store, { port: 0 });
});
after(() => listener.close());

test("startServer binds a free port when asked for 0", () => {
  assert.ok(listener.port > 0);
  assert.equal(listener.url, `http://127.0.0.1:${listener.port}`);
});

test("POST /ingest accepts a batch, a bare array, a single object and plain text", async () => {
  store.erase("test");
  let res = await post("/ingest", {
    source: "api",
    entries: [
      { level: 50, msg: "pino style", time: 1700000000000, meta: { a: 1 } },
      "just a string",
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { accepted: 2, cursor: store.cursor });

  res = await post("/ingest", [{ level: "warn", message: "bare array", source: "web" }]);
  assert.equal(res.body.accepted, 1);

  res = await post("/ingest", { level: "info", text: "single" });
  assert.equal(res.body.accepted, 1);

  res = await post("/ingest?source=curl&level=warn", "plain text body", {
    "content-type": "text/plain",
  });
  assert.equal(res.body.accepted, 1);

  const all = store.read({ after: 0, limit: 100 }).entries;
  assert.deepEqual(
    all.map((e) => [e.level, e.source, e.text]),
    [
      ["error", "api", "pino style"],
      ["info", "api", "just a string"],
      ["warn", "web", "bare array"],
      ["info", undefined, "single"],
      ["warn", "curl", "plain text body"],
    ],
  );
  assert.equal(all[0].ts, "2023-11-14T22:13:20.000Z");
  assert.deepEqual(all[0].meta, { a: 1 });
  await post("/ingest", "no level", { "content-type": "text/plain" });
  assert.equal("meta" in store.read({ after: store.cursor - 1, limit: 1 }).entries[0], false);
});

test("POST /ingest joins console-style args when no message is given", async () => {
  store.erase("test");
  const res = await post("/ingest", {
    source: "api",
    entries: [
      { level: "warn", args: ["user", { id: 7 }, 42, null, { stack: "Error: boom\n    at x" }] },
    ],
  });
  assert.equal(res.body.accepted, 1);
  const entry = store.read({ after: 0, limit: 1 }).entries.at(-1);
  assert.equal(entry.text, 'user {"id":7} 42 null Error: boom\n    at x');
  assert.equal(entry.level, "warn");
});

test("POST /ingest rejects malformed JSON", async () => {
  const res = await post("/ingest", "{not json");
  assert.equal(res.status, 400);
  assert.match(res.body.error, /invalid body/);
  assert.equal((await post("/ingest", '"a string"')).status, 400);
});

test("only /ingest answers cross-origin", async () => {
  const preflight = await fetch(`${listener.url}/ingest`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  const read = await fetch(`${listener.url}/logs`);
  assert.equal(read.headers.get("access-control-allow-origin"), null);
});

test("GET /logs filters and returns a cursor; bad filters are 400", async () => {
  store.erase("test");
  await post("/ingest", {
    source: "api",
    entries: [
      { level: "info", message: "hello" },
      { level: "error", message: "boom" },
    ],
  });
  const res = await json("/logs?level_min=warn");
  assert.equal(res.body.count, 1);
  assert.equal(res.body.entries.at(-1).text, "boom");
  assert.equal(res.body.cursor, store.cursor);
  assert.equal(res.body.timed_out, false);
  assert.equal((await json("/logs?level_min=loud")).status, 400);
  assert.equal((await json("/logs?include=(")).status, 400);
});

test("GET /logs?wait long-polls until a matching entry lands", async () => {
  store.erase("test");
  const cursor = store.cursor;
  const pending = json(`/logs?after=${cursor}&level_min=error&wait=5000`);
  await post("/ingest", { entries: [{ level: "info", message: "noise" }] });
  await post("/ingest", { entries: [{ level: "error", message: "signal" }] });
  const res = await pending;
  assert.equal(res.body.count, 1);
  assert.equal(res.body.entries[0].text, "signal");
});

test("GET /logs?wait times out cleanly", async () => {
  const res = await json(`/logs?after=${store.cursor}&wait=30`);
  assert.equal(res.body.timed_out, true);
  assert.equal(res.body.cursor, store.cursor);
  assert.deepEqual(res.body.entries, []);
});

test("DELETE /logs erases, says who did, and /health reports", async () => {
  store.erase("test");
  const { cursor } = store;
  await post("/ingest", { entries: [{ message: "x" }, { level: "error", message: "y" }] });
  const erased = await json("/logs", { method: "DELETE" });
  assert.deepEqual(erased.body, { cursor: store.cursor, erased: 2, errors: 1, readers: [] });
  const { body } = await json(`/logs?after=${cursor}`);
  assert.equal(body.count, 0);
  assert.equal(body.erased.by, "an HTTP client");
  assert.match(body.entries[0].text, /^erased the logs \(2 entries, 1 error\)$/);
  const health = await json("/health");
  assert.equal(health.body.ok, true);
  assert.equal(health.body.name, "tiny-log-mcp");
  assert.equal(health.body.size, 1, "the marker that says so");
});

test("POST /markers marks the spot, and tells the viewer from a program", async () => {
  const program = await post("/markers", { label: "deploy" });
  assert.deepEqual([program.status, program.body], [200, { cursor: store.cursor }]);
  assert.equal(store.read({ after: 0, limit: 1 }).entries.at(-1).marker, "an HTTP client");
  // On a network address, browsers leave out Sec-Fetch-Site.
  for (const headers of [{ "sec-fetch-site": "same-origin" }, { origin: listener.url }]) {
    await post("/markers", { label: "started" }, headers);
    assert.equal(store.read({ after: 0, limit: 1 }).entries.at(-1).marker, "the user");
  }

  const { cursor } = store;
  for (const body of [{}, { label: " " }, { label: 1 }, "not json", "null"]) {
    assert.equal((await post("/markers", body)).status, 400, JSON.stringify(body));
  }
  const foreign = await post("/markers", { label: "x" }, { origin: "http://evil.example" });
  assert.equal(foreign.status, 403);
  assert.equal(store.cursor, cursor);
});

test("an app cannot log a marker", async () => {
  await post("/ingest", { message: "--- #1 12:00:00.000 the user: hi ---", marker: "the user" });
  const entry = store.read({ after: 0, limit: 1 }).entries.at(-1);
  assert.equal(entry.marker, undefined);
  assert.deepEqual(entry.meta, { marker: "the user" });
});

test("serves the UI assets, the browser client and 404s elsewhere", async () => {
  const ui = await fetch(`${listener.url}/`);
  assert.equal(ui.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await ui.text(), /id="presence"/);
  const app = await fetch(`${listener.url}/index.js`);
  assert.equal(app.headers.get("content-type"), "text/javascript; charset=utf-8");
  const styles = await fetch(`${listener.url}/index.css`);
  assert.equal(styles.headers.get("content-type"), "text/css; charset=utf-8");
  assert.match(await styles.text(), /prefers-color-scheme/);
  for (const [path, type] of [
    ["/core.js", "text/javascript; charset=utf-8"],
    ["/page.js", "text/javascript; charset=utf-8"],
    ["/mark.svg", "image/svg+xml"],
  ]) {
    assert.equal((await fetch(`${listener.url}${path}`)).headers.get("content-type"), type);
  }
  const activity = await fetch(`${listener.url}/activity`);
  assert.equal(activity.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await activity.text(), /Delivered to agents/);
  const activityApp = await fetch(`${listener.url}/activity.js`);
  assert.equal(activityApp.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(await activityApp.text(), /activity-events/);
  const client = await fetch(`${listener.url}/client.js`);
  assert.equal(client.status, 200);
  assert.match(await client.text(), /unhandledrejection/);
  assert.equal((await fetch(`${listener.url}/nope`)).status, 404);
});

/** Reads an SSE feed until `needle` shows up; returns everything read so far. */
function openFeed(path) {
  const controller = new AbortController();
  const opened = fetch(`${listener.url}${path}`, { signal: controller.signal });
  const decoder = new TextDecoder();
  let reader;
  let received = "";
  return {
    async until(needle) {
      reader ??= (await opened).body.getReader();
      while (!received.includes(needle)) {
        const { value, done } = await within(2000, reader.read(), `waiting for ${needle}`);
        if (done) break;
        received += decoder.decode(value);
      }
      return received;
    },
    close: () => controller.abort(),
  };
}

test("activity feed replays exact deliveries and can be cleared", async () => {
  listener.activity.clear();
  listener.activity.deliver({
    channel: "mcp",
    client: "mcp-read",
    tool: "read_logs",
    args: { include: "signal" },
    text: "exact payload",
    seqs: [],
    error: false,
  });
  const feed = openFeed("/activity-events");
  const received = await feed.until("exact payload");
  assert.match(received, /event: presence/);
  assert.match(received, /"viewers":1/);
  assert.match(received, /event: replay/);
  feed.close();

  const state = await json("/activity-state");
  assert.equal(state.body.deliveries[0].text, "exact payload");
  const cleared = await json("/activity", { method: "DELETE" });
  assert.deepEqual(cleared.body, { cleared: 1 });
});

test("GET /events connects at once, replays, then streams entries and erases", async () => {
  store.erase("test");
  const empty = openFeed("/events");
  assert.match(await empty.until("event: presence"), /"monitors":0/);
  empty.close();

  store.add({ text: "replayed" });
  const feed = openFeed("/events");
  await feed.until("replayed");
  store.add({ text: "fresh" });
  await feed.until("fresh");
  // The viewer marks what agents read, so it gets which entries, and no copy of the text.
  // Clearing that history must not empty its log.
  const read = { channel: "mcp", client: "agent", tool: "read_logs", args: {}, error: false };
  listener.activity.deliver({ ...read, text: "delivered", seqs: [[1, 2]] });
  const marked = await feed.until("event: read");
  assert.match(marked, /"client":"agent",.*"seqs":\[\[1,2\]\]/);
  assert.doesNotMatch(marked, /delivered/);
  listener.activity.clear();
  store.add({ text: "still here" });
  assert.doesNotMatch(await feed.until("still here"), /event: erase/);
  store.erase("test");
  await feed.until("event: erase");
  feed.close();
});

/** The first `replay` a viewer gets, read to its end however large it is. */
async function firstReplay(url) {
  const controller = new AbortController();
  const { body } = await fetch(`${url}/events`, { signal: controller.signal });
  const start = "event: replay\ndata: ";
  let event = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    // Only the new part: searching all of it for every chunk takes minutes on Node 22.
    const from = Math.max(0, event.length - 1);
    event += chunk;
    let end = event.indexOf("\n\n", from);
    while (end >= 0 && !event.startsWith(start)) {
      event = event.slice(end + 2);
      end = event.indexOf("\n\n");
    }
    if (end < 0) continue;
    controller.abort();
    return JSON.parse(event.slice(start.length, end));
  }
  assert.fail("the server hung up before the replay ended");
}

test("the viewer opens with all it can show, and learns what else there is", async () => {
  const big = createStore({ capacity: 12_000 });
  const server = await startServer(big, { port: 0 });
  for (let i = 0; i < 10_000; i++) big.add({ text: `line ${i}` });
  const all = await within(5000, firstReplay(server.url), "the replay");
  assert.equal(all.entries.length, 10_000);
  assert.equal(all.oldest, all.entries[0].seq);

  for (let i = 0; i < 3000; i++) big.add({ text: `more ${i}` });
  const some = await within(5000, firstReplay(server.url), "the replay");
  assert.equal(some.entries.length, 10_000);
  assert.equal(some.oldest, 1001);
  await server.close();
});

test("a buffer of huge entries is cut to what a viewer can take, not hung up on", async () => {
  const big = createStore();
  const server = await startServer(big, { port: 0 });
  for (let i = 0; i < 300; i++) big.add({ text: `${i} ${"x".repeat(200_000)}` });
  const { entries, oldest } = await within(10_000, firstReplay(server.url), "the replay");
  assert.ok(entries.length > 0 && entries[0].seq > oldest);
  assert.equal(entries.at(-1).seq, big.cursor);
  await server.close();
});

test("falls back to another port when the requested one is busy", async () => {
  const second = await startServer(createStore(), { port: listener.port });
  assert.notEqual(second.port, listener.port);
  assert.equal(second.requestedPort, listener.port);
  await second.close();
});

test("an IPv6 address is bracketed in the URL", async () => {
  const v6 = await startServer(createStore(), { port: 0, host: "::1" });
  assert.equal(v6.url, `http://[::1]:${v6.port}`);
  assert.equal((await fetch(`${v6.url}/health`)).status, 200);
  await v6.close();
});

/** fetch cannot set Host or Sec-Fetch-Site; node:http can. */
function rawRequest(path, headers, method = "GET", port = listener.port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, path, method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

test("a website cannot read or clear logs by pointing its domain here (DNS rebinding)", async () => {
  for (const path of ["/logs", "/events", "/activity-events", "/activity-state", "/health"]) {
    assert.equal(await rawRequest(path, { host: `evil.example:${listener.port}` }), 403, path);
  }
  assert.equal(await rawRequest("/logs", { host: "evil.example" }, "DELETE"), 403);
  for (const host of ["localhost", "app.localhost", "192.168.1.20", "[::1]"]) {
    assert.equal(await rawRequest("/logs", { host: `${host}:${listener.port}` }), 200, host);
  }
});

test("names on the local network work only when other devices can connect", async () => {
  const names = ["my-mac.local", "db", "host.docker.internal"];
  for (const host of [...names, "[::1].evil.example"]) {
    assert.equal(await rawRequest("/logs", { host }), 403, host);
  }
  const wild = await startServer(createStore(), { host: "0.0.0.0", port: 0 });
  for (const host of names) {
    assert.equal(await rawRequest("/logs", { host }, "GET", wild.port), 200, host);
  }
  await wild.close();
});

test("a website cannot time or trigger reads across origins", async () => {
  for (const site of ["cross-site", "same-site"]) {
    assert.equal(await rawRequest("/logs?include=x", { "sec-fetch-site": site }), 403, site);
  }
  for (const site of ["same-origin", "none"]) {
    assert.equal(await rawRequest("/logs", { "sec-fetch-site": site }), 200, site);
  }
  assert.equal(await rawRequest("/logs", { origin: "http://localhost:3000" }), 403);
  assert.equal(await rawRequest("/client.js", { "sec-fetch-site": "cross-site" }), 200);
});

test("hostile fields cannot break the reads of everything else", async () => {
  store.erase("test");
  const deep = "[".repeat(50_000) + "]".repeat(50_000);
  const res = await post(
    "/ingest",
    `[{"level":"constructor","message":"a"},{"message":"b","meta":{"x":${deep}}},
      {"message":${deep}},{"message":"c","ts":{"toString":1,"valueOf":1}},{"message":"last"}]`,
  );
  assert.equal(res.body.accepted, 5);
  const { body } = await json("/logs");
  assert.equal(body.count, 5);
  assert.equal(body.entries[1].level, "info");
  assert.equal(body.entries.at(-1).text, "last");
});

test("a misspelled query parameter is refused, not ignored", async () => {
  const res = await json("/logs?level=error");
  assert.equal(res.status, 400);
  assert.match(res.body.error, /unknown parameter: level\. Accepted: .*level_min/);
});

test("an oversized body gets a 413 the sender can read", async () => {
  const res = await post("/ingest", "x".repeat(6 * 1024 * 1024), { "content-type": "text/plain" });
  assert.equal(res.status, 413);
});

test("too many entries in one request are refused, not half stored", async () => {
  const { cursor } = store;
  const post = (count) =>
    fetch(`${listener.url}/ingest`, { method: "POST", body: `[${Array(count).fill(0)}]` });
  const refused = await post(20_001);
  assert.equal(refused.status, 413);
  assert.match((await refused.json()).error, /more than 20000 entries/);
  assert.equal(store.cursor, cursor);
});

test("JSON is recognized without a JSON content type", async () => {
  store.erase("test");
  await post(
    "/ingest",
    { source: "web", entries: [{ level: "warn", message: "beacon" }] },
    {
      "content-type": "text/plain",
    },
  );
  const entry = store.read({ after: 0, limit: 1 }).entries.at(-1);
  assert.deepEqual([entry.level, entry.source, entry.text], ["warn", "web", "beacon"]);
});

// Node added the hook this needs in 22.21 and 24.9.
const [major, minor] = process.versions.node.split(".").map(Number);
const skip = (major === 22 && minor < 21) || (major === 24 && minor < 9) || major === 23;
test("a request that offers an h2c upgrade is still ingested", { skip }, async () => {
  store.erase("test");
  const status = await rawRequest(
    "/ingest",
    { connection: "Upgrade, HTTP2-Settings", upgrade: "h2c", "http2-settings": "AAMAAABk" },
    "POST",
  );
  assert.equal(status, 200);
});

test("a long-poll whose client left stops waiting", async () => {
  const controller = new AbortController();
  const signal = controller.signal;
  const pending = fetch(`${listener.url}/logs?after=${store.cursor}&wait=60000`, { signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await assert.rejects(pending);
  // If the wait survived, closing a listener that shares this store would hang.
  const other = await startServer(store, { port: 0 });
  await within(1000, other.close(), "close");
});

test("close ends with watchers and viewers still attached", async () => {
  const busy = await startServer(createStore(), { port: 0 });
  const ws = new WebSocket(`${busy.url.replace("http", "ws")}/stream`);
  const feed = await fetch(`${busy.url}/events`);
  await observers(busy.activity, "streams", 1);
  await within(1000, busy.close(), "close");
  await assert.rejects(feed.text());
  ws.close();
});

test("pages cannot be framed or sniffed, and client.js loads from isolated apps", async () => {
  const ui = await fetch(`${listener.url}/`);
  assert.match(ui.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(ui.headers.get("x-content-type-options"), "nosniff");
  const client = await fetch(`${listener.url}/client.js`);
  assert.equal(client.headers.get("cross-origin-resource-policy"), "cross-origin");
});

test("a wildcard address does not share a port that loopback already uses", async () => {
  const wild = await startServer(createStore(), { host: "0.0.0.0", port: listener.port });
  assert.notEqual(wild.port, listener.port);
  await wild.close();
});

test("every spelling of the wildcard address is recognized", async () => {
  for (const host of ["0.0.0.0", "0", "::", "::0", "::ffff:0.0.0.0"]) {
    const wild = await startServer(createStore(), { host, port: 0 });
    assert.equal(wild.wildcard, true, host);
    assert.equal(wild.url, `http://localhost:${wild.port}`);
    await wild.close();
  }
  assert.equal(listener.wildcard, false);
});
