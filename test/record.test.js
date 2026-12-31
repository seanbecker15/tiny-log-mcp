import assert from "node:assert/strict";
import { test } from "node:test";
import { fromRecord } from "../src/record.js";

test("finds message, level and time whichever logger wrote the record", () => {
  const records = {
    pino: { level: 50, time: 1, pid: 9, hostname: "h", msg: "boom" },
    bunyan: { v: 0, level: 50, time: 1, pid: 9, hostname: "h", msg: "boom" },
    winston: { level: 50, timestamp: 1, message: "boom" },
    zap: { level: 50, ts: 1, msg: "boom" },
    structlog: { level: 50, timestamp: 1, event: "boom" },
    python: { levelname: 50, asctime: 1, message: "boom" },
    ecs: { "log.level": 50, "@timestamp": 1, message: "boom" },
    gcp: { severity: 50, time: 1, message: "boom" },
  };
  for (const [logger, record] of Object.entries(records)) {
    assert.deepEqual(
      fromRecord(record),
      { level: 50, ts: 1, text: "boom", meta: undefined },
      logger,
    );
  }
});

test("keeps every other field, merged with an explicit meta", () => {
  const { meta } = fromRecord({ message: "x", orderId: 42, meta: { reqId: "r1" } });
  assert.deepEqual(meta, { orderId: 42, reqId: "r1" });
});

test("prints a serialized error's stack as lines, not as escaped JSON", () => {
  const stack = "Error: boom\n    at x (a.js:1:1)";
  const { text, meta } = fromRecord({ msg: "failed", err: { type: "Error", stack } });
  assert.equal(text, `failed\n${stack}`);
  assert.deepEqual(meta, { err: { type: "Error" } });
  assert.equal(fromRecord({ message: stack, stack }).text, stack, "not repeated");
});

test("joins console-style args when there is no message", () => {
  const args = ["user", { id: 7 }, 42, null, { stack: "Error: boom" }];
  assert.equal(fromRecord({ level: "warn", args }).text, 'user {"id":7} 42 null Error: boom');
});

test("a record without a message is shown whole", () => {
  assert.equal(fromRecord({ tick: 1 }).text, '{"tick":1}');
});

test("never throws a field away", () => {
  const fields = { args: [1, 2], stack: ["at a"], exc_info: true, meta: "abc" };
  assert.deepEqual(fromRecord({ message: "x", ...fields }).meta, fields);
});
