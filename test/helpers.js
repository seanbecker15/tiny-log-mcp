import { Writable } from "node:stream";
import { startServer } from "../src/server.js";
import { createStore } from "../src/store.js";

/** A listener on a free port. @param {object} [options] */
export async function startListener(options) {
  const store = createStore();
  const listener = await startServer(store, { port: 0, ...options });
  return { store, listener, ingest: (body, init) => ingest(listener.url, body, init) };
}

/** POSTs a JSON body to a listener's /ingest. */
export function ingest(url, body, init) {
  return fetch(`${url}/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });
}

/** Resolves once `count` observers of `kind` (streams, waits, viewers) are connected. */
export function observers(activity, kind, count) {
  return new Promise((resolve) => {
    const check = () => {
      if (activity.snapshot()[kind] !== count) return false;
      stop();
      resolve();
      return true;
    };
    const stop = activity.subscribe(check);
    check();
  });
}

/** A writable that keeps what it is given. */
export function collector() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

/** Fails instead of hanging the suite. */
export function within(ms, promise, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
