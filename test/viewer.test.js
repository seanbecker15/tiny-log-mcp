/** The log viewer's state, run against just enough of a page to need no browser. */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

/** Longer than the viewer waits to draw a batch or to apply what was typed. */
const SETTLED_MS = 120;

class Node extends EventTarget {
  constructor(tag = "") {
    super();
    Object.assign(this, { tag, className: "", dataset: {}, style: { setProperty() {} } });
    Object.assign(this, { childNodes: [], attributes: {}, parent: null, hidden: false, value: "" });
  }
  get children() {
    return this.childNodes.filter((node) => node.tag);
  }
  get firstChild() {
    return this.childNodes[0];
  }
  get lastChild() {
    return this.childNodes.at(-1);
  }
  get isConnected() {
    return this.parent !== null;
  }
  get textContent() {
    return this.text ?? this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(text) {
    this.replaceChildren(text);
  }
  get classList() {
    const names = new Set(this.className.split(" "));
    const toggle = (name, on) => {
      if (on) names.add(name);
      else names.delete(name);
      this.className = [...names].join(" ");
    };
    return { toggle, contains: (name) => names.has(name) };
  }
  append(...nodes) {
    for (const node of nodes) {
      const child = node instanceof Node ? node : Object.assign(new Node(), { text: String(node) });
      child.parent = this;
      this.childNodes.push(child);
    }
  }
  replaceChildren(...nodes) {
    for (const node of this.childNodes) node.parent = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    this.parent.childNodes = this.parent.childNodes.filter((node) => node !== this);
    this.parent = null;
  }
  matches(selector) {
    return selector.startsWith(".")
      ? this.className.split(" ").includes(selector.slice(1))
      : this.tag === selector;
  }
  closest(selector) {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }
  querySelector(selector) {
    for (const child of this.children) {
      const found = child.matches(selector) ? child : child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  toggleAttribute() {}
  setCustomValidity(text) {
    this.validationMessage = text;
  }
  setPointerCapture() {}
  scrollIntoView() {}
  focus() {}
  getBoundingClientRect() {
    return { top: 0, bottom: 0, left: 0, right: 0 };
  }
  getContext() {
    return { scale() {}, fillRect() {} };
  }
}

const $ = {};
for (const id of ["log", "filter", "matches", "source", "empty", "show-all", "core", "newest"]) {
  $[id] = new Node("div");
}
for (const id of ["command", "connection", "presence", "new-test", "earlier", "more"]) {
  $[id] = new Node("div");
}
for (const id of ["actions", "erase", "confirm", "erase-what", "erase-no", "erase-yes"]) {
  $[id] = new Node("div");
}
$.actions.hidden = true;
$.core.append(new Node("canvas"), new Node("i"));
const levels = Array.from({ length: 6 }, (_, i) =>
  Object.assign(new Node("input"), { checked: i === 0 }),
);

/** @type {any} */
let feed;
const location = { hash: "", pathname: "/", port: "7710" };
const page = Object.assign(new EventTarget(), {
  innerHeight: 0,
  scrollY: 0,
  scrollTo() {},
  scrollBy() {},
  matchMedia: () => new EventTarget(),
});
Object.assign(globalThis, {
  window: page,
  location,
  history: {
    replaceState: (_state, _title, url) => {
      location.hash = url.startsWith("#") ? url : "";
    },
  },
  sessionStorage: { getItem: () => null, setItem() {} },
  document: Object.assign(new EventTarget(), {
    documentElement: new Node("html"),
    getElementById: (id) => $[id] ?? null,
    querySelector: () => new Node("header"),
    querySelectorAll: () => levels,
    createElement: (tag) => new Node(tag),
  }),
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  requestAnimationFrame: () => 1,
  ResizeObserver: class {
    observe() {}
  },
  EventSource: class extends EventTarget {
    constructor() {
      super();
      feed = this;
    }
  },
});
await import("../public/index.js");

const send = (event, data) =>
  feed.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
const at = (second) => `2026-01-01T12:00:${String(second).padStart(2, "0")}.000Z`;
const entry = (seq, text, more) => ({ seq, ts: at(seq), level: "info", text, ...more });
const replay = (entries, { oldest = entries[0]?.seq ?? 1, reads = [] } = {}) =>
  send("replay", { entries, oldest, reads });
const visible = () => $.log.children.filter((item) => !item.hidden);
const seqs = () => visible().map((item) => item.value);
/** The list handles clicks for its rows, so the event says which part was hit. */
const click = (target) => {
  const event = new Event("click", { cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  $.log.dispatchEvent(event);
};
const pinned = () => $.log.children.filter((item) => item.attributes["aria-current"]);

test("erasing while a line is pinned returns to live, with no arrow and no hash", async () => {
  replay([entry(1, "a"), entry(2, "b")]);
  click($.log.children[0].querySelector(".time"));
  assert.equal(location.hash, "#1");
  assert.equal($.newest.hidden, false);

  send("erase", {});
  assert.equal(location.hash, "");
  assert.equal($.newest.hidden, true);
  assert.equal($.empty.hidden, false);

  send("entry", { ...entry(3, "c"), oldest: 3 });
  await delay(SETTLED_MS);
  assert.deepEqual(seqs(), [3]);
  assert.equal($.newest.hidden, true);
});

test("a run of repeats shows its last time and keeps the first in the tooltip", () => {
  replay([entry(1, "poll"), entry(2, "poll"), entry(3, "poll")]);
  const [row] = visible();
  const time = row.querySelector(".time");
  assert.equal(row.querySelector(".repeats").textContent, "×3");
  assert.match(time.textContent, /:03\.000$/);
  assert.match(time.title, /first 2026-01-01 12:00:01\.000 UTC, last 2026-01-01 12:00:03\.000 UTC/);
});

test("a run that lost its start can still be pinned", async () => {
  replay([entry(1, "poll"), entry(2, "poll"), entry(3, "poll")]);
  send("entry", { ...entry(4, "poll"), oldest: 3 });
  await delay(SETTLED_MS);
  const [row] = visible();
  assert.equal(row.querySelector(".repeats").textContent, "×2");
  click(row.querySelector(".time"));
  assert.equal(location.hash, "#3");
  send("erase", {});
});

test("one click shows one source, another undoes it", () => {
  replay([
    entry(1, "a", { source: "worker-billing-reconciler" }),
    entry(2, "b", { source: "worker-billing-exporter" }),
  ]);
  click($.log.children[0].querySelector(".source"));
  assert.deepEqual(seqs(), [1]);
  assert.equal($.source.textContent, "worker-billing-reconciler");
  assert.equal($.source.hidden, false);
  assert.equal($.matches.textContent, "1 of 2");

  $.source.dispatchEvent(new Event("click"));
  assert.deepEqual(seqs(), [1, 2]);
  assert.equal($.source.hidden, true);
});

test("the page says when the server holds more than it shows", async () => {
  replay([entry(5, "a"), entry(6, "b")], { oldest: 2 });
  assert.equal($.core.dataset.older, "+3");
  $.filter.value = "a";
  $.filter.dispatchEvent(new Event("input"));
  await delay(SETTLED_MS);
  assert.equal($.matches.textContent, "1+ of 5");
  $.filter.value = "";
  $.filter.dispatchEvent(new Event("input"));
  await delay(SETTLED_MS);

  // What the server drops goes here too, so the total stays the server's.
  send("entry", { ...entry(7, "c"), oldest: 6 });
  await delay(SETTLED_MS);
  assert.deepEqual(seqs(), [6, 7]);
  assert.equal($.core.dataset.older, "");
});

test("a link to a dropped entry says so and pins nothing", () => {
  location.hash = "#3";
  replay([entry(8, "a")]);
  assert.equal($.matches.textContent, "#3 is gone");
  assert.equal(location.hash, "");
  assert.deepEqual(pinned(), []);
});

test("a partly read run is marked as such until all of it is read", async () => {
  const run = [1, 2, 3, 4].map((seq) => entry(seq, "poll"));
  replay(run, { reads: [{ client: "agent", ts: at(9), seqs: [[2, 3]] }] });
  const read = visible()[0].querySelector(".read");
  assert.equal(read.classList.contains("part"), true);
  assert.match(read.title, /^Read by agent at .*: 2 of 4$/);
  send("read", { client: "agent", ts: at(9), seqs: [[1, 4]] });
  await delay(SETTLED_MS);
  assert.equal(read.classList.contains("part"), false);
});

test("folding hides nothing from a copy", () => {
  const stack = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  replay([entry(1, stack, { level: "error", meta: { id: 1 } })]);
  const message = visible()[0].querySelector(".message");
  assert.equal(message.classList.contains("folded"), true);
  assert.equal(message.textContent, stack);
});

const press = (id) => $[id].dispatchEvent(new Event("click"));

test("New test tucks earlier lines away here, and the marker stays", async () => {
  const requests = [];
  globalThis.fetch = async (path, { method, body }) => {
    requests.push([method, path, body]);
    return { ok: true, json: async () => ({ cursor: 3 }) };
  };
  replay([entry(1, "a"), entry(2, "b", { level: "error" })]);
  assert.equal($.earlier.hidden, true);
  press("new-test");
  send("entry", { ...entry(3, "started a new test", { marker: "the user" }), oldest: 1 });
  send("entry", { ...entry(4, "c"), oldest: 1 });
  await delay(SETTLED_MS);
  assert.deepEqual(requests, [["POST", "/markers", '{"label":"started a new test"}']]);
  assert.deepEqual(seqs(), [3, 4]);
  assert.match(visible()[0].textContent, /You: started a new test$/);
  assert.equal($.earlier.hidden, false);
  assert.equal($.earlier.textContent, "Earlier: 2 lines, 1 error");

  // A filter never hides a marker, and counts only the lines of this test.
  $.filter.value = "zzz";
  $.filter.dispatchEvent(new Event("input"));
  await delay(SETTLED_MS);
  assert.deepEqual(seqs(), [3]);
  assert.equal($.matches.textContent, "0 of 1");
  assert.equal($["show-all"].hidden, false);
  press("show-all");

  press("earlier");
  assert.deepEqual(seqs(), [1, 2, 3, 4]);
  press("earlier");
  assert.deepEqual(seqs(), [3, 4]);

  location.hash = "#1";
  page.dispatchEvent(new Event("hashchange"));
  assert.deepEqual(seqs(), [1, 2, 3, 4], "a link to a tucked line shows it");
  assert.equal(pinned().length, 1);
});

test("an agent's marker does not touch the page", async () => {
  send("erase", {});
  replay([entry(5, "a"), entry(6, "after the fix", { marker: "claude-code" }), entry(7, "b")]);
  assert.deepEqual(seqs(), [5, 6, 7]);
  assert.match(visible()[1].textContent, /claude-code: after the fix$/);
  assert.equal($.earlier.hidden, true);
});

test("a restarted listener starts the page over, however much it has logged since", async () => {
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ cursor: 2 }) });
  for (const after of [[entry(1, "a")], [1, 2, 3].map((seq) => entry(seq, `new ${seq}`))]) {
    replay([entry(1, "a"), entry(2, "started a new test", { marker: "the user" })]);
    press("new-test");
    await delay(0);
    assert.deepEqual(seqs(), [2]);
    replay(after);
    assert.deepEqual(
      seqs(),
      after.map(({ seq }) => seq),
    );
  }
});

test("a page with only markers still says how to send logs", () => {
  replay([entry(1, "hello", { marker: "claude-code" })]);
  assert.equal($.empty.hidden, false);
  send("entry", { ...entry(2, "a"), oldest: 1 });
});

test("a failed press says so and changes nothing", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  replay([entry(1, "a")]);
  press("new-test");
  await delay(0);
  assert.equal($.matches.textContent, "no answer");
  assert.deepEqual(seqs(), [1]);
  press("more");
  press("erase");
  press("erase-yes");
  await delay(0);
  assert.equal($.actions.hidden, false);
  assert.match($["erase-what"].textContent, /^Nothing was erased/);
  press("more");
});

test("erasing takes two presses, and the second is not where the first was", async () => {
  const requests = [];
  globalThis.fetch = async (path, { method }) => {
    requests.push([method, path]);
    return { ok: true, json: async () => ({}) };
  };
  replay([entry(5, "a", { level: "error" }), entry(6, "b")], { oldest: 3 });
  press("more");
  assert.equal($.actions.hidden, false);
  press("erase");
  assert.match($["erase-what"].textContent, /^Erase 4 lines, 1 error for you and every agent\?/);
  assert.equal($.confirm.hidden, false);
  assert.deepEqual(requests, []);
  press("erase-no");
  assert.equal($.actions.hidden, true);

  press("more");
  assert.equal($.confirm.hidden, true, "it asks again");
  press("erase");
  press("erase-yes");
  await delay(0);
  assert.deepEqual(requests, [["DELETE", "/logs"]]);
  assert.equal($.actions.hidden, true);
});
