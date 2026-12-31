import { safeStringify } from "./util.js";

/** @typedef {{level?: unknown, text: string, ts?: unknown, meta?: Record<string, unknown>}} LogRecord */

/** Process details that every pino and bunyan line repeats. */
const NOISE = ["pid", "hostname", "v"];

/**
 * Reads one structured log record, whichever logger wrote it: finds the
 * message, level, timestamp and stack under their common names, and keeps every
 * other field as `meta`. Used for piped NDJSON and for `/ingest`, so a record
 * means the same thing however it arrives.
 *
 * @param {Record<string, unknown>} record
 * @returns {LogRecord}
 */
export function fromRecord(record) {
  /** @type {Record<string, any>} */
  const rest = { ...record };
  for (const key of NOISE) delete rest[key];
  /** Removes and returns the first of `keys` that has a value. */
  const take = (/** @type {string[]} */ ...keys) => {
    const key = keys.find((name) => rest[name] !== undefined && rest[name] !== null);
    if (key === undefined) return undefined;
    const value = rest[key];
    delete rest[key];
    return value;
  };

  const level = take("level", "severity", "levelname", "lvl", "log.level");
  const ts = take("ts", "time", "timestamp", "@timestamp", "asctime");
  const message = take("message", "msg", "text", "event") ?? joinArgs(rest);
  if (message === undefined) return { level, ts, text: safeStringify(record) };

  let text = typeof message === "string" ? message : safeStringify(message);
  const stack = takeStack(rest);
  if (stack !== undefined && !text.includes(stack)) text += `\n${stack}`;

  const nested = rest.meta;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    delete rest.meta;
    Object.assign(rest, nested);
  }
  const meta = rest;
  return { level, ts, text, meta: Object.keys(meta).length > 0 ? meta : undefined };
}

/**
 * Removes and returns the stack, which as metadata would be one long escaped
 * line. Pino nests it in `err`.
 * @param {Record<string, any>} rest
 * @returns {string | undefined}
 */
function takeStack(rest) {
  for (const key of ["err", "error"]) {
    if (typeof rest[key]?.stack !== "string") continue;
    const { stack, ...error } = rest[key];
    rest[key] = error;
    return stack;
  }
  for (const key of ["stack", "stacktrace", "stack_trace", "exc_info"]) {
    if (typeof rest[key] !== "string") continue;
    const stack = rest[key];
    delete rest[key];
    return stack;
  }
  return undefined;
}

/**
 * Console-style call arguments, joined the way a terminal would show them:
 * strings as they are, errors by their stack, everything else as JSON. Lets a
 * logger wrapper forward `args` without formatting them itself.
 * @param {Record<string, any>} rest
 * @returns {string | undefined}
 */
function joinArgs(rest) {
  const { args } = rest;
  if (!Array.isArray(args)) return undefined;
  delete rest.args;
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      return typeof arg?.stack === "string" ? arg.stack : safeStringify(arg);
    })
    .join(" ");
}
