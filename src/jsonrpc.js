import { createInterface } from "node:readline";
import { errorMessage } from "./util.js";

/** A JSON-RPC error with a protocol error code. */
export class RpcError extends Error {
  /** @param {number} code @param {string} message @param {unknown} [data] */
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

/** @typedef {(params: any, context: {signal: AbortSignal}) => Promise<unknown>} Handler */

/**
 * Serves newline-delimited JSON-RPC 2.0 over a pair of streams — the MCP stdio
 * transport. Notifications (no `id`) run their handler, if any, and get no
 * reply. A request's `signal` aborts when the client cancels it
 * (`notifications/cancelled`) or disconnects; a cancelled request gets no reply.
 *
 * @param {object} options
 * @param {NodeJS.ReadableStream} [options.input]
 * @param {NodeJS.WritableStream} [options.output]
 * @param {Record<string, Handler>} options.handlers
 * @returns {Promise<void>} resolves when the input stream ends.
 */
export function serveStdio({ input = process.stdin, output = process.stdout, handlers }) {
  /** @type {Map<unknown, AbortController>} */
  const inFlight = new Map();
  /** @param {unknown} message */
  const write = (message) => output.write(`${JSON.stringify(message)}\n`);

  /** @param {any} message */
  const dispatch = async (message) => {
    if (Array.isArray(message)) {
      return write(errorResponse(null, INVALID_REQUEST, "batch requests are not supported"));
    }
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return write(errorResponse(message?.id ?? null, INVALID_REQUEST, "invalid request"));
    }
    const { id, method, params } = message;
    if (method === undefined) return; // a reply; this server never sends requests
    if (method === "notifications/cancelled") return inFlight.get(params?.requestId)?.abort();
    const isNotification = id === undefined;
    if (!Object.hasOwn(handlers, method)) {
      if (isNotification) return;
      return write(errorResponse(id, METHOD_NOT_FOUND, `method not found: ${method}`));
    }
    const controller = new AbortController();
    if (!isNotification) inFlight.set(id, controller);
    let reply;
    try {
      const result = await handlers[method](params ?? {}, { signal: controller.signal });
      reply = { jsonrpc: "2.0", id, result: result ?? {} };
    } catch (err) {
      const { code, data } =
        err instanceof RpcError ? err : { code: INTERNAL_ERROR, data: undefined };
      reply = errorResponse(id, code, errorMessage(err), data);
    }
    if (isNotification) return;
    inFlight.delete(id);
    if (!controller.signal.aborted) write(reply);
  };

  return new Promise((resolve) => {
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on("line", (line) => {
      if (line.trim() === "") return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return write(errorResponse(null, PARSE_ERROR, "parse error"));
      }
      dispatch(message);
    });
    lines.on("close", () => {
      for (const controller of inFlight.values()) controller.abort();
      resolve();
    });
  });
}

/** @param {unknown} id @param {number} code @param {string} message @param {unknown} [data] */
function errorResponse(id, code, message, data) {
  /** @type {{code: number, message: string, data?: unknown}} */
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}
