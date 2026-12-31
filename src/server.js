import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import pkg from "../package.json" with { type: "json" };
import { createActivity, eraseLogs, seqRanges } from "./activity.js";
import {
  createJudge,
  FILTER_KEYS,
  FilterError,
  MAX_LIMIT,
  nonNegativeInt,
  parseFilter,
  rejectUnknown,
} from "./filter.js";
import { DEFAULT_MAX_CHARS, formatEntries, formatJson } from "./format.js";
import { fromRecord } from "./record.js";
import { errorMessage } from "./util.js";
import { acceptWebSocket } from "./ws.js";

/** @typedef {import("./store.js").Store} Store */
/** @typedef {import("./activity.js").Activity} Activity */
/** @typedef {import("node:stream").Duplex} Duplex */
/** @typedef {(event: string, data: unknown) => void} SendEvent */
/** @typedef {(req: http.IncomingMessage) => string | null} Refusal why a request may not read, or null */
/**
 * @typedef {object} Listener
 * @property {string} host
 * @property {boolean} wildcard whether it listens on every network interface
 * @property {number} port the port in use
 * @property {number} requestedPort the port asked for; differs from `port` when that one was busy
 * @property {string} url
 * @property {Activity} activity
 * @property {() => Promise<void>} close
 */

export const DEFAULT_PORT = 7710;
export const DEFAULT_HOST = "127.0.0.1";
export const MAX_WAIT_MS = 600_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** More than client.js can fit in one request. Millions of tiny entries would block the process for seconds. */
const MAX_BATCH_ENTRIES = 20_000;
/** A reader this far behind is stuck; dropping it keeps its backlog out of memory. */
const MAX_BACKLOG_BYTES = 64 * 1024 * 1024;
/** Matches MAX_ENTRIES in public/index.js. */
const VIEWER_ENTRIES = 10_000;
const HEARTBEAT_MS = 25_000;
/** Who a marker from the viewer is from. Matches PERSON in public/index.js. */
const THE_PERSON = "the user";
const PUBLIC_DIR = new URL("../public/", import.meta.url);

const LOOPBACK = /^(::1$|(::ffff:)?127\.)/;
/** The addresses that mean every network interface. */
const WILDCARDS = new BlockList();
WILDCARDS.addAddress("0.0.0.0");
WILDCARDS.addAddress("::", "ipv6");

const HTML = "text/html; charset=utf-8";
const JAVASCRIPT = "text/javascript; charset=utf-8";
const STATIC = new Map([
  ["/", ["index.html", HTML]],
  ["/activity", ["activity.html", HTML]],
  ["/activity.js", ["activity.js", JAVASCRIPT]],
  ["/core.js", ["core.js", JAVASCRIPT]],
  ["/index.css", ["index.css", "text/css; charset=utf-8"]],
  ["/index.js", ["index.js", JAVASCRIPT]],
  ["/page.js", ["page.js", JAVASCRIPT]],
  ["/mark.svg", ["mark.svg", "image/svg+xml"]],
  ["/client.js", ["client.js", JAVASCRIPT]],
]);

/**
 * HTTP API over a store; docs/reference.md lists the routes. Only `/ingest`
 * answers other origins: the app under development writes from anywhere, while
 * reading is limited to the UI and to programs outside a browser, so a website
 * open in the developer's browser cannot reach the logs.
 *
 * @param {Store} store
 * @param {{activity?: Activity, host?: string}} [options] `host` is the bind address, trusted as a Host header
 * @returns {http.Server}
 */
export function createServer(store, { activity = createActivity(), host } = {}) {
  // Java's HttpClient and curl offer an h2c upgrade with ordinary requests. Taking
  // those as upgrades would refuse their logs.
  const shouldUpgradeCallback = (/** @type {http.IncomingMessage} */ req) =>
    req.headers.upgrade?.toLowerCase() === "websocket";
  /** @type {Refusal} */
  const refuse = (req) => {
    const address = server.address();
    const isLocal = typeof address === "object" && LOOPBACK.test(address?.address ?? "");
    return refuseRead(req, host, isLocal);
  };
  const server = http.createServer({ shouldUpgradeCallback }, (req, res) => {
    handle(store, activity, refuse, req, res).catch((err) => {
      if (res.headersSent) res.destroy();
      else sendJson(res, err instanceof FilterError ? 400 : 500, { error: errorMessage(err) });
    });
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    try {
      stream(store, activity, refuse, req, socket, head);
    } catch (err) {
      refuseUpgrade(socket, "400 Bad Request", errorMessage(err));
    }
  });
  return server;
}

/**
 * Binds a server. If the port is busy, falls back to a free one; `listen`
 * reports the port in use, so the agent always knows.
 *
 * @param {Store} store
 * @param {{port?: number, host?: string, activity?: Activity}} [options]
 * @returns {Promise<Listener>}
 */
export async function startServer(
  store,
  { port = DEFAULT_PORT, host = DEFAULT_HOST, activity = createActivity() } = {},
) {
  const server = createServer(store, { activity, host });
  // Upgraded sockets leave the HTTP server's own bookkeeping, and `close` would
  // wait on them forever.
  /** @type {Set<Duplex>} */
  const upgraded = new Set();
  server.on("upgrade", (_req, socket) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
  });
  // "0", "::0" and more spell the same address, so ask what the host resolves to.
  const wildcard = isWildcard((await lookup(host)).address);
  try {
    // macOS lets a wildcard address share a port that another session holds on
    // loopback, and local apps would then reach that session instead.
    if (wildcard) await assertFree(port);
    await bind(server, port, host);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== "EADDRINUSE") throw err;
    await bind(server, 0, host);
  }
  const actualPort = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  return {
    host,
    wildcard,
    port: actualPort,
    requestedPort: port,
    url: `http://${wildcard ? "localhost" : urlHost(host)}:${actualPort}`,
    activity,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const socket of upgraded) socket.destroy();
      }),
  };
}

/** LAN addresses a phone or another machine could reach when bound to 0.0.0.0. */
export function lanAddresses() {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((iface) => iface.family === "IPv4" && !iface.internal)
    .map((iface) => iface.address);
}

/** @param {string} address */
function isWildcard(address) {
  return WILDCARDS.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/**
 * @param {Store} store
 * @param {Activity} activity
 * @param {Refusal} refuse
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handle(store, activity, refuse, req, res) {
  const url = requestUrl(req);
  const { pathname } = url;
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (pathname === "/ingest") {
    allowAnyOrigin(res);
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    if (req.method === "POST") return ingest(store, req, res, url);
    return sendJson(res, 405, { error: "method not allowed" });
  }
  if (req.method === "GET" && STATIC.has(pathname)) return serveFile(res, pathname);

  const refusal = refuse(req);
  if (refusal) return sendJson(res, 403, { error: refusal });

  switch (`${req.method} ${pathname}`) {
    case "GET /logs":
      return readLogs(store, activity, res, url);
    case "DELETE /logs":
      return sendJson(res, 200, eraseLogs(store, activity, sender(req)));
    case "POST /markers":
      return addMarker(store, req, res);
    case "GET /events":
      return sendEvents(activity, res, (send) => {
        // `oldest` tells the viewer what the buffer still holds, and so when to drop a row.
        const { oldest } = store;
        send("replay", { oldest, entries: newest(store), reads: activity.recent().map(toRead) });
        const stopLogs = store.subscribe((event, data) => {
          send(event, event === "entry" ? { ...data, oldest: store.oldest } : data);
        });
        // The viewer marks what agents read. It gets that here because browsers allow six
        // connections per host, so with two feeds a page three open tabs would stall.
        const stopActivity = activity.subscribe((event, data) => {
          if (event === "presence") send(event, data);
          if (event === "delivery") send("read", toRead(data));
        });
        return () => {
          stopLogs();
          stopActivity();
        };
      });
    case "GET /activity-events":
      return sendEvents(activity, res, (send) => {
        send("replay", activity.recent());
        // After an erase the page draws its list again, as it does when it connects.
        return activity.subscribe((event, data) =>
          send(event === "erase" ? "replay" : event, data),
        );
      });
    case "GET /activity-state":
      return sendJson(res, 200, { presence: activity.snapshot(), deliveries: activity.recent() });
    case "DELETE /activity":
      return sendJson(res, 200, activity.clear());
    case "GET /health":
      return sendJson(res, 200, {
        ok: true,
        name: pkg.name,
        version: pkg.version,
        cursor: store.cursor,
        size: store.size,
      });
    default:
      return sendJson(res, 404, { error: "not found" });
  }
}

/**
 * What the log viewer opens with: the newest entries, up to what its page can
 * hold and well under the backlog that would drop it as a stuck reader.
 * @param {Store} store
 */
function newest(store) {
  const { entries } = store.read({ ...parseFilter(), limit: VIEWER_ENTRIES });
  let bytes = 0;
  const tooMany = entries.findLastIndex((entry) => {
    bytes += Buffer.byteLength(JSON.stringify(entry));
    return bytes > MAX_BACKLOG_BYTES / 4;
  });
  return entries.slice(tooMany + 1);
}

/** Only a browser sends these headers, and only the viewer gets past `refuseRead` with them. */
/** @param {http.IncomingMessage} req */
function sender(req) {
  return req.headers["sec-fetch-site"] || req.headers.origin ? THE_PERSON : "an HTTP client";
}

/** @param {Store} store @param {http.IncomingMessage} req @param {http.ServerResponse} res */
async function addMarker(store, req, res) {
  const body = await readBody(req);
  if (body === null) return sendJson(res, 413, { error: `body exceeds ${MAX_BODY_BYTES} bytes` });
  let label;
  try {
    ({ label } = JSON.parse(body));
  } catch {
    // Reported below, with every other body that has no label.
  }
  if (typeof label !== "string") return sendJson(res, 400, { error: "expected {label: string}" });
  sendJson(res, 200, { cursor: store.mark(label, sender(req)).seq });
}

/** Who read what, without the text. @param {import("./activity.js").ActivityDelivery} delivery */
function toRead({ client, ts, seqs }) {
  return { client, ts, seqs };
}

/**
 * Why a request may not read the buffer, or null when it may. Programs send
 * none of these headers wrong; browsers set them on behalf of whatever page is
 * asking.
 *
 * @param {http.IncomingMessage} req
 * @param {string | undefined} boundHost
 * @param {boolean} isLocal whether only this machine can connect
 * @returns {string | null}
 */
function refuseRead({ headers }, boundHost, isLocal) {
  const { host, origin } = headers;
  // DNS rebinding: a website can point its own domain at 127.0.0.1 and become
  // "same-origin", but it cannot hide that domain from the Host header.
  if (host !== undefined && !isOwnName(host, boundHost, isLocal)) {
    return `refused Host ${host}: read logs through an IP address or localhost`;
  }
  const site = headers["sec-fetch-site"];
  const foreign =
    (origin !== undefined && origin !== `http://${host}`) ||
    (site !== undefined && site !== "same-origin" && site !== "none");
  return foreign ? "refused: logs cannot be read from another origin" : null;
}

/**
 * Whether a Host header is a name nobody else can point here. Other devices may
 * also use this machine's name on the local network, which that network's DNS
 * could rebind, so a listener that only this machine can reach refuses those.
 * @param {string} hostHeader
 * @param {string | undefined} boundHost
 * @param {boolean} isLocal
 */
function isOwnName(hostHeader, boundHost, isLocal) {
  const name = hostHeader.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
  if (name === boundHost?.toLowerCase() || isIP(name.replace(/^\[(.*)\]$/, "$1"))) return true;
  if (/^(.+\.)?localhost$/.test(name)) return true;
  return !isLocal && (!name.includes(".") || /\.(local|internal)$/.test(name));
}

/** @param {http.ServerResponse} res @param {string} pathname */
async function serveFile(res, pathname) {
  const [file, type] = /** @type {string[]} */ (STATIC.get(pathname));
  const body = await readFile(new URL(file, PUBLIC_DIR));
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": "no-cache",
    // client.js has to load from apps that isolate themselves with COEP.
    "Cross-Origin-Resource-Policy": "cross-origin",
    ...(type === HTML && {
      "Content-Security-Policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    }),
  });
  res.end(body);
}

/**
 * @param {Store} store
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
async function ingest(store, req, res, url) {
  const body = await readBody(req);
  if (body === null) {
    return sendJson(res, 413, { error: `body exceeds ${MAX_BODY_BYTES} bytes` });
  }
  const { source, level } = Object.fromEntries(url.searchParams);
  const isJson = (req.headers["content-type"] ?? "").includes("json");
  /** @type {{source?: unknown, entries: unknown[]}} */
  let batch;
  try {
    batch = toBatch(JSON.parse(body));
  } catch (err) {
    if (isJson) return sendJson(res, 400, { error: `invalid body: ${errorMessage(err)}` });
    // Plain text: curl -d "something happened" "host/ingest?source=api&level=warn"
    batch = { entries: [level ? { text: body, level } : { text: body }] };
  }

  if (batch.entries.length > MAX_BATCH_ENTRIES) {
    return sendJson(res, 413, { error: `more than ${MAX_BATCH_ENTRIES} entries in one request` });
  }
  for (const item of batch.entries) {
    const isRecord = item !== null && typeof item === "object";
    const { source: own, ...record } = /** @type {Record<string, unknown>} */ (
      isRecord ? item : { text: item }
    );
    store.add({ ...fromRecord(record), source: own ?? batch.source ?? source });
  }
  sendJson(res, 200, { accepted: batch.entries.length, cursor: store.cursor });
}

/** @param {any} parsed @returns {{source?: unknown, entries: unknown[]}} */
function toBatch(parsed) {
  if (Array.isArray(parsed)) return { entries: parsed };
  if (!parsed || typeof parsed !== "object") throw new Error("expected {source, entries: [...]}");
  return Array.isArray(parsed.entries) ? parsed : { entries: [parsed] };
}

/**
 * @param {Store} store
 * @param {Activity} activity
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
async function readLogs(store, activity, res, url) {
  const params = Object.fromEntries(url.searchParams);
  rejectUnknown(params, [...FILTER_KEYS, "wait"]);
  const wait = Math.min(nonNegativeInt(params.wait, 0, "wait"), MAX_WAIT_MS);
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  const { entries, satisfied, searched, ...page } = await store.wait(
    parseFilter(params, store.cursor),
    wait,
    gone.signal,
  );
  activity.noteRead("an HTTP client", seqRanges(entries));
  sendJson(res, 200, {
    ...page,
    count: entries.filter((entry) => !entry.marker).length,
    timed_out: wait > 0 && !satisfied,
    entries,
  });
}

/**
 * Opens a server-sent event feed for the web UI. `start` replays what exists,
 * subscribes to what follows and returns its cleanup.
 *
 * @param {Activity} activity
 * @param {http.ServerResponse} res
 * @param {(send: SendEvent) => () => void} start
 */
function sendEvents(activity, res, start) {
  const viewer = activity.open("viewer");
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  /** @type {SendEvent} */
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (res.writableLength > MAX_BACKLOG_BYTES) res.destroy();
  };
  send("presence", activity.snapshot());
  const stop = start(send);
  const heartbeat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
  heartbeat.unref();
  res.on("close", () => {
    clearInterval(heartbeat);
    stop();
    viewer.close();
  });
}

/**
 * WebSocket event stream: every entry that passes the filter is one text frame,
 * sent the moment it arrives. Starts from `after` when given, otherwise from
 * now. `until=<regex>` closes the stream after the matching entry, so a watcher
 * ends on its own. Built for Claude Code's Monitor tool and the `tail` command.
 *
 * @param {Store} store
 * @param {Activity} activity
 * @param {Refusal} refuse
 * @param {http.IncomingMessage} req
 * @param {Duplex} socket
 * @param {Buffer} head
 */
function stream(store, activity, refuse, req, socket, head) {
  const { pathname, searchParams } = requestUrl(req);
  if (pathname !== "/stream") return refuseUpgrade(socket, "404 Not Found");
  const refusal = refuse(req);
  if (refusal) return refuseUpgrade(socket, "403 Forbidden", refusal);

  const params = Object.fromEntries(searchParams);
  rejectUnknown(params, [...FILTER_KEYS, "format", "max_chars"]);
  const maxChars = nonNegativeInt(params.max_chars, DEFAULT_MAX_CHARS, "max_chars");
  const filter = parseFilter({ after: store.cursor, ...params, limit: MAX_LIMIT }, store.cursor);

  const replay = store.read(filter); // may refuse the filter, so before accepting
  const ws = acceptWebSocket(req, socket, head, MAX_BACKLOG_BYTES);
  if (!ws) return;
  const watcher = activity.open("stream");
  ws.onClose(watcher.close);
  const { erases } = activity;
  /** @param {import("./store.js").Entry} entry @param {boolean} ended */
  const emit = (entry, ended) => {
    if (ws.closed) return;
    const text =
      params.format === "json" ? formatJson(entry) : formatEntries([entry], { maxChars });
    ws.send(text);
    const seqs = seqRanges([entry]);
    activity.noteRead("a watch", seqs);
    activity.deliver({
      channel: "stream",
      client: watcher.id,
      tool: "monitor",
      // The patterns of a watch that outlives an erase can quote what was erased.
      args: erases === activity.erases ? params : {},
      text,
      seqs,
      error: false,
    });
    if (ended) ws.close(1000, "until matched");
  };
  const judge = createJudge(filter);
  const last = filter.until && replay.satisfied ? replay.entries.at(-1) : null;
  for (const entry of replay.entries) emit(entry, entry === last);
  ws.onClose(
    store.subscribe((event, entry) => {
      if (event !== "entry") return;
      try {
        const { matched, ended } = judge(entry);
        if (matched) emit(entry, ended);
      } catch (err) {
        ws.close(1008, errorMessage(err));
      }
    }),
  );
}

/** @param {Duplex} socket @param {string} status @param {string} [body] */
function refuseUpgrade(socket, status, body = "") {
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${body}`);
}

/** @param {http.IncomingMessage} req */
function requestUrl(req) {
  return new URL(`http://localhost${req.url}`);
}

/**
 * The request body, or null if it exceeds the limit. An oversized body is
 * discarded as it arrives and answered at its end: a sender that is still
 * writing when the connection closes never reads why it was refused.
 * @param {http.IncomingMessage} req
 * @returns {Promise<string | null>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    let chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else chunks = [];
    });
    req.on("end", () => {
      resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

/** @param {http.Server} server @param {number} port @param {string} host @returns {Promise<void>} */
function bind(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** @param {number} port */
async function assertFree(port) {
  const probe = http.createServer();
  await bind(probe, port, DEFAULT_HOST);
  await new Promise((resolve) => probe.close(resolve));
}

/** @param {string} host @returns {string} */
function urlHost(host) {
  return isIP(host) === 6 ? `[${host}]` : host;
}

/** @param {http.ServerResponse} res */
function allowAnyOrigin(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}
