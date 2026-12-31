// tiny-log-mcp browser drop-in. Load it from the listener so it knows where to send:
//   <script src="http://127.0.0.1:7710/client.js" data-source="web"></script>
// Forwards console.*, uncaught errors, unhandled rejections and failed resource loads
// to /ingest in batches. The real console still gets every call first, and nothing
// here throws into the app. While the listener is down it keeps the newest logs and
// retries; the browser itself reports those failed requests in DevTools.
(() => {
  const script = globalThis.document?.currentScript; // absent in workers
  // Bundled or imported, there is no script URL and so no listener to send to.
  if (!script?.src || window.__tinyLog) return;
  window.__tinyLog = true;

  const endpoint = `${new URL(script.src).origin}/ingest`;
  const source = script.dataset.source || "web";
  // Apps wrap and mock fetch, and their wrappers log. Keep the original.
  const post = window.fetch.bind(window);

  const FLUSH_MS = 250;
  const RETRY_MS = 5000;
  const MAX_PENDING = 5000; // entries kept while the listener is down
  const MAX_MESSAGE = 20_000; // characters
  const MAX_REQUEST = 1_000_000; // bytes; the server accepts 5 MiB
  const MAX_LEAVING = 60_000; // bytes; browsers cap keepalive bodies at 64 KiB
  const MAX_NODES = 5000; // values serialized per logged object

  let pending = []; // serialized entries
  let timer = null;

  const schedule = (delay) => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, delay);
  };

  const send = (level, message, meta) => {
    if (message.includes(endpoint)) return; // a fetch wrapper logging our own request
    const extra = message.length - MAX_MESSAGE;
    const text = extra > 0 ? `${message.slice(0, MAX_MESSAGE)}… [+${extra} chars]` : message;
    pending.push(JSON.stringify({ level, message: text, ts: new Date().toISOString(), meta }));
    schedule(FLUSH_MS);
  };

  const deliver = (entries, keepalive) =>
    // text/plain needs no CORS preflight, which would double every request.
    post(endpoint, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: `{"source":${JSON.stringify(source)},"entries":[${entries.join(",")}]}`,
      keepalive,
    });

  const flush = () => {
    const queue = pending;
    pending = [];
    while (queue.length > 0) {
      let count = 0;
      for (let size = 0; count < queue.length; count++) {
        size += byteLength(queue[count]);
        if (count > 0 && size > MAX_REQUEST) break;
      }
      const entries = queue.splice(0, count);
      deliver(entries, false).catch(() => retryLater(entries));
    }
  };

  const retryLater = (entries) => {
    pending = [...entries, ...pending].slice(-MAX_PENDING);
    schedule(RETRY_MS);
  };

  // A page on its way out gets one small request, so the newest entries go first.
  // A hidden page may come back, so it sends the others the usual way.
  const flushLeaving = (closing) => {
    let start = pending.length;
    for (let size = 0; start > 0; start--) {
      size += byteLength(pending[start - 1]);
      if (size > MAX_LEAVING) break;
    }
    const entries = pending.splice(start);
    if (!closing) flush();
    else if (start > 0) {
      pending = [];
      const message = `[tiny-log] ${start} older entries were lost when the page closed`;
      entries.unshift(JSON.stringify({ level: "warn", message }));
    }
    if (entries.length > 0) deliver(entries, true).catch(() => retryLater(entries));
  };

  const byteLength = (text) => new Blob([text]).size;

  /** Values JSON would drop or turn into {}; undefined for everything else. */
  const describeLeaf = (value) => {
    if (value === undefined) return "undefined";
    if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
    if (typeof value === "symbol" || value instanceof RegExp) return String(value);
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "number" && !Number.isFinite(value)) return String(value);
    if (value instanceof Error) return describeError(value);
    // Only the opening tag: React hangs its whole tree off every element.
    if (value instanceof Element) return value.cloneNode(false).outerHTML;
    if (value instanceof Node || value === window) return String(value);
    return undefined;
  };

  const describeError = (error) => {
    const summary = `${error.name}: ${error.message}`;
    // Chrome starts the stack with the summary; Firefox and Safari leave it out.
    const stack = error.stack || "";
    const parts = [stack.includes(error.message) ? stack || summary : `${summary}\n${stack}`];
    if (error.cause !== undefined) parts.push(`Caused by: ${describe(error.cause)}`);
    for (const inner of error.errors ?? []) parts.push(`- ${describe(inner)}`);
    return parts.join("\n");
  };

  const describe = (value) => {
    if (typeof value === "string") return value;
    try {
      const leaf = describeLeaf(value);
      if (leaf !== undefined) return leaf;
      const ancestors = [];
      let nodes = 0;
      return JSON.stringify(value, function (_key, item) {
        if (++nodes > MAX_NODES) return undefined;
        const text = describeLeaf(item);
        if (text !== undefined) return text;
        if (item === null || typeof item !== "object") return item;
        // Only an object inside itself is circular; the same object twice is not.
        while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
        if (ancestors.includes(item)) return "[Circular]";
        const plain = item instanceof Map || item instanceof Set ? [...item] : item;
        ancestors.push(plain);
        return plain;
      });
    } catch (error) {
      return `[unreadable value: ${error?.message}]`;
    }
  };

  /** Joins console arguments the way DevTools prints them, %-specifiers included. */
  const format = (args) => {
    const rest = [...args];
    let head = "";
    if (typeof rest[0] === "string" && rest.length > 1) {
      head = rest.shift().replace(/%([sdifoOc%])/g, (match, type) => {
        if (type === "%") return "%";
        if (rest.length === 0) return match;
        const value = rest.shift();
        if (type === "c") return ""; // CSS
        if (type === "d" || type === "i") return String(Number.parseInt(value, 10));
        return type === "f" ? String(Number.parseFloat(value)) : describe(value);
      });
      if (rest.length === 0) return head;
      head += " ";
    }
    return head + rest.map(describe).join(" ");
  };

  const wrap = (method, forward) => {
    const original = console[method];
    if (typeof original !== "function") return;
    console[method] = (...args) => {
      original.apply(console, args);
      try {
        forward(args);
      } catch {
        // Logging must never break the app.
      }
    };
  };
  for (const level of ["log", "info", "debug", "warn", "error", "trace"]) {
    wrap(level, (args) => send(level, format(args)));
  }
  wrap("assert", ([ok, ...args]) => {
    if (!ok) send("error", `Assertion failed: ${format(args)}`);
  });

  // Capture, because resource load failures do not bubble.
  window.addEventListener(
    "error",
    ({ target, error, message, filename, lineno, colno }) => {
      if (target instanceof Element) {
        // Query strings may hold tokens.
        const tag = describe(target).replace(/\?[^\s"]+/g, "?…");
        return send("error", `Failed to load ${tag}`);
      }
      if (error) return send("error", `Uncaught ${describe(error)}`);
      send("error", `Uncaught ${message}`, { file: filename, line: lineno, col: colno });
    },
    true,
  );
  window.addEventListener("unhandledrejection", ({ reason }) => {
    send("error", `Unhandled promise rejection: ${describe(reason)}`);
  });
  window.addEventListener("pagehide", () => flushLeaving(true));
  // Fires after pagehide, so it also catches what the app logs while closing.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushLeaving(false);
  });

  // Tells a watching agent that a reload finished. No query string here either.
  send("info", `[tiny-log] page online: ${location.pathname}`);
})();
