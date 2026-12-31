import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { parseFilter } from "../src/filter.js";
import { parseLine, runPipe } from "../src/pipe.js";
import { startServer } from "../src/server.js";
import { collector, startListener, within } from "./helpers.js";

test("parseLine understands pino / bunyan / winston NDJSON", () => {
  const plain = (entry) => JSON.parse(JSON.stringify(entry));
  const pino = parseLine(
    '{"level":50,"time":1700000000000,"pid":1,"hostname":"h","msg":"boom","reqId":"abc"}',
  );
  assert.deepEqual(plain(pino), {
    level: 50,
    text: "boom",
    ts: 1700000000000,
    meta: { reqId: "abc" },
  });
  const winston = parseLine(
    '{"level":"warn","message":"careful","timestamp":"2026-01-01T00:00:00Z"}',
  );
  assert.deepEqual(plain(winston), {
    level: "warn",
    text: "careful",
    ts: "2026-01-01T00:00:00Z",
  });
});

test("parseLine strips ANSI, guesses a level for plain text and skips blanks", () => {
  assert.deepEqual(parseLine("\x1b[31mERROR\x1b[0m something broke"), {
    level: "error",
    text: "ERROR something broke",
  });
  assert.equal(parseLine("warn: deprecated API").level, "warn");
  assert.equal(parseLine("FATAL: out of memory").level, "fatal");
  assert.equal(parseLine("debug: tick").level, "debug");
  assert.equal(parseLine("ready in 120ms").level, "info");
  assert.equal(parseLine("{not json").level, "info");
  assert.equal(parseLine("   "), null);
  assert.equal(parseLine("[1,2]").text, "[1,2]");
});

test("parseLine keeps the final state of a progress bar and drops every escape", () => {
  assert.equal(parseLine("10%\r50%\r100%\r").text, "100%");
  const link = "\x1b]8;;http://localhost:3000\x07open\x1b]8;;\x07 \x1b[?25lnow";
  assert.equal(parseLine(link).text, "open now");
});

test("parseLine reads JSON behind a docker compose prefix, and leaves lookalikes alone", () => {
  const entry = parseLine('api-1  | {"level":"error","msg":"boom"}');
  assert.deepEqual([entry.source, entry.level, entry.text], ["api-1", "error", "boom"]);
  assert.equal(parseLine('user {"id":1}').text, 'user {"id":1}');
});

/** Runs `chunks` through the pipe; returns the echo, the requests and the stored entries. */
async function pipe(chunks, options = {}) {
  const output = collector();
  const stderr = collector();
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  await runPipe({
    url: "http://127.0.0.1:1/",
    input: Readable.from(chunks),
    output: output.stream,
    stderr: stderr.stream,
    fetchImpl,
    ...options,
  });
  const entries = requests.flatMap(({ body }) => body.entries);
  return { requests, entries, texts: entries.map((e) => e.text), output, stderr: stderr.text() };
}

test("runPipe echoes every byte unchanged", async () => {
  const bytes = Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x0d, 0x0a, 0x35, 0x25, 0x0d, 0x3f, 0x20]);
  let echoed = Buffer.alloc(0);
  const output = new Writable({
    write(chunk, _encoding, done) {
      echoed = Buffer.concat([echoed, chunk]);
      done();
    },
  });
  await pipe([bytes.subarray(0, 3), bytes.subarray(3)], { output });
  assert.deepEqual(echoed, bytes);
});

test("runPipe labels, batches and reassembles lines split across chunks", async () => {
  const { requests, texts } = await pipe(["on", "e\ntw", 'o\n{"level":30,"msg":"ok"}\nlast'], {
    source: "api",
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:1/ingest");
  assert.equal(requests[0].body.source, "api");
  assert.deepEqual(texts, ["one", "two", "ok", "last"]);
});

test("runPipe keeps each stack trace in one entry", async () => {
  const traces = {
    node: "TypeError: bad\n    at a (x.js:1:1)\n    at b (y.js:2:2)",
    python: 'Traceback (most recent call last):\n  File "a.py", line 1\n    x()\nValueError: bad',
    java: "Exception in thread\n\tat A.b(A.java:1)\nCaused by: java.io.IOException\n\tat C.d(C.java:2)",
    go: "panic: boom\ngoroutine 1 [running]:\nmain.main()\n\t/app/main.go:4 +0x1",
    object: "Error: x {\n  code: 'E1'\n}",
  };
  const { texts } = await pipe([`${Object.values(traces).join("\nnext\n")}\nnext\n`]);
  assert.deepEqual(
    texts.filter((text) => text !== "next"),
    Object.values(traces),
  );
});

test("runPipe does not fold Next.js output into one entry, and a merged failure keeps its level", async () => {
  const next = await pipe([" ✓ Ready in 1s\n GET / 200 in 5ms\n ⨯ Error: boom\n"]);
  assert.deepEqual(
    next.entries.map((e) => e.level),
    ["info", "info", "error"],
  );
  const jest = await pipe(["PASS src/a.test.ts\n    ✓ adds\n    ✕ subtracts\n"]);
  assert.deepEqual([jest.entries.length, jest.entries[0].level], [1, "error"]);
});

test("runPipe keeps logs while the listener is away and delivers them when it returns", async () => {
  const { listener, store } = await startListener();
  await listener.close();
  const input = new PassThrough();
  const output = collector();
  const stderr = collector();
  const running = runPipe({
    url: listener.url,
    input,
    output: output.stream,
    stderr: stderr.stream,
  });
  for (let i = 0; i < 5; i++) input.write(`early ${i}\n`);
  while (!stderr.text().includes("cannot reach")) await new Promise((r) => setTimeout(r, 10));
  const back = await startServer(store, { port: listener.port });
  input.end("late\n");
  await within(3000, running, "delivery");
  assert.deepEqual(
    store.read({ after: 0, limit: 10 }).entries.map((e) => e.text),
    ["early 0", "early 1", "early 2", "early 3", "early 4", "late"],
  );
  assert.equal(stderr.text().match(/cannot reach/g).length, 1);
  assert.match(stderr.text(), /reconnected/);
  await back.close();
});

test("runPipe splits large output into requests the listener accepts", async () => {
  const { listener, store } = await startListener();
  const line = `${"x".repeat(12_000)}\n`;
  const { output } = await pipe([line.repeat(600), "y".repeat(6 * 1024 * 1024), "\nend\n"], {
    url: listener.url,
    fetchImpl: fetch,
  });
  assert.ok(output.text().endsWith("end\n"));
  const { entries } = store.read({ after: 0, limit: 1000 });
  assert.equal(entries.filter((e) => e.text.startsWith("x")).length, 600);
  assert.equal(entries.at(-1).text, "end");
  await listener.close();
});

test("runPipe stops quietly when the reader of its output leaves", async () => {
  const output = new Writable({ write: (_chunk, _encoding, done) => done(new Error("EPIPE")) });
  const { texts } = await pipe(["one\n", "two\n"], { output });
  assert.equal(texts.length <= 2, true);
});

test("plain lines carry the time they were printed, not the time they were sent", async () => {
  const { store, listener } = await startListener();
  const input = new PassThrough();
  const done = runPipe({ url: listener.url, quiet: true, input });
  input.write("first\n");
  // Shorter than the pause before a batch goes out, so both lines travel in one.
  await new Promise((resolve) => setTimeout(resolve, 150));
  input.end("second\n");
  await done;
  const [first, second] = store.read(parseFilter()).entries;
  assert.ok(Date.parse(second.ts) - Date.parse(first.ts) >= 50);
  await listener.close();
});

test("pipe says how many entries it could not deliver", async () => {
  const errors = collector();
  const input = Readable.from([Buffer.from("a\nb\n")]);
  await runPipe({ url: "http://127.0.0.1:1", quiet: true, input, stderr: errors.stream });
  assert.match(errors.text(), /2 entries were never delivered/);
});

/** Runs `text` through pipe into a real listener. */
async function pipeInto({ store, listener }, chunks) {
  const errors = collector();
  const input = Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
  await runPipe({ url: listener.url, quiet: true, input, stderr: errors.stream });
  return { errors: errors.text(), page: store.read(parseFilter({ limit: 1000 })) };
}

test("a burst larger than the queue arrives whole while the listener is up", async () => {
  const target = await startListener();
  const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i}`).join("\n");
  const { errors } = await pipeInto(target, [lines]);
  assert.equal(target.store.cursor, 30_000);
  assert.equal(errors, "");
  await target.listener.close();
});

test("records with large metadata are split into requests the listener accepts", async () => {
  const target = await startListener();
  const line = `${JSON.stringify({ msg: "big", blob: "x".repeat(12_000) })}\n`;
  const { errors } = await pipeInto(target, [line.repeat(600)]);
  assert.equal(target.store.cursor, 600);
  assert.equal(errors, "");
  await target.listener.close();
});

test("a character split between chunks survives", async () => {
  const target = await startListener();
  const bytes = Buffer.from("caf\u00e9 \u2713\n");
  const { page } = await pipeInto(target, [bytes.subarray(0, 4), bytes.subarray(4)]);
  assert.equal(page.entries[0].text, "caf\u00e9 \u2713");
  await target.listener.close();
});

test("steady indented output is delivered while it is still running", async () => {
  const { store, listener } = await startListener();
  const input = new PassThrough();
  const done = runPipe({ url: listener.url, quiet: true, input });
  const timer = setInterval(() => input.write("  GET /item 200\n"), 100);
  await new Promise((resolve) => setTimeout(resolve, 1700));
  clearInterval(timer);
  assert.ok(store.cursor >= 1);
  input.end();
  await done;
  await listener.close();
});
