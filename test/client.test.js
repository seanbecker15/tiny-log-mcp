import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const SOURCE = await readFile(new URL("../public/client.js", import.meta.url), "utf8");
const LISTENER = "http://127.0.0.1:7710";

/**
 * Loads client.js into a stand-in for a browser page.
 * @param {{fetch?: Function, script?: object | null}} [options]
 */
function openPage({ fetch, script = { src: `${LISTENER}/client.js`, dataset: {} } } = {}) {
  const requests = [];
  const timers = [];
  const listeners = {};
  const printed = [];
  const print = (...args) => printed.push(args);
  class Node {}
  class Element extends Node {
    constructor(html) {
      super();
      this.html = html;
    }
    cloneNode() {
      return { outerHTML: this.html };
    }
  }
  const page = {
    Blob,
    Element,
    Node,
    URL,
    console: { log: print, info: print, debug: print, warn: print, error: print, assert: print },
    document: {
      currentScript: script,
      visibilityState: "visible",
      addEventListener: (type, fn) => {
        listeners[`document:${type}`] = fn;
      },
    },
    location: { pathname: "/cart", origin: "http://localhost:3000" },
    setTimeout: (fn, delay) => timers.push({ fn, delay }),
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    fetch:
      fetch ??
      (async (url, init) => {
        requests.push({ url, keepalive: init.keepalive, body: JSON.parse(init.body) });
        return { ok: true };
      }),
  };
  page.window = page;
  vm.createContext(page);
  const load = () => vm.runInContext(SOURCE, page);
  load();
  return {
    page,
    load,
    requests,
    printed,
    timers,
    listeners,
    /** Runs due timers and returns every message delivered so far, without the online notice. */
    messages() {
      for (const { fn } of timers.splice(0)) fn();
      const entries = requests.flatMap(({ body }) => body.entries);
      return entries.map((e) => e.message).filter((m) => !m.includes("page online"));
    },
    run: (code) => vm.runInContext(code, page),
  };
}

test("announces the page, and forwards console calls after printing them", () => {
  const page = openPage();
  page.page.console.warn("low stock", { sku: 7 });
  page.messages();
  const [{ url, body }] = page.requests;
  assert.equal(url, `${LISTENER}/ingest`);
  assert.equal(body.source, "web");
  assert.deepEqual(
    body.entries.map((e) => [e.level, e.message]),
    [
      ["info", "[tiny-log] page online: /cart"],
      ["warn", 'low stock {"sku":7}'],
    ],
  );
  assert.deepEqual(page.printed, [["low stock", { sku: 7 }]]);
});

test("describes values the way DevTools would, not the way JSON drops them", () => {
  const cases = {
    "console.log(undefined, null, NaN, 5n)": "undefined null NaN 5n",
    "console.log([undefined, Infinity])": '["undefined","Infinity"]',
    "console.log(function save() {}, /a+/g)": "[Function save] /a+/g",
    "const s = {x: 1}; console.log({a: s, b: s})": '{"a":{"x":1},"b":{"x":1}}',
    "const c = {}; c.self = c; console.log(c)": '{"self":"[Circular]"}',
    "console.log(new Map([['k', 1]]), new Set([2]))": '[["k",1]] [2]',
    "console.log('%s has %d items%c', 'cart', 3, 'color: red')": "cart has 3 items",
    "console.log('100% done', 1)": "100% done 1",
    "console.log(new Element('<div id=\"root\">'))": '<div id="root">',
  };
  for (const [code, expected] of Object.entries(cases)) {
    const page = openPage();
    page.run(code);
    assert.deepEqual(page.messages(), [expected], code);
  }
});

test("errors keep their cause and their inner errors", () => {
  const page = openPage();
  page.run("console.error(new Error('outer', { cause: new Error('inner') }))");
  page.run("console.error(new AggregateError([new Error('first')], 'many'))");
  const [caused, many] = page.messages();
  assert.match(caused, /^Error: outer\n[\s\S]*Caused by: Error: inner/);
  assert.match(many, /many[\s\S]*- Error: first/);
});

test("captures uncaught errors, rejections and failed resources", () => {
  const page = openPage();
  page.listeners.error({ target: page.page, message: "Script error.", filename: "", lineno: 0 });
  page.listeners.error({
    target: new page.page.Element('<img src="/x.png?token=secret&amp;w=2" alt="x">'),
  });
  page.listeners.unhandledrejection({ reason: "nope" });
  assert.deepEqual(page.messages(), [
    "Uncaught Script error.",
    'Failed to load <img src="/x.png?…" alt="x">',
    "Unhandled promise rejection: nope",
  ]);
});

test("never throws into the app, whatever it logs", () => {
  const page = openPage();
  page.run("const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); console.log(proxy)");
  page.run("console.log({ get x() { throw new Error('getter') } })");
  page.run("console.log(Object.create(null, { y: { enumerable: true, get() { throw null } } }))");
  assert.equal(page.messages().length, 3);
});

test("a burst arrives whole, in requests the listener and browser accept", () => {
  const page = openPage();
  for (let i = 0; i < 5000; i++) page.page.console.log(`${i} ${"x".repeat(500)}`);
  assert.equal(page.messages().length, 5000);
  assert.ok(page.requests.length > 1);
  for (const { keepalive, body } of page.requests) {
    assert.equal(keepalive, false, "browsers reject keepalive bodies over 64 KiB");
    assert.ok(JSON.stringify(body).length < 1_100_000);
  }
});

test("a closing page sends its newest entries in one small request and says what it lost", () => {
  const page = openPage();
  for (let i = 0; i < 1000; i++) page.page.console.log(`${i} ${"é".repeat(100)}`);
  page.listeners.pagehide();
  const [{ keepalive, body }] = page.requests;
  assert.equal(keepalive, true);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < 64 * 1024);
  assert.match(body.entries[0].message, /\d+ older entries were lost/);
  assert.match(body.entries.at(-1).message, /^999 /);

  page.page.console.log("while closing");
  page.page.document.visibilityState = "hidden";
  page.listeners["document:visibilitychange"]();
  assert.equal(page.requests[1].body.entries[0].message, "while closing");
});

test("keeps logs while the listener is down, and retries slowly", async () => {
  let up = false;
  const bodies = [];
  const page = openPage({
    fetch: async (_url, init) => {
      if (!up) throw new Error("refused");
      bodies.push(JSON.parse(init.body));
    },
  });
  page.page.console.log("early");
  page.messages();
  await new Promise(setImmediate);
  assert.equal(page.timers[0].delay, 5000);
  up = true;
  page.page.console.log("late");
  page.messages();
  assert.deepEqual(
    bodies[0].entries.map((e) => e.message),
    ["[tiny-log] page online: /cart", "early", "late"],
  );
});

test("does not feed on an app that logs its own requests", () => {
  const page = openPage();
  page.page.console.log(`POST ${LISTENER}/ingest`);
  assert.deepEqual(page.messages(), []);
});

test("loads once, and stays out of the way when it was bundled", () => {
  const page = openPage();
  page.load();
  page.page.console.log("once");
  assert.deepEqual(page.messages(), ["once"]);

  const bundled = openPage({ script: null });
  bundled.page.console.log("x");
  assert.equal(bundled.timers.length, 0);
});

test("switching tabs while the listener is down loses nothing", async () => {
  let up = false;
  const bodies = [];
  const page = openPage({
    fetch: async (_url, init) => {
      if (!up) throw new Error("refused");
      bodies.push(JSON.parse(init.body));
    },
  });
  for (let i = 0; i < 1000; i++) page.page.console.log(`${i} ${"x".repeat(100)}`);
  page.page.document.visibilityState = "hidden";
  page.listeners["document:visibilitychange"]();
  await new Promise(setImmediate);
  up = true;
  page.messages();
  const messages = bodies.flatMap(({ entries }) => entries.map((e) => e.message));
  assert.equal(messages.length, 1001);
  assert.ok(!messages.some((m) => m.includes("were lost")));
});
