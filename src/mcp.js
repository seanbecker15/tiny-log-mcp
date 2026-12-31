import { setTimeout as sleep } from "node:timers/promises";
import pkg from "../package.json" with { type: "json" };
import { createActivity, seqRanges } from "./activity.js";
import {
  DEFAULT_LIMIT,
  FilterError,
  MAX_LIMIT,
  nonNegativeInt,
  parseFilter,
  rejectUnknown,
} from "./filter.js";
import { DEFAULT_MAX_CHARS, formatEntries, formatHeader } from "./format.js";
import { INVALID_PARAMS, RpcError, serveStdio } from "./jsonrpc.js";
import { LEVELS } from "./levels.js";
import { describeListener, describeWiring, INSTRUCTIONS, LOG_IMPLEMENTATIONS } from "./prompts.js";
import { DEFAULT_HOST, DEFAULT_PORT, MAX_WAIT_MS, startServer } from "./server.js";
import { errorMessage } from "./util.js";

/** Under Codex's 60-second limit on tool calls, so a wait ends with an answer there too. */
const DEFAULT_TIMEOUT_MS = 50_000;
const DEFAULT_SETTLE_MS = 500;
const MAX_SETTLE_MS = 30_000;
/** Newest first. The tools-only surface is the same in all of them. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** @typedef {import("./store.js").Store} Store */
/** @typedef {import("./server.js").Listener} Listener */
/** @typedef {{port?: number, host?: string}} BindOptions */
/** @typedef {{title?: string, readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint?: boolean}} ToolAnnotations */
/**
 * @typedef {object} Tool
 * @property {string} name
 * @property {string} description
 * @property {{type: "object", properties: Record<string, any>, additionalProperties: false}} inputSchema
 * @property {ToolAnnotations} annotations
 * @property {boolean} [readsLogs] its result is recorded on the activity page
 * @property {(args: Record<string, any>, signal: AbortSignal) => Promise<string | {text: string, seqs: import("./activity.js").SeqRange[]}>} handler
 */

const FILTER_PROPERTIES = {
  after: {
    type: "integer",
    minimum: 0,
    description: "Only entries with seq greater than this cursor (returned by every read).",
  },
  before: {
    type: "integer",
    minimum: 0,
    description: "Only entries with seq less than this. Pages back through older matches.",
  },
  level_min: {
    type: "string",
    enum: LEVELS,
    description: "Minimum severity to include. Levels from any logger are normalized onto these.",
  },
  include: {
    type: "string",
    description: "Case-insensitive regex the text or metadata must match.",
  },
  exclude: {
    type: "string",
    description: 'Case-insensitive regex that drops matching entries, e.g. "hmr|vite|GET /health".',
  },
  source: {
    type: "string",
    description: 'Case-insensitive regex on the reporting source, e.g. "api" or "web|ios".',
  },
};

/** Paging back makes no sense for a wait. */
const { before: _, ...WAIT_FILTER_PROPERTIES } = FILTER_PROPERTIES;

const OUTPUT_PROPERTIES = {
  limit: {
    type: "integer",
    minimum: 1,
    maximum: MAX_LIMIT,
    description: `Max entries to return (newest kept). Default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}.`,
  },
  max_chars: {
    type: "integer",
    minimum: 0,
    description: `Truncate each entry's text to this many chars. Default ${DEFAULT_MAX_CHARS}; 0 = no truncation.`,
  },
};

/**
 * Builds the MCP tool set over a store and its HTTP listener.
 *
 * @param {{store: Store, defaults?: BindOptions}} deps
 */
export function createTools({ store, defaults = {} }) {
  /** @type {Listener | null} */
  let listener = null;
  const activity = createActivity();

  /** Binds run one at a time: parallel tool calls must not open two listeners. */
  /** @type {Promise<unknown>} */
  let binding = Promise.resolve();

  /** @param {BindOptions} [options] @returns {Promise<Listener>} */
  function ensureListener(options = {}) {
    const next = binding.then(() => bind(options));
    binding = next.catch(() => {});
    return next;
  }

  /** @param {BindOptions} options @returns {Promise<Listener>} */
  async function bind({ port, host }) {
    const want = {
      port: port ?? listener?.requestedPort ?? defaults.port ?? DEFAULT_PORT,
      // Models fill optional strings with "", which would bind every interface.
      host: host || listener?.host || defaults.host || DEFAULT_HOST,
    };
    // Asking again for a port that was busy must not move the listener again, and
    // any port will do for 0.
    const samePort = [0, listener?.requestedPort, listener?.port].includes(want.port);
    if (listener && samePort && want.host === listener.host) return listener;

    const previous = listener;
    listener = null;
    await previous?.close();
    try {
      listener = await startServer(store, { ...want, activity });
    } catch (err) {
      if (previous) {
        const { port, host } = previous;
        listener = await startServer(store, { port, host, activity });
      }
      throw err;
    }
    return listener;
  }

  /** @type {Tool[]} */
  const tools = [
    {
      name: "listen",
      description:
        "Start (or report) the local log listener: returns its URL, the current cursor, and the " +
        "stream address to watch with Monitor. Call this first and leave host unset for normal " +
        "local development. Change the interface only for an explicit same-network device test. " +
        "For how to wire the app, call hint.",
      inputSchema: {
        type: "object",
        properties: {
          port: {
            type: "integer",
            minimum: 0,
            maximum: 65535,
            description: `Port to bind. Default ${DEFAULT_PORT}; falls back to a free port if busy.`,
          },
          host: {
            type: "string",
            description: `Interface to bind. Omit for the recommended local-only default (${DEFAULT_HOST}); change only when the user explicitly requests same-network device testing.`,
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: "Start log listener",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler({ port, host }) {
        const current = await ensureListener({ port, host });
        return describeListener(current, store.cursor, await portOwner(current));
      },
    },
    {
      name: "hint",
      description:
        "The wiring recipe for a web app: pass logs (wrapper: the app has its own logger " +
        "module/class | native: it logs straight with console.* | none: it barely logs) and get " +
        "the exact steps and snippets. Backend/terminal processes need no hint — pipe their stdout.",
      inputSchema: {
        type: "object",
        properties: {
          logs: {
            type: "string",
            enum: LOG_IMPLEMENTATIONS,
            description:
              "wrapper: a shared logger module/class exists; native: plain console.*; none: the code barely logs.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: "Get log wiring recipe",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler({ logs }) {
        const current = await ensureListener();
        return describeWiring(current.url, logs);
      },
    },
    {
      name: "read_logs",
      description:
        "Read buffered logs, oldest first, as compact text. Returns a cursor; pass it back as " +
        "`after` to read only what arrived since. Filter aggressively for signal.",
      inputSchema: {
        type: "object",
        properties: { ...FILTER_PROPERTIES, ...OUTPUT_PROPERTIES },
        additionalProperties: false,
      },
      annotations: {
        title: "Read buffered logs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      readsLogs: true,
      async handler(args) {
        return formatPage(store.read(parseFilter(args, store.cursor)), args);
      },
    },
    {
      name: "await_logs",
      description:
        "Block until matching logs arrive, then return them. Use while the user reproduces " +
        "something. Pass the last cursor as `after`; without it, a match already in the buffer " +
        "returns at once. Give `until` a regex for the line that ends " +
        "what you are waiting for and you get everything up to it in one call; `settle_ms` keeps " +
        "collecting briefly after the first match so a burst comes back together. Waits up to " +
        `${MAX_WAIT_MS / 60_000} minutes — use long waits when a human is driving.`,
      inputSchema: {
        type: "object",
        properties: {
          ...WAIT_FILTER_PROPERTIES,
          ...OUTPUT_PROPERTIES,
          until: {
            type: "string",
            description:
              "Case-insensitive regex for the line that ends the wait. include and level_min " +
              "cannot hide it; exclude and source can. Returns everything collected through it.",
          },
          settle_ms: {
            type: "integer",
            minimum: 0,
            maximum: MAX_SETTLE_MS,
            description: `After the first match, keep collecting for this long. Default ${DEFAULT_SETTLE_MS}; ignored with until.`,
          },
          timeout_ms: {
            type: "integer",
            minimum: 0,
            maximum: MAX_WAIT_MS,
            description: `How long to wait. Default ${DEFAULT_TIMEOUT_MS}, max ${MAX_WAIT_MS}.`,
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: "Wait for matching logs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      readsLogs: true,
      async handler(args, signal) {
        const filter = parseFilter(args, store.cursor);
        const timeout = Math.min(args.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_WAIT_MS);
        const settle = Math.min(args.settle_ms ?? DEFAULT_SETTLE_MS, MAX_SETTLE_MS);
        const startedAt = store.cursor;

        let page = await store.wait(filter, timeout, signal);
        if (page.satisfied && !filter.until && settle > 0) {
          await sleep(settle, undefined, { signal });
          page = store.read(filter);
        }
        const buffered = !filter.after && (page.entries.at(-1)?.seq ?? Infinity) <= startedAt;
        return formatPage(page, { ...args, waited: true, buffered });
      },
    },
    {
      name: "clear_logs",
      description:
        "Discard all buffered logs (the cursor keeps counting). Prefer `after` cursors when " +
        "other agents may be reading; use this to reset before an isolated reproduction.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "Clear buffered logs",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler() {
        const { cleared, cursor } = store.clear();
        return `Cleared ${cleared} entries. Cursor is ${cursor}.`;
      },
    },
  ];

  return {
    tools,
    ensureListener,
    activity,
    async close() {
      await binding;
      await listener?.close();
      listener = null;
    },
  };
}

/**
 * JSON-RPC method handlers implementing the MCP tools-only surface.
 * @param {ReturnType<typeof createTools>} toolset
 * @returns {Record<string, import("./jsonrpc.js").Handler>}
 */
export function createHandlers({ tools, activity }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  let clientName = "MCP client";
  return {
    initialize: async (params) => {
      clientName = params.clientInfo?.name || clientName;
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion)
          ? params.protocolVersion
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: pkg.name, version: pkg.version },
        instructions: INSTRUCTIONS,
      };
    },
    ping: async () => ({}),
    "tools/list": async () => ({
      tools: tools.map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        annotations,
      })),
    }),
    "tools/call": async ({ name, arguments: args }, { signal }) => {
      const tool = byName.get(name);
      if (!tool)
        throw new RpcError(
          INVALID_PARAMS,
          `unknown tool: ${name}. Available: ${[...byName.keys()].join(", ")}`,
        );
      const waiting = name === "await_logs" ? activity.open("wait") : null;
      let text;
      /** @type {import("./activity.js").SeqRange[]} */
      let seqs = [];
      let error = false;
      try {
        const result = await tool.handler(checkArgs(tool, args ?? {}), signal);
        if (typeof result === "string") text = result;
        else ({ text, seqs } = result);
      } catch (err) {
        text = errorMessage(err);
        error = true;
      } finally {
        waiting?.close();
      }
      if (tool.readsLogs && !signal.aborted) {
        const client = waiting ? `${clientName} · ${waiting.id}` : clientName;
        activity.deliver({
          channel: "mcp",
          client,
          tool: name,
          args: args ?? {},
          text,
          seqs,
          error,
        });
      }
      return { content: [{ type: "text", text }], ...(error && { isError: true }) };
    },
  };
}

/**
 * Checks arguments against the tool's own schema. Clients do not all do this,
 * and an ignored argument looks to the agent like one that worked.
 * @param {Tool} tool
 * @param {Record<string, unknown>} args
 * @returns {Record<string, any>}
 */
function checkArgs({ inputSchema: { properties } }, args) {
  rejectUnknown(args, Object.keys(properties));
  /** @type {Record<string, any>} */
  const checked = { ...args };
  for (const [name, { type }] of Object.entries(properties)) {
    const value = args[name] ?? undefined;
    if (type === "integer") checked[name] = integerOrMissing(value, name);
    else if (value !== undefined && typeof value !== "string") {
      throw new FilterError(`${name} must be a string`);
    }
  }
  return checked;
}

/** @param {unknown} value @param {string} name @returns {number | undefined} */
function integerOrMissing(value, name) {
  const n = nonNegativeInt(value, -1, name);
  return n === -1 ? undefined : n;
}

/**
 * Runs the MCP server over stdio until stdin closes.
 * @param {{store: Store, defaults?: BindOptions, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream}} options
 */
export async function runMcp({ store, defaults, input, output }) {
  const toolset = createTools({ store, defaults });
  // Bind eagerly so an app wired to a pinned port can start sending before the
  // agent calls `listen`; the tool still reports the actual port.
  try {
    await toolset.ensureListener();
  } catch (err) {
    process.stderr.write(`tiny-log-mcp: listener not started (${errorMessage(err)})\n`);
  }
  await serveStdio({ input, output, handlers: createHandlers(toolset) });
  await toolset.close();
}

/**
 * @param {import("./store.js").Page} page
 * @param {{after?: number, until?: string, before?: number, max_chars?: number, waited?: boolean, buffered?: boolean}} request
 */
function formatPage(page, request) {
  const header = formatHeader(page, request);
  const body = formatEntries(page.entries, { maxChars: request.max_chars });
  return { text: body ? `${header}\n${body}` : header, seqs: seqRanges(page.entries) };
}

/**
 * Who holds the port the listener wanted. An app wired to that port is sending
 * its logs there, which looks to this session like an app that never logs.
 * @param {Listener} listener
 * @returns {Promise<"nobody" | "tiny-log" | "other">}
 */
async function portOwner({ port, requestedPort }) {
  if (requestedPort === 0 || requestedPort === port) return "nobody";
  try {
    const res = await fetch(`http://${DEFAULT_HOST}:${requestedPort}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    const { name } = await res.json();
    return name === pkg.name ? "tiny-log" : "other";
  } catch {
    return "other";
  }
}
