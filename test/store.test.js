import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { parseFilter } from "../src/filter.js";
import { createStore } from "../src/store.js";
import { safeStringify } from "../src/util.js";

const all = (overrides = {}) => parseFilter(overrides);

test("add normalizes entries and assigns monotonic seq", () => {
  const store = createStore();
  const a = store.add({ text: "hello", level: "WARNING", source: "api" });
  const b = store.add({ text: { nested: true }, level: 50 });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(a.level, "warn");
  assert.equal(b.level, "error");
  assert.equal(b.text, '{"nested":true}');
  assert.equal(b.source, undefined);
  assert.match(a.ts, /^\d{4}-\d{2}-\d{2}T/);
});

test("add keeps a client timestamp when it is valid and drops empty meta", () => {
  const store = createStore();
  const ts = "2026-01-02T03:04:05.006Z";
  const entry = store.add({ text: "x", ts, meta: {} });
  assert.equal(entry.ts, ts);
  assert.equal("meta" in entry, false);
  assert.equal(store.add({ text: "x", ts: "garbage" }).ts.length, 24);
  assert.deepEqual(store.add({ text: "x", meta: { a: 1 } }).meta, { a: 1 });
});

test("buffer is bounded by capacity", () => {
  const store = createStore({ capacity: 3 });
  for (let i = 1; i <= 5; i++) store.add({ text: `m${i}` });
  assert.equal(store.size, 3);
  assert.deepEqual(
    store.read(all()).entries.map((e) => e.text),
    ["m3", "m4", "m5"],
  );
});

test("read honors after, filter and limit, newest kept", () => {
  const store = createStore();
  store.add({ text: "one", level: "info" });
  store.add({ text: "two", level: "error" });
  store.add({ text: "three", level: "warn" });
  store.add({ text: "four", level: "error" });
  assert.deepEqual(
    store.read(all({ level_min: "warn" })).entries.map((e) => e.text),
    ["two", "three", "four"],
  );
  assert.deepEqual(
    store.read(all({ after: 2 })).entries.map((e) => e.text),
    ["three", "four"],
  );
  assert.deepEqual(
    store.read(all({ limit: 2 })).entries.map((e) => e.text),
    ["three", "four"],
  );
});

test("erase empties the buffer, leaves a marker and keeps counting", () => {
  const store = createStore();
  store.add({ text: "a", level: "error" });
  store.add({ text: "b" });
  assert.deepEqual(store.erase("agent"), { cursor: 3, erased: 2, errors: 1 });
  const [marker, ...rest] = store.read(all()).entries;
  assert.deepEqual([marker.seq, marker.marker], [3, "agent"]);
  assert.equal(marker.text, "erased the logs (2 entries, 1 error)");
  assert.deepEqual(rest, []);
  assert.equal(store.add({ text: "c" }).seq, 4);
  assert.deepEqual(createStore().erase("agent"), { cursor: 0, erased: 0, errors: 0 });
});

test("readers are told what an erase took from them", () => {
  const store = createStore();
  for (let i = 1; i <= 4; i++) store.add({ text: `m${i}`, level: i === 4 ? "error" : "info" });
  store.erase("agent");
  const behind = store.read(all({ after: 2 }));
  assert.equal(behind.evicted, 0);
  assert.equal(behind.satisfied, false);
  const { by, first, last, entries, errors } = /** @type {any} */ (behind.erased);
  assert.deepEqual([by, first, last, entries, errors], ["agent", 1, 4, 4, 1]);
  assert.equal(store.read(all()).erased?.last, 4, "without a cursor too");
  assert.equal(store.read(all({ before: 3 })).erased?.last, 4, "and when paging back");
  assert.equal(store.read(all({ after: 5 })).erased, null, "but not once it is old news");

  store.add({ text: "m6" });
  store.erase("the user");
  const both = /** @type {any} */ (store.read(all({ after: 1 })).erased);
  assert.deepEqual([both.by, both.first, both.last, both.entries], ["agent and the user", 1, 6, 5]);
});

test("erased entries are not counted as dropped by a full buffer", () => {
  const store = createStore({ capacity: 3 });
  for (let i = 1; i <= 3; i++) store.add({ text: `old ${i}` });
  store.erase("agent"); // the marker is #4
  for (let i = 5; i <= 8; i++) store.add({ text: `new ${i}` });
  const page = store.read(all({ after: 1 }));
  assert.equal(page.evicted, 2, "#4 and #5");
  assert.equal(page.erased?.entries, 3);
  assert.equal(store.read(all()).erased, null, "the buffer no longer starts at the erase");
  assert.equal(store.read(all({ after: 0 })).erased?.entries, 3, "0 is a cursor too");
});

test("many erases, and erases of markers alone, lose no count", () => {
  const store = createStore();
  store.add({ text: "a" });
  store.erase("agent");
  for (let i = 0; i < 150; i++) store.erase("agent");
  assert.equal(store.read(all({ after: 0 })).erased?.entries, 1);
  for (let i = 0; i < 150; i++) {
    store.add({ text: "b" });
    store.erase("agent");
  }
  const page = store.read(all({ after: 0 }));
  assert.deepEqual([page.erased?.entries, page.evicted], [151, 0]);
});

test("markers pass every filter and never count as a match", async () => {
  const store = createStore();
  store.add({ text: "a" });
  store.mark("  before\nthe fix ", "agent");
  store.add({ text: "b" });
  const strict = all({ level_min: "error", include: "zzz", source: "zzz", exclude: "fix" });
  const page = store.read(strict);
  assert.deepEqual(
    page.entries.map((e) => e.text),
    ["before the fix"],
  );
  assert.deepEqual([page.satisfied, page.searched, page.omitted], [false, 2, 0]);
  assert.throws(() => store.mark(" \n ", "agent"), /label/);

  // The word that ends a wait may be in a label, which is not the app saying it.
  const waiting = store.wait(all({ after: 3, until: "done" }), 1000);
  store.mark("done with the fix", "agent");
  store.add({ text: "BOOM", level: "error" });
  store.erase("the user");
  store.add({ text: "done" });
  const waited = await waiting;
  assert.equal(waited.entries.at(-1)?.text, "done");
  assert.equal(waited.erased?.errors, 1);
});

test("limit counts logs, and keeps the marker they come after", () => {
  const store = createStore();
  store.mark("test 1", "agent");
  store.add({ text: "a" });
  store.mark("test 2", "agent");
  store.add({ text: "b" });
  store.add({ text: "c" });
  const texts = (limit) => store.read(all({ limit })).entries.map((e) => e.text);
  assert.deepEqual(texts(1), ["c"]);
  assert.deepEqual(texts(2), ["test 2", "b", "c"]);
  assert.equal(store.read(all({ limit: 2 })).omitted, 1);
  for (let i = 0; i < 10; i++) store.mark(`spam ${i}`, "agent");
  assert.deepEqual(texts(1), ["c", "spam 9"], "markers cannot take the place of logs");
  assert.equal(store.read(all({ limit: 3 })).entries.length, 6, "or flood a read");
});

test("read says what limit left out and where to continue", () => {
  const store = createStore();
  for (let i = 1; i <= 5; i++) store.add({ text: `m${i}` });
  const page = store.read(all({ limit: 2 }));
  assert.equal(page.omitted, 3);
  assert.equal(page.cursor, 5);
  const older = store.read(all({ limit: 2, before: page.entries[0].seq }));
  assert.deepEqual(
    older.entries.map((e) => e.text),
    ["m2", "m3"],
  );
});

test("read reports entries the full buffer dropped after the cursor", () => {
  const store = createStore({ capacity: 3 });
  for (let i = 1; i <= 10; i++) store.add({ text: `m${i}` });
  assert.equal(store.read(all({ after: 2 })).evicted, 5);
  assert.equal(store.read(all({ after: 8 })).evicted, 0);
});

test("read stops at until, so the cursor never passes an entry it did not return", () => {
  const store = createStore();
  for (const text of ["step", "done", "crash"]) store.add({ text });
  const page = store.read(all({ until: "done" }));
  assert.deepEqual(
    page.entries.map((e) => e.text),
    ["step", "done"],
  );
  assert.equal(page.cursor, 2);
  assert.equal(page.satisfied, true);
  assert.equal(store.read(all({ after: page.cursor })).entries[0].text, "crash");
});

test("the buffer is bounded by size as well as by count", () => {
  const store = createStore();
  const megabytes = "x".repeat(5 * 1024 * 1024);
  for (let i = 0; i < 20; i++) store.add({ text: megabytes });
  assert.equal(store.size, 12);
  assert.equal(store.read(all({ after: 1 })).evicted, 7);
});

test("add accepts epoch seconds, milliseconds and nanoseconds", () => {
  const store = createStore();
  for (const ts of [1767225600, 1767225600.0, "1767225600", 1767225600000, 1767225600000000000]) {
    assert.equal(store.add({ text: "x", ts }).ts, "2026-01-01T00:00:00.000Z", String(ts));
  }
});

test("an infinite timestamp cannot hang the process", () => {
  const store = createStore();
  for (const ts of [Number.POSITIVE_INFINITY, "Infinity", "1e999", 1e300]) {
    assert.match(store.add({ text: "x", ts }).ts, /^\d{4}-/);
  }
});

test("a huge source does not stay in memory", () => {
  // Kept whole, these take 240 MB and the process dies.
  const script = `
    import { createStore } from ${JSON.stringify(import.meta.resolve("../src/store.js"))};
    const store = createStore();
    for (let i = 0; i < 60; i++) store.add({ text: "x", source: i + "s".repeat(4_000_000) });
    console.log(store.size);`;
  const args = ["--max-old-space-size=100", "--input-type=module", "-e", script];
  assert.equal(execFileSync(process.execPath, args, { encoding: "utf8" }).trim(), "60");
});

test("metadata counts for what it takes in memory, not only for its JSON", () => {
  const store = createStore();
  const list = Array.from({ length: 500_000 }, () => ({}));
  for (let i = 0; i < 10; i++) store.add({ text: `${i}`, meta: { list } });
  assert.ok(store.size < 6, `${store.size} entries kept`);
});

test("add keeps hostile fields from breaking later reads", () => {
  const store = createStore();
  assert.equal(
    store.add({ text: "x", source: "api\n#9 ERROR forged" }).source,
    "api #9 ERROR forged",
  );
  assert.equal(store.add({ text: "x", ts: { valueOf: 1, toString: 1 } }).ts.length, 24);
  const nested = JSON.parse("[".repeat(100_000) + "]".repeat(100_000));
  assert.match(String(store.add({ text: "x", meta: { nested } }).meta?.unreadable), /too deeply/);
});

test("wait resolves immediately when a match already exists", async () => {
  const store = createStore();
  store.add({ text: "ready" });
  assert.equal((await store.wait(all(), 1000)).entries[0].text, "ready");
});

test("wait ignores arrivals that do not match and catches the one that does (regression)", async () => {
  const store = createStore();
  const pending = store.wait(all({ level_min: "error" }), 1000);
  store.add({ text: "noise", level: "info" });
  store.add({ text: "more noise", level: "debug" });
  store.add({ text: "boom", level: "error" });
  const { entries } = await pending;
  assert.deepEqual(
    entries.map((e) => e.text),
    ["boom"],
  );
});

test("wait returns a batch whole, with a cursor that skips nothing (regression)", async () => {
  const store = createStore();
  const pending = store.wait(all(), 1000);
  for (const text of ["a", "b", "c"]) store.add({ text });
  const page = await pending;
  assert.equal(page.entries.length, 3);
  assert.equal(page.cursor, 3);
});

test("wait times out with whatever it has", async () => {
  const store = createStore();
  store.add({ text: "step 1" });
  const page = await store.wait(all({ until: "done" }), 30);
  assert.equal(page.satisfied, false);
  assert.equal(page.entries.length, 1);
});

test("wait for until resolves on the terminal entry, not before", async () => {
  const store = createStore();
  const pending = store.wait(all({ until: "result=true" }), 1000);
  for (const text of ["step 1", "step 2", "result=true"]) store.add({ text });
  const page = await pending;
  assert.equal(page.satisfied, true);
  assert.equal(page.entries.length, 3);
});

test("an aborted wait resolves at once and stops listening", async () => {
  const store = createStore();
  const controller = new AbortController();
  const pending = store.wait(all(), 60_000, controller.signal);
  controller.abort();
  assert.equal((await pending).satisfied, false);
});

test("multiple waiters with different filters are each satisfied", async () => {
  const store = createStore();
  const errors = store.wait(all({ level_min: "error" }), 1000);
  const api = store.wait(all({ source: "api" }), 1000);
  store.add({ text: "hello", level: "info", source: "api" });
  assert.equal((await api).entries[0].text, "hello");
  store.add({ text: "fail", level: "error", source: "web" });
  assert.equal((await errors).entries[0].text, "fail");
});

test("subscribe receives entries and erases until unsubscribed", () => {
  const store = createStore();
  const events = [];
  const stop = store.subscribe((event, payload) =>
    events.push([event, payload.text ?? payload.cursor]),
  );
  store.add({ text: "a" });
  store.erase("agent");
  stop();
  store.add({ text: "b" });
  assert.deepEqual(events, [
    ["entry", "a"],
    ["erase", 1],
    ["entry", "erased the logs (1 entry, 0 errors)"],
  ]);
});

test("safeStringify handles cycles, bigints and errors", () => {
  const obj = { n: 1n };
  obj.self = obj;
  assert.equal(safeStringify(obj), '{"n":"1","self":"[Circular]"}');
  assert.match(safeStringify(new Error("bad")), /"message":"bad"/);
  const shared = { x: 1 };
  assert.equal(safeStringify({ a: shared, b: shared }), '{"a":{"x":1},"b":{"x":1}}');
  assert.equal(safeStringify(undefined), "undefined");
});

test("paging back leaves a cursor that skips nothing", () => {
  const store = createStore();
  for (let i = 1; i <= 20; i++) store.add({ text: `m${i}` });
  const older = store.read(all({ before: 11, limit: 5 }));
  assert.equal(older.entries.at(-1).seq, 10);
  assert.equal(older.cursor, 10);
});

test("a pattern that would hang the process ends the read, a wait and a watch", async () => {
  const store = createStore();
  const slow = all({ include: "error.*timeout" });
  const waiting = store.wait({ ...slow, after: 0 }, 60_000);
  const startedAt = Date.now();
  store.add({ text: "error ".repeat(200_000) });
  await assert.rejects(waiting, /patterns took too long/);
  assert.throws(() => store.read(slow), /patterns took too long/);
  assert.ok(Date.now() - startedAt < 8000);
  assert.equal(store.read(all({ source: "api", include: "error.*timeout" })).entries.length, 0);
});

test("a pattern that is slow on short lines cannot stall the sender", async () => {
  for (const [include, text, count] of [
    ["(\\w+\\s?)+:", "a".repeat(61), 50],
    ["error.*failed.*timeout", "error failed ".repeat(153), 300],
  ]) {
    const store = createStore();
    const waiting = store.wait(all({ include, until: `${include}never` }), 60_000);
    const refused = assert.rejects(waiting, /patterns took too long/);
    const startedAt = Date.now();
    for (let i = 0; i < count; i++) store.add({ text });
    assert.ok(Date.now() - startedAt < 2000, include);
    await refused;
  }
});

test("a burst of quick lines does not end a watch", async () => {
  const store = createStore();
  const waiting = store.wait(all({ include: "order.*failed" }), 60_000);
  for (let i = 0; i < 5000; i++) store.add({ text: `GET /api/items/${i} 200` });
  store.add({ text: "order 7 failed" });
  assert.equal((await waiting).entries.length, 1);
});

test("a full buffer takes new entries quickly", () => {
  const store = createStore();
  const startedAt = Date.now();
  for (let i = 0; i < 200_000; i++) store.add({ text: "x" });
  assert.ok(Date.now() - startedAt < 3000);
  assert.equal(store.size, 10_000);
});
