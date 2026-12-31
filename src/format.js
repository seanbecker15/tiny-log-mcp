import { stripVTControlCharacters } from "node:util";

export const DEFAULT_MAX_CHARS = 800;
/** Control characters other than tab and newline; `tail` prints entries to a terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is what removes them
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** @typedef {import("./store.js").Entry} Entry */
/** @typedef {import("./store.js").Page} Page */

/**
 * Renders entries as compact, line-oriented text for an agent to read:
 *
 *   #4812 12:04:31.220 ERROR api TypeError: Cannot read properties of undefined
 *           at OrderService.load (src/orders.ts:88:14)
 *       meta: {"orderId":42}
 *   #4813 12:04:31.221 WARN  web fetch /api/orders 500
 *   (repeated ×36, through #4849)
 *   --- #4850 12:04:40.002 claude-code: after the retry fix ---
 *
 * Consecutive identical entries collapse into one line with a repeat count.
 * Long entries are cut at `maxChars` with a hint on how to re-read them whole.
 *
 * @param {Entry[]} entries
 * @param {{maxChars?: number}} [options] `maxChars: 0` disables truncation.
 * @returns {string}
 */
export function formatEntries(entries, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const lines = [];
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    let j = i + 1;
    while (j < entries.length && sameMessage(entries[j], entry)) j++;
    lines.push(formatEntry(entry, maxChars));
    if (j - i > 1) {
      // Not indented: text is, so it cannot pass for this line either.
      lines.push(`(repeated ×${j - i - 1}, through #${entries[j - 1].seq})`);
    }
    i = j;
  }
  return lines.join("\n");
}

/**
 * An entry as one line of JSON. `tail --json` prints it to a terminal, and JSON
 * leaves in some of the characters that terminals act on.
 * @param {Entry} entry
 */
export function formatJson(entry) {
  return JSON.stringify(entry).replace(
    /[\x7f-\x9f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * One-line summary placed above the entries: what this is, what is missing from
 * it, and how to continue.
 *
 * @param {Page} page
 * @param {{after?: number, before?: number, waited?: boolean, buffered?: boolean, until?: string}} [request] what the caller asked for; `buffered` when a wait ended without waiting
 * @returns {string}
 */
export function formatHeader(page, request = {}) {
  const { after, before, waited = false, buffered = false, until } = request;
  const { entries, cursor, omitted, evicted, erased, satisfied, searched, stale } = page;
  const logs = entries.filter((entry) => !entry.marker).length;
  const count = countOf(logs, "entry", "entries");
  let resume = buffered
    ? `These were already in the buffer: pass after=${cursor} to wait for new ones.`
    : `Pass after=${cursor} to read only newer ones.`;
  if (before) resume = "Keep your earlier cursor for new entries.";
  const parts = [];
  if (waited && !satisfied) {
    parts.push(
      until
        ? `Timed out before until=${JSON.stringify(until)} matched; ${count} collected so far (cursor ${cursor}).`
        : `No matching logs arrived before the timeout (cursor ${cursor}).`,
    );
  } else if (logs === 0) {
    // Nothing logged, nothing new and nothing matching call for different next steps.
    let why = `None of ${searched} buffered entries match`;
    if (searched === 0 && before) why = `The buffer holds nothing before #${before}`;
    else if (searched === 0) why = after && !stale ? "No new logs" : "The buffer is empty";
    parts.push(`${why} (cursor ${cursor}). ${resume}`);
  } else {
    const scope = until ? " through the until match" : "";
    parts.push(`${count}${scope}, times UTC (cursor ${cursor}). ${resume}`);
  }
  if (omitted > 0) {
    parts.push(
      `${omitted} older ${omitted === 1 ? "match" : "matches"} not shown: narrow the filter, or pass before=${entries[0].seq}.`,
    );
  }
  if (stale) {
    parts.push(
      `after=${after} was past the cursor and was ignored: the listener has probably restarted.`,
    );
  }
  // Without a cursor there is no gap to report: the reader asked for the newest.
  if (evicted > 0 && after !== undefined && !stale) {
    parts.push(`The full buffer dropped ${evicted} entries after your cursor before this read.`);
  }
  if (erased) {
    const { by, ts, first, last } = erased;
    const lost = `${countOf(erased.entries, "entry", "entries")}, ${countOf(erased.errors, "error", "errors")}`;
    parts.push(
      `${by} erased #${first} to #${last} at ${ts.slice(11, 19)} (${lost}), so silence there does not mean nothing happened.`,
    );
  }
  return parts.join(" ");
}

/** @param {number} n @param {string} one @param {string} many */
function countOf(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** @param {Entry} entry @param {number} maxChars @returns {string} */
function formatEntry(entry, maxChars) {
  const time = entry.ts.slice(11, 23);
  // Every entry starts with its number, so an app cannot log a line that passes for this.
  if (entry.marker) return `--- #${entry.seq} ${time} ${entry.marker}: ${entry.text} ---`;
  const level = entry.level.toUpperCase().padEnd(5);
  const source = entry.source ? `${entry.source} ` : "";
  let body = entry.text;
  if (entry.meta) body += `\nmeta: ${JSON.stringify(entry.meta)}`;
  body = stripVTControlCharacters(body.replace(/\r\n?|[\u2028\u2029]/g, "\n")).replace(
    CONTROL,
    " ",
  );
  if (maxChars > 0 && body.length > maxChars) {
    const { seq } = entry;
    const dropped = body.length - maxChars;
    body = `${body.slice(0, maxChars)}… [+${dropped} chars; re-read with after=${seq - 1} before=${seq + 1} max_chars=0]`;
  }
  // Every continuation line is indented, so text cannot pass for a new entry.
  return `#${entry.seq} ${time} ${level} ${source}${body.replaceAll("\n", "\n    ")}`;
}

/** @param {Entry} a @param {Entry} b @returns {boolean} */
function sameMessage(a, b) {
  return (
    !a.marker &&
    !b.marker &&
    a.level === b.level &&
    a.source === b.source &&
    a.text === b.text &&
    JSON.stringify(a.meta) === JSON.stringify(b.meta)
  );
}
