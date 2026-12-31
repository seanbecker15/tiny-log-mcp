import { isDeadlineError, withDeadline } from "./deadline.js";
import { LEVELS, levelNamed, levelRank } from "./levels.js";
import { errorMessage } from "./util.js";

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;

/** Testing one arriving entry may not hold up the app that sent it. */
const LIVE_MATCH_MS = 50;
/** Nor may many entries together: the most one watcher's patterns may take of any second. */
const LIVE_BUDGET_MS = 250;
/** Only repeats and groups can make a pattern slow. Plain words skip the deadline, which costs more than they do. */
const CAN_BE_SLOW = /[*+?{(]/;

/** The filter vocabulary shared by the HTTP API, `/stream` and the MCP tools. */
export const FILTER_KEYS = [
  "after",
  "before",
  "level_min",
  "include",
  "exclude",
  "source",
  "until",
  "limit",
];

/** Thrown when a caller supplies an unusable parameter. The message is written for the caller. */
export class FilterError extends Error {}

export class SlowPatternError extends FilterError {
  constructor() {
    super(
      "the patterns took too long on these logs. Avoid joining words with .* and narrow the read with source, level_min or after.",
    );
  }
}

/**
 * @typedef {object} Filter
 * @property {number} after only entries with a greater seq
 * @property {number} before only entries with a smaller seq
 * @property {string | null} levelMin minimum level, or null for all
 * @property {RegExp | null} include text or metadata must match
 * @property {RegExp | null} exclude text and metadata must not match
 * @property {RegExp | null} source source must match
 * @property {RegExp | null} until the entry that ends a read; see `matches`
 * @property {number} limit newest entries kept
 * @property {boolean} stale `after` was past the cursor and was ignored
 * @property {boolean} hasCursor `after` was given and is good, even when it is 0
 */

/**
 * Validates raw (string or typed) parameters into a filter the store
 * understands. Every reader goes through here, so all accept the same words.
 *
 * An `after` past the cursor comes from a listener that has since restarted.
 * Honoring it would hide everything new, so the read starts over.
 *
 * @param {Record<string, unknown>} [raw]
 * @param {number} [cursor] the store's current cursor
 * @returns {Filter}
 */
export function parseFilter(raw = {}, cursor = Number.POSITIVE_INFINITY) {
  const level = emptyToNull(raw.level_min);
  const levelMin = level === null ? null : levelNamed(level);
  if (levelMin === undefined) {
    throw new FilterError(`level_min must be one of: ${LEVELS.join(", ")}`);
  }
  const after = nonNegativeInt(raw.after, 0, "after");
  const stale = after > cursor;
  return {
    after: stale ? 0 : after,
    before: nonNegativeInt(raw.before, Number.POSITIVE_INFINITY, "before"),
    levelMin,
    include: toRegExp(raw.include, "include"),
    exclude: toRegExp(raw.exclude, "exclude"),
    source: toRegExp(raw.source, "source"),
    until: toRegExp(raw.until, "until"),
    limit: Math.min(nonNegativeInt(raw.limit, DEFAULT_LIMIT, "limit") || DEFAULT_LIMIT, MAX_LIMIT),
    stale,
    hasCursor: emptyToNull(raw.after) !== null && !stale,
  };
}

/**
 * Rejects misspelled parameters. Ignoring one would hand the caller unfiltered
 * logs that look filtered.
 *
 * @param {Record<string, unknown>} raw
 * @param {string[]} known
 */
export function rejectUnknown(raw, known) {
  const unknown = Object.keys(raw).filter((key) => !known.includes(key));
  if (unknown.length === 0) return;
  const accepted = known.length > 0 ? `Accepted: ${known.join(", ")}` : "None are accepted";
  throw new FilterError(`unknown parameter: ${unknown.join(", ")}. ${accepted}.`);
}

/**
 * Whether an entry passes the filter, ignoring `limit`. An `until` match passes
 * even when `include` or `level_min` would hide it: otherwise a watch for
 * `include=checkout until=done` never sees the line that should end it. Markers
 * always pass: they say what the lines around them belong to.
 *
 * @param {import('./store.js').Entry} entry
 * @param {Filter} filter
 * @returns {boolean}
 */
export function matches(entry, filter) {
  if (entry.seq <= filter.after || entry.seq >= filter.before) return false;
  if (entry.marker) return true;
  if (filter.source && !filter.source.test(entry.source ?? "")) return false;
  if (filter.exclude && hits(filter.exclude, entry)) return false;
  if (endsRead(entry, filter)) return true;
  if (filter.levelMin && levelRank(entry.level) < levelRank(filter.levelMin)) return false;
  return !filter.include || hits(filter.include, entry);
}

/**
 * Judges entries as they arrive, for one watcher. An entry that takes too long
 * to test counts as a match: showing it is better than hiding it. Patterns that
 * keep being slow throw a `SlowPatternError`, which should end the watch.
 *
 * @param {Filter} filter
 * @returns {(entry: import('./store.js').Entry) => {matched: boolean, ended: boolean}} `ended` for the `until` match
 */
export function createJudge(filter) {
  const { source, include, exclude, until } = filter;
  const quick = [source, include, exclude, until].every((p) => !p || !CAN_BE_SLOW.test(p.source));
  let since = 0;
  let spent = 0;
  return (entry) => {
    const run = () => {
      const matched = matches(entry, filter);
      return { matched, ended: matched && endsRead(entry, filter) };
    };
    if (quick) return run();
    const now = performance.now();
    if (now - since > 1000) {
      since = now;
      spent = 0;
    }
    if (spent > LIVE_BUDGET_MS) throw new SlowPatternError();
    try {
      return withDeadline(LIVE_MATCH_MS, () => {
        // Timed in here, so that a burst of quick tests is not charged for the deadline itself.
        const started = performance.now();
        const verdict = run();
        spent += performance.now() - started;
        return verdict;
      });
    } catch (err) {
      if (!isDeadlineError(err)) throw err;
      spent += LIVE_MATCH_MS;
      return { matched: true, ended: false };
    }
  };
}

/** @param {import('./store.js').Entry} entry @param {Filter} filter @returns {boolean} */
export function endsRead(entry, { until }) {
  return !entry.marker && until !== null && until !== undefined && hits(until, entry);
}

/** Tests what a reader sees: the text, or the metadata printed below it. */
/** @param {RegExp} pattern @param {import('./store.js').Entry} entry @returns {boolean} */
function hits(pattern, { text, meta }) {
  return pattern.test(text) || (meta !== undefined && pattern.test(JSON.stringify(meta)));
}

/** @param {unknown} value @returns {string | null} */
function emptyToNull(value) {
  return value === undefined || value === null || value === "" ? null : String(value);
}

/** Case-insensitive RegExp from user input, or null when empty. */
/** @param {unknown} value @param {string} name @returns {RegExp | null} */
function toRegExp(value, name) {
  const pattern = emptyToNull(value);
  if (pattern === null) return null;
  try {
    // Python's inline flag is a syntax error here, and matching ignores case anyway.
    return new RegExp(pattern.replace(/^\(\?i\)/, ""), "i");
  } catch (err) {
    const reason = errorMessage(err).split(": ").at(-1);
    throw new FilterError(`${name} is not a valid regular expression (${reason}): ${pattern}`);
  }
}

/** @param {unknown} value @param {number} fallback @param {string} name @returns {number} */
export function nonNegativeInt(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new FilterError(`${name} must be a non-negative integer`);
  }
  return n;
}
