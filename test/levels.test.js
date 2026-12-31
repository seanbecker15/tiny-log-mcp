import assert from "node:assert/strict";
import { test } from "node:test";
import { guessLevel, LEVELS, levelRank, normalizeLevel } from "../src/levels.js";

test("normalizeLevel maps names from common loggers", () => {
  const cases = {
    ERROR: "error",
    Warning: "warn",
    log: "info",
    CRITICAL: "fatal",
    verbose: "trace",
    silly: "trace",
    notice: "info",
    http: "debug",
    emerg: "fatal",
    "": "info",
    nonsense: "info",
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(normalizeLevel(input), expected, `"${input}"`);
  }
});

test("normalizeLevel maps pino/bunyan numerics and syslog severities", () => {
  assert.equal(normalizeLevel(10), "trace");
  assert.equal(normalizeLevel(20), "debug");
  assert.equal(normalizeLevel(30), "info");
  assert.equal(normalizeLevel(40), "warn");
  assert.equal(normalizeLevel(50), "error");
  assert.equal(normalizeLevel(60), "fatal");
  assert.equal(normalizeLevel(35), "info");
  assert.equal(normalizeLevel("50"), "error");
  assert.equal(normalizeLevel(0), "fatal");
  assert.equal(normalizeLevel(3), "error");
  assert.equal(normalizeLevel(4), "warn");
  assert.equal(normalizeLevel(6), "info");
  assert.equal(normalizeLevel(7), "debug");
});

test("normalizeLevel tolerates junk", () => {
  assert.equal(normalizeLevel(undefined), "info");
  assert.equal(normalizeLevel(null), "info");
  assert.equal(normalizeLevel({}), "info");
  assert.equal(normalizeLevel(Number.NaN), "info");
  for (const name of ["constructor", "__proto__", "toString"]) {
    assert.equal(normalizeLevel(name), "info", name);
  }
});

test("levelRank orders LEVELS", () => {
  const ranks = LEVELS.map(levelRank);
  assert.deepEqual(ranks, [0, 1, 2, 3, 4, 5]);
  assert.equal(levelRank("bogus"), levelRank("info"));
});

/** Output of real tools, with the level a reader would give each line. */
const LINES = [
  ["Found 0 errors. Watching for file changes.", "info"],
  ["[12:00:01 PM] Found 2 errors. Watching for file changes.", "error"],
  ["webpack 5.99.0 compiled with 0 errors and 2 warnings in 812 ms", "warn"],
  ["webpack compiled successfully with no errors", "info"],
  ["Tests:       12 passed, 0 failed, 12 total", "info"],
  ["Tests:       1 failed, 11 passed, 12 total", "error"],
  ["0 warnings", "info"],
  ["GET /errors 200 in 12ms", "info"],
  ["GET /api/error-codes 200 in 3ms", "info"],
  ["GET /api/items 500 in 32ms", "error"],
  ["GET /missing 404 in 4ms", "warn"],
  ['INFO:     127.0.0.1:5000 - "GET /failed-jobs HTTP/1.1" 200 OK', "info"],
  ['INFO:     127.0.0.1:5000 - "GET /x HTTP/1.1" 500 Internal Server Error', "error"],
  ["INFO  registering error handler", "info"],
  ["INFO: retry after failed attempt succeeded", "info"],
  ["[info] Error reporting enabled", "info"],
  ["DEBUG error cache primed", "debug"],
  ["WARN  request failed, retrying", "warn"],
  ["warning: unused variable: `err`", "warn"],
  ["compiled src/ErrorBoundary.tsx in 40ms", "info"],
  ["  ✓ src/errors.test.ts (4 tests) 12ms", "info"],
  ["  ✓ handles failed login", "info"],
  ["(node:1) DeprecationWarning: The `util._extend` API is deprecated.", "warn"],
  ["(node:1) ExperimentalWarning: SQLite is an experimental feature", "warn"],
  ["ResizeObserverWarning: loop", "warn"],
  [" FAIL  src/cart.test.ts > totals", "error"],
  ["FAIL\tgithub.com/acme/api\t0.012s", "error"],
  ["--- FAIL: TestCart (0.00s)", "error"],
  ["    ✕ adds items (5 ms)", "error"],
  ["  × adds items 5ms", "error"],
  ["test cart::adds ... FAILED", "error"],
  ["src/a.ts(3,5): error TS2322: Type 'string' is not assignable", "error"],
  ["error[E0382]: borrow of moved value: `s`", "error"],
  ["test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured", "info"],
  ["thread 'main' panicked at src/main.rs:2:5:", "fatal"],
  ["panic: runtime error: index out of range", "fatal"],
  ["Segmentation fault: 11", "fatal"],
  ["CRITICAL: database unavailable", "fatal"],
  ["2026-01-01 00:00:00,000 CRITICAL app: down", "fatal"],
  ["npm ERR! code ELIFECYCLE", "error"],
  [" ELIFECYCLE  Command failed with exit code 1.", "error"],
  ["Error: listen EADDRINUSE: address already in use :::3000", "error"],
  ["connect ECONNREFUSED 127.0.0.1:5432", "error"],
  ["sh: vite: command not found", "error"],
  ["Completed 500 Internal Server Error in 3ms", "error"],
  ["Completed 200 OK in 3ms (0 errors)", "info"],
  ["db-1  | 2026-01-01 00:00:00 UTC [1] LOG:  database system is ready", "info"],
  ['db-1  | 2026-01-01 00:00:00 UTC [1] FATAL:  role "x" does not exist', "fatal"],
  ["api-1  | WARNING:  StatReload detected changes in 'a.py'. Reloading...", "warn"],
  ["E, [2026-01-01T00:00:00 #1] ERROR -- : boom", "error"],
  ['time=2026-01-01T00:00:00Z level=INFO msg="error budget ok"', "info"],
  ['time=2026-01-01T00:00:00Z level=WARN msg="slow"', "warn"],
  ["enable tracing with --trace", "info"],
  ["Debug mode: off", "info"],
  ["Debugger attached.", "info"],
  ["Debugger PIN: 123-456-789", "info"],
  ["unhandledRejection handler installed", "info"],
  ["Kernel panic screen saver loaded", "info"],
  ["non-fatal: cache miss", "info"],
  ["[vite] Internal server error: Failed to resolve import", "error"],
  ["[vite] hmr update /src/App.tsx", "info"],
  ["Deprecation notice: use foo instead", "warn"],
  ["ValueError: bad input", "error"],
  ["NotFound: user 3", "info"],
  ["Uncaught ReferenceError: x is not defined", "error"],
  ["POST /upload took 500 ms", "info"],
  ["POST failed after 200 retries", "error"],
  ["    at handleError (/app/src/error.ts:3:1)", "info"],
  ["Successfully compiled 12 files with 0 warnings", "info"],
  ["[nodemon] app crashed - waiting for file changes before starting...", "error"],
  ["Unhandled Runtime Error", "error"],
  ["2026/01/01 00:00:00 http: panic serving 127.0.0.1:1: boom", "fatal"],
  ["I0101 00:00:00.0 1 main.go:9] starting", "info"],
  [" ⨯ Error: boom", "error"],
  [" ✓ Compiled /dashboard in 1200ms", "info"],
  [" GET /dashboard 200 in 1300ms", "info"],
  ["[ERROR] Failed to execute goal", "error"],
  ["BUILD FAILED in 3s", "error"],
  ['Warning: Each child in a list should have a unique "key" prop.', "warn"],
];

test("guessLevel reads real tool output the way a person would", () => {
  const wrong = LINES.filter(([line, level]) => guessLevel(line) !== level).map(
    ([line, level]) => `${JSON.stringify(line)}: ${guessLevel(line)}, expected ${level}`,
  );
  assert.deepEqual(wrong, []);

  const started = performance.now();
  guessLevel("x".repeat(1_000_000));
  assert.ok(performance.now() - started < 50, "long lines stay cheap");
});
