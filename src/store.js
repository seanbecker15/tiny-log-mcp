import { isDeadlineError, withDeadline } from "./deadline.js";
import { createJudge, endsRead, matches, SlowPatternError } from "./filter.js";
import { normalizeLevel } from "./levels.js";
import { errorMessage, safeStringify } from "./util.js";

export const DEFAULT_CAPACITY = 10000;
const MAX_SOURCE_CHARS = 80;
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is what removes them
const CONTROL_OR_SPACE = /[\s\x00-\x1f\x7f-\x9f]+/g;
/** Capacity counts entries, and one entry can be megabytes. This bounds what they add up to. */
const MAX_BUFFER_CHARS = 64 * 1024 * 1024;
/** What a value in `meta` takes in memory beyond its JSON: `{}` is two characters but far more bytes. */
const VALUE_OVERHEAD = 32;
const MAX_META_DEPTH = 100;
const READ_MS = 2000;

/** @typedef {import("./filter.js").Filter} Filter */

/**
 * @typedef {object} Entry
 * @property {number} seq monotonic, never reused (survives clear)
 * @property {string} ts ISO-8601
 * @property {string} level one of LEVELS
 * @property {string} [source] the reporting app or process
 * @property {string} text
 * @property {Record<string, unknown>} [meta] structured fields from the logger
 */

/**
 * @typedef {object} EntryInput raw fields as sent by any client; everything is optional and untrusted
 * @property {unknown} [level]
 * @property {unknown} [text]
 * @property {unknown} [source]
 * @property {unknown} [ts]
 * @property {unknown} [meta]
 */

/**
 * @typedef {object} Page the result of one read
 * @property {Entry[]} entries newest `limit` matches, oldest first
 * @property {number} cursor pass as `after` to continue exactly where this read stopped
 * @property {number} omitted older matches left out by `limit`
 * @property {number} evicted entries after the caller's cursor that the full buffer had already dropped
 * @property {number} searched buffered entries between `after` and `before`
 * @property {boolean} stale the caller's `after` was past the cursor and was ignored
 * @property {boolean} satisfied an entry matched, or with `until`, the terminal entry was reached
 */

/** @typedef {ReturnType<typeof createStore>} Store */
/** @typedef {(event: "entry" | "clear", payload: any) => void} Subscriber */

/**
 * In-memory ring buffer of log entries with a monotonic cursor, filtered reads,
 * long-poll waits and streaming subscribers. `seq` keeps counting across
 * `clear()` so a stale cursor can never re-read a recycled number.
 */
export function createStore({ capacity = DEFAULT_CAPACITY } = {}) {
  /** @type {Entry[]} */
  let entries = [];
  /** Characters held by each entry, index for index. @type {number[]} */
  let sizes = [];
  let totalSize = 0;
  let seq = 0;
  let evictedThrough = 0;
  /** @type {Set<Subscriber>} */
  const subscribers = new Set();

  /**
   * Normalizes and appends a record. Non-string text is JSON encoded.
   * @param {EntryInput} [input]
   * @returns {Entry} the stored entry.
   */
  function add({ level, text = "", source, ts, meta } = {}) {
    /** @type {Entry} */
    const entry = {
      seq: ++seq,
      ts: toIsoTimestamp(ts),
      level: normalizeLevel(level),
      source: toSource(source),
      text: typeof text === "string" ? text : safeStringify(text),
    };
    const { fields, size } = checkMeta(meta);
    if (fields) entry.meta = fields;

    entries.push(entry);
    sizes.push(entry.text.length + size);
    totalSize += entry.text.length + size;
    evict();
    for (const notify of subscribers) notify("entry", entry);
    return entry;
  }

  /** Drops the oldest entries until the buffer fits, always keeping the newest one. */
  function evict() {
    while (entries.length > 1 && (entries.length > capacity || totalSize > MAX_BUFFER_CHARS)) {
      // `shift` is constant time here; `splice` moves the whole buffer for every new entry.
      evictedThrough = /** @type {Entry} */ (entries.shift()).seq;
      totalSize -= /** @type {number} */ (sizes.shift());
    }
  }

  /**
   * Entries that pass the filter, and the cursor to continue from. Both come
   * from one synchronous pass, so nothing can land between them and be skipped.
   * @param {Filter} filter
   * @returns {Page}
   */
  function read(filter) {
    try {
      return withDeadline(READ_MS, () => scan(filter));
    } catch (err) {
      throw isDeadlineError(err) ? new SlowPatternError() : err;
    }
  }

  /** @param {Filter} filter @returns {Page} */
  function scan(filter) {
    /** @type {Entry[]} */
    const found = [];
    // Paging back must not move the cursor past entries this read never looked at.
    let cursor = Math.min(seq, filter.before - 1);
    let searched = 0;
    let ended = false;
    // Seqs are contiguous, so the first entry after the cursor is an index away.
    const start = entries.length > 0 ? Math.max(0, filter.after - entries[0].seq + 1) : 0;
    for (let i = start; i < entries.length && !ended; i++) {
      const entry = entries[i];
      if (entry.seq >= filter.before) break;
      searched++;
      if (!matches(entry, filter)) continue;
      found.push(entry);
      if (endsRead(entry, filter)) {
        cursor = entry.seq;
        ended = true;
      }
    }
    const omitted = Math.max(0, found.length - filter.limit);
    return {
      entries: found.slice(omitted),
      cursor,
      omitted,
      evicted: Math.max(0, evictedThrough - filter.after),
      searched,
      stale: filter.stale,
      satisfied: filter.until ? ended : found.length > 0,
    };
  }

  /**
   * Reads as soon as something matches (with `until`, once the terminal entry
   * arrives), or whatever there is when `timeoutMs` elapses or `signal` aborts.
   * @param {Filter} filter
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @returns {Promise<Page>}
   */
  function wait(filter, timeoutMs, signal) {
    const page = read(filter);
    if (page.satisfied || timeoutMs <= 0 || signal?.aborted) return Promise.resolve(page);
    return new Promise((resolve, reject) => {
      const judge = createJudge(filter);
      const stop = () => {
        unsubscribe();
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
      };
      const finish = () => {
        stop();
        // Entries sent as one batch are added in one synchronous loop. Reading
        // after it returns the batch whole.
        queueMicrotask(() => {
          try {
            resolve(read(filter));
          } catch (err) {
            reject(err);
          }
        });
      };
      const unsubscribe = subscribe((event, entry) => {
        if (event !== "entry") return;
        try {
          const { matched, ended } = judge(entry);
          if (filter.until ? ended : matched) finish();
        } catch (err) {
          stop();
          reject(err);
        }
      });
      const timer = setTimeout(finish, timeoutMs);
      signal?.addEventListener("abort", finish);
    });
  }

  /** Discards buffered entries. The cursor is preserved. */
  function clear() {
    const cleared = entries.length;
    entries = [];
    sizes = [];
    totalSize = 0;
    for (const notify of subscribers) notify("clear", { cursor: seq });
    return { cursor: seq, cleared };
  }

  /** @param {Subscriber} notify @returns {() => void} unsubscribe */
  function subscribe(notify) {
    subscribers.add(notify);
    return () => subscribers.delete(notify);
  }

  return {
    add,
    read,
    wait,
    clear,
    subscribe,
    get cursor() {
      return seq;
    },
    get size() {
      return entries.length;
    },
    /** Sequence number of the oldest entry held, or of the next one when empty. */
    get oldest() {
      return entries[0]?.seq ?? seq + 1;
    },
  };
}

/** One short line: a source is printed in front of the text, so a line break in it could forge an entry. */
/** @param {unknown} source @returns {string | undefined} */
function toSource(source) {
  if (typeof source !== "string") return undefined;
  const line = source.replace(CONTROL_OR_SPACE, " ").trim().slice(0, MAX_SOURCE_CHARS);
  // Copied, because a slice keeps the whole string it came from in memory.
  return Buffer.from(line).toString() || undefined;
}

/**
 * Metadata, checked once here so no reader can trip over it later: JSON nested
 * thousands of levels deep parses, but throws every time it is serialized.
 * @param {unknown} meta
 * @returns {{fields?: Record<string, unknown>, size: number}}
 */
function checkMeta(meta) {
  if (!meta || typeof meta !== "object" || Object.keys(meta).length === 0) return { size: 0 };
  try {
    const overhead = countValues(meta, MAX_META_DEPTH) * VALUE_OVERHEAD;
    const size = JSON.stringify(meta).length + overhead;
    return { fields: /** @type {Record<string, unknown>} */ (meta), size };
  } catch (err) {
    return { fields: { unreadable: errorMessage(err) }, size: 0 };
  }
}

/** Counts a value and everything in it. Throws past `levels` of nesting. */
/** @param {unknown} value @param {number} levels @returns {number} */
function countValues(value, levels) {
  if (value === null || typeof value !== "object") return 1;
  if (levels === 0) throw new Error("nested too deeply");
  let count = 1;
  for (const child of Object.values(value)) count += countValues(child, levels - 1);
  return count;
}

/**
 * ISO timestamp from a date string or an epoch number. Loggers disagree on the
 * epoch unit (Python and zap write seconds, pino milliseconds, others
 * nanoseconds), so the magnitude decides.
 * @param {unknown} ts
 * @returns {string}
 */
function toIsoTimestamp(ts) {
  if ((typeof ts !== "string" && typeof ts !== "number") || ts === "") {
    return new Date().toISOString();
  }
  // Python's asctime puts a comma before the milliseconds.
  let value = typeof ts === "string" ? ts.replace(/(:\d\d),(\d{3})/, "$1.$2") : ts;
  const epoch = Number(value);
  if (epoch > 0 && Number.isFinite(epoch)) {
    value = epoch < 1e11 ? epoch * 1000 : epoch;
    while (value >= 1e14) value /= 1000;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
