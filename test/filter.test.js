import assert from "node:assert/strict";
import { test } from "node:test";
import { FilterError, matches, parseFilter, rejectUnknown } from "../src/filter.js";

test("parseFilter defaults", () => {
  assert.deepEqual(parseFilter(), {
    after: 0,
    before: Number.POSITIVE_INFINITY,
    levelMin: null,
    include: null,
    exclude: null,
    source: null,
    until: null,
    limit: 100,
    stale: false,
    hasCursor: false,
  });
});

test("parseFilter starts over when `after` comes from before a restart", () => {
  assert.equal(parseFilter({ after: 5 }, 5).after, 5);
  const { after, stale } = parseFilter({ after: 6 }, 5);
  assert.deepEqual({ after, stale }, { after: 0, stale: true });
});

test("parseFilter accepts the level names and the regex flag other tools use", () => {
  assert.equal(parseFilter({ level_min: "WARNING" }).levelMin, "warn");
  assert.throws(() => parseFilter({ level_min: "loud" }), /level_min must be one of/);
  assert.ok(parseFilter({ include: "(?i)fail" }).include.test("FAILED"));
  assert.throws(
    () => parseFilter({ include: "(a" }),
    /regular expression \(Unterminated group\): \(a/,
  );
});

test("parseFilter accepts strings (HTTP) and numbers (MCP)", () => {
  const fromHttp = parseFilter({ after: "12", limit: "5", level_min: "warn", include: "foo" });
  const fromMcp = parseFilter({ after: 12, limit: 5, level_min: "warn", include: "foo" });
  assert.equal(fromHttp.after, 12);
  assert.equal(fromMcp.after, 12);
  assert.equal(fromHttp.limit, 5);
  assert.equal(fromHttp.include.flags, "i");
  assert.equal(fromHttp.include.source, fromMcp.include.source);
});

test("parseFilter caps limit and rejects bad input", () => {
  assert.equal(parseFilter({ limit: 99999 }).limit, 1000);
  assert.equal(parseFilter({ limit: 0 }).limit, 100);
  assert.throws(() => parseFilter({ level_min: "loud" }), FilterError);
  assert.throws(() => parseFilter({ include: "(" }), FilterError);
  assert.throws(() => parseFilter({ after: -1 }), FilterError);
  assert.throws(() => parseFilter({ after: "abc" }), FilterError);
});

test("matches applies level threshold, source, include and exclude", () => {
  const entry = { seq: 1, level: "warn", source: "api", text: "GET /health 200" };
  assert.equal(matches(entry, parseFilter({ level_min: "warn" })), true);
  assert.equal(matches(entry, parseFilter({ level_min: "error" })), false);
  assert.equal(matches(entry, parseFilter({ source: "API" })), true);
  assert.equal(matches(entry, parseFilter({ source: "web" })), false);
  assert.equal(matches(entry, parseFilter({ include: "health" })), true);
  assert.equal(matches(entry, parseFilter({ exclude: "health" })), false);
  assert.equal(matches({ ...entry, source: undefined }, parseFilter({ source: "api" })), false);
});

test("include, exclude and until see metadata as well as text", () => {
  const entry = { seq: 1, level: "info", text: "request failed", meta: { code: "ECONNREFUSED" } };
  assert.equal(matches(entry, parseFilter({ include: "econnrefused" })), true);
  assert.equal(matches(entry, parseFilter({ exclude: "econnrefused" })), false);
  assert.equal(matches(entry, parseFilter({ include: "failed$" })), true);
});

test("an until match passes include and level_min, but not source or exclude", () => {
  const done = { seq: 1, level: "info", source: "api", text: "done" };
  assert.equal(matches(done, parseFilter({ include: "step", until: "done" })), true);
  assert.equal(matches(done, parseFilter({ level_min: "error", until: "done" })), true);
  assert.equal(matches(done, parseFilter({ source: "web", until: "done" })), false);
  assert.equal(matches(done, parseFilter({ exclude: "done", until: "done" })), false);
});

test("rejectUnknown names the mistake and the accepted parameters", () => {
  assert.throws(() => rejectUnknown({ level: "error" }, ["level_min"]), {
    name: "Error",
    message: "unknown parameter: level. Accepted: level_min.",
  });
  rejectUnknown({ level_min: "error" }, ["level_min"]);
});
