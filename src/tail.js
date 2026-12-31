import { nonNegativeInt, parseFilter } from "./filter.js";
import { listenerUrl } from "./util.js";

/**
 * Follows a listener's `/stream` and prints one line (or JSON object) per
 * matching entry as it arrives. Ends when the stream closes — which `until`
 * causes after its match — so it works as a bounded watch.
 *
 * @param {object} options
 * @param {string} options.url listener base URL, e.g. http://127.0.0.1:7710
 * @param {Record<string, string | undefined>} [options.query] filter params: after, level_min, include, exclude, source, until, format, max_chars
 * @param {NodeJS.WritableStream} [options.output]
 * @param {NodeJS.WritableStream} [options.stderr]
 * @returns {Promise<boolean>} whether the stream ended cleanly
 */
export async function runTail({
  url,
  query = {},
  output = process.stdout,
  stderr = process.stderr,
}) {
  // A WebSocket client never sees why the server refused it, so check here first.
  parseFilter(query);
  nonNegativeInt(query.max_chars, 0, "max_chars");

  const target = new URL("/stream", listenerUrl(url));
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") target.searchParams.set(key, value);
  }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target);
    // The reader left (`| head`): a normal way to end.
    output.on("error", () => {
      ws.close();
      resolve(true);
    });
    ws.addEventListener("message", ({ data }) => output.write(`${data}\n`));
    // Node versions disagree on whether a failed connection fires `error` or
    // `close` first, so both ask the same question.
    let opened = false;
    const failUnlessOpened = () => {
      if (!opened) {
        reject(new Error(`cannot connect to ${target.origin} — is the listener running?`));
      }
      return !opened;
    };
    ws.addEventListener("open", () => {
      opened = true;
    });
    ws.addEventListener("error", failUnlessOpened);
    ws.addEventListener("close", ({ code, reason }) => {
      if (failUnlessOpened()) return;
      const clean = code === 1000 || code === 1005;
      const why = reason || (code === 1006 ? "the listener stopped" : `code ${code}`);
      if (!clean) stderr.write(`tiny-log-mcp: stream closed: ${why}\n`);
      resolve(clean);
    });
  });
}
