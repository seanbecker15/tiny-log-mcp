import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { guessLevel, levelRank, normalizeLevel } from "./levels.js";
import { fromRecord } from "./record.js";
import { errorMessage, listenerUrl } from "./util.js";

/** @typedef {import("./record.js").LogRecord & {source?: string}} PipeEntry */

const FLUSH_MS = 250;
const RETRY_MS = 1000;
const REQUEST_TIMEOUT_MS = 2000;
/** Entries held while the listener is away; the oldest go first. */
const MAX_QUEUE = 10_000;
const MAX_BATCH_ENTRIES = 500;
/** Characters per request and per line, well under the listener's 5 MiB body limit. */
const MAX_BATCH_CHARS = 1_000_000;
const MAX_ENTRY_CHARS = 200_000;
/** How far back to look for the kind of stack trace a line may belong to. */
const RECENT_CHARS = 4000;
/** How long steady indented output may keep adding to one entry. */
const MAX_OPEN_MS = 1000;

/** A whole line of JSON, optionally behind docker compose's `service-1  | ` prefix. */
const JSON_LINE = /^\s*(?:([\w.-]+)\s+\| )?(\{.*\})\s*$/;

/**
 * Turns one line of process output into an ingest entry. NDJSON records (pino,
 * bunyan, winston, zap, structlog…) keep their level, timestamp and extra
 * fields; plain text loses its terminal escapes and gets a guessed level.
 *
 * @param {string} raw
 * @returns {PipeEntry | null} null for blank lines.
 */
export function parseLine(raw) {
  // A progress bar redraws one line with \r; only its final state is worth keeping.
  const line = stripVTControlCharacters(raw).trimEnd().split("\r").at(-1) ?? "";
  if (line.trim() === "") return null;
  const json = JSON_LINE.exec(line);
  if (json) {
    try {
      return { ...fromRecord(JSON.parse(json[2])), source: json[1] };
    } catch {
      // not JSON after all
    }
  }
  return { level: guessLevel(line), text: line };
}

/**
 * Whether `line` continues the entry before it. Stack traces are mostly
 * indented, but not entirely: Java's `Caused by:`, a closing bracket, Go's
 * goroutine frames and the exception that ends a Python traceback are not. One
 * leading space does not count, because Next.js puts one before every line.
 *
 * @param {string} line
 * @param {string} previous text of the entry so far
 * @returns {boolean}
 */
export function isContinuation(line, previous = "") {
  const recent = previous.slice(-RECENT_CHARS);
  if (/^(?:\t| {2,})\s*\S|^(?:Caused by:|goroutine \d+ \[|[}\])]+[,;]?$)/.test(line)) return true;
  if (/^goroutine \d+ \[/m.test(recent)) return /^\S+\(.*\)$|^created by /.test(line);
  return previous.startsWith("Traceback (") && /\n\s[^\n]*$/.test(recent);
}

/**
 * Copies `input` to `output` byte for byte (unless quiet) and forwards its lines
 * in batches to a listener's `/ingest`. It sits in front of the app's own
 * output, so delivery problems never delay or stop that output: entries wait in
 * a bounded queue and are retried.
 *
 * @param {object} options
 * @param {string} options.url listener base URL
 * @param {string} [options.source] label for these logs
 * @param {boolean} [options.quiet] do not echo input to output
 * @param {NodeJS.ReadableStream & {destroy?: () => void}} [options.input]
 * @param {NodeJS.WritableStream} [options.output]
 * @param {NodeJS.WritableStream} [options.stderr]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<void>} resolves once input ends and the last batch is sent.
 */
export async function runPipe({
  url,
  source,
  quiet = false,
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
}) {
  const endpoint = new URL("/ingest", listenerUrl(url)).href;
  /** Serialized entries. @type {string[]} */
  let queue = [];
  let dropped = 0;
  /** The newest entry, still open for continuation lines. @type {PipeEntry | null} */
  let open = null;
  let openedAt = 0;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let delivery = null;
  let unreachable = false;

  const schedule = (/** @type {number} */ delay) => {
    timer ??= setTimeout(() => {
      timer = null;
      closeEntry();
      deliver();
    }, delay);
  };

  const closeEntry = () => {
    if (open) queue.push(JSON.stringify(open));
    open = null;
    trimQueue();
  };

  /** Only while the listener is away. Otherwise the queue is about to be sent. */
  const trimQueue = () => {
    if (!unreachable || queue.length <= MAX_QUEUE) return;
    dropped += queue.length - MAX_QUEUE;
    queue = queue.slice(-MAX_QUEUE);
  };

  const deliver = () => {
    delivery ??= sendQueue().finally(() => {
      delivery = null;
    });
    return delivery;
  };

  const sendQueue = async () => {
    while (queue.length > 0) {
      const batch = takeBatch(queue);
      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: `{"source":${JSON.stringify(source ?? null)},"entries":[${batch.join(",")}]}`,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) stderr.write(`tiny-log-mcp: ${endpoint} refused logs (HTTP ${res.status})\n`);
        if (unreachable) {
          const lost = dropped > 0 ? `; the oldest ${dropped} entries were dropped` : "";
          stderr.write(`tiny-log-mcp: reconnected to ${endpoint}${lost}\n`);
        }
        unreachable = false;
        dropped = 0;
      } catch (err) {
        queue = [...batch, ...queue];
        if (!unreachable) {
          stderr.write(
            `tiny-log-mcp: cannot reach ${endpoint} (${errorMessage(err)}); keeping the newest ${MAX_QUEUE} entries and retrying\n`,
          );
        }
        unreachable = true;
        trimQueue();
        schedule(RETRY_MS);
        return;
      }
    }
  };

  const addLine = (/** @type {string} */ raw) => {
    const entry = parseLine(raw);
    if (!entry) return;
    if (
      open &&
      !open.meta &&
      !entry.meta &&
      open.text.length < MAX_ENTRY_CHARS &&
      isContinuation(entry.text, open.text)
    ) {
      open.text += `\n${entry.text}`;
      // A failure listed under a calm heading still has to pass level_min=error.
      const level = normalizeLevel(entry.level);
      if (levelRank(level) > levelRank(normalizeLevel(open.level))) open.level = level;
      // The rest of a stack trace is on its way; do not send half of it.
      if (!unreachable && Date.now() - openedAt < MAX_OPEN_MS) timer?.refresh();
      return;
    }
    closeEntry();
    entry.ts ??= new Date().toISOString(); // now, not when the batch goes out
    open = entry;
    openedAt = Date.now();
    if (queue.length >= MAX_BATCH_ENTRIES && !unreachable) deliver();
    schedule(FLUSH_MS);
  };

  // When the reader of our output leaves (`| head`), stop like any other filter.
  let outputGone = false;
  output.on("error", () => {
    outputGone = true;
    input.destroy?.();
  });

  const decoder = new StringDecoder("utf8");
  let partial = "";
  try {
    for await (const chunk of input) {
      if (!quiet && !output.write(chunk)) await once(output, "drain");
      const lines = (partial + decoder.write(/** @type {Buffer} */ (chunk))).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) addLine(line);
      // Output faster than delivery waits here, as it would for a slow terminal.
      if (queue.length >= MAX_QUEUE && !unreachable) await deliver();
      if (partial.length > MAX_ENTRY_CHARS) {
        addLine(partial);
        partial = "";
      }
    }
  } catch (err) {
    if (!outputGone) throw err;
  }
  addLine(partial + decoder.end());
  closeEntry();
  await delivery;
  await deliver();
  if (timer) clearTimeout(timer);
  const lost = dropped + queue.length;
  if (lost > 0) stderr.write(`tiny-log-mcp: ${lost} entries were never delivered\n`);
}

/** Removes and returns as many entries as fit in one request. @param {string[]} queue */
function takeBatch(queue) {
  let count = 0;
  for (let size = 0; count < Math.min(queue.length, MAX_BATCH_ENTRIES); count++) {
    size += queue[count].length;
    if (count > 0 && size > MAX_BATCH_CHARS) break;
  }
  return queue.splice(0, count);
}
