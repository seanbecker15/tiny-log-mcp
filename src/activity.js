export const DEFAULT_ACTIVITY_CAPACITY = 200;
/** Deliveries can be megabytes each, so counting them is not enough. */
const MAX_TRANSCRIPT_CHARS = 8 * 1024 * 1024;

/**
 * @typedef {object} ActivityDelivery
 * @property {number} id
 * @property {string} ts
 * @property {"mcp" | "stream"} channel
 * @property {string} client
 * @property {string} tool
 * @property {Record<string, unknown>} args
 * @property {string} text
 * @property {SeqRange[]} seqs the entries in `text`
 * @property {boolean} error
 */

/** @typedef {[first: number, last: number]} SeqRange */

/** @typedef {"stream" | "wait" | "viewer"} ActivityConnectionKind */
/** @typedef {(event: "presence" | "delivery" | "clear", payload: any) => void} ActivitySubscriber */
/** @typedef {ReturnType<typeof createActivity>} Activity */

/**
 * The entries of one read, with neighbors joined into ranges.
 * @param {import("./store.js").Entry[]} entries
 * @returns {SeqRange[]}
 */
export function seqRanges(entries) {
  /** @type {SeqRange[]} */
  const ranges = [];
  for (const { seq } of entries) {
    const last = ranges.at(-1);
    if (last && last[1] === seq - 1) last[1] = seq;
    else ranges.push([seq, seq]);
  }
  return ranges;
}

/**
 * Tracks active observers and a bounded, in-memory transcript of what log
 * payloads were delivered to agents. This is deliberately separate from the
 * log store: clearing application logs does not rewrite the observation trail.
 */
export function createActivity({ capacity = DEFAULT_ACTIVITY_CAPACITY } = {}) {
  /** @type {ActivityDelivery[]} */
  let deliveries = [];
  let totalChars = 0;
  let deliveryId = 0;
  let clientId = 0;
  const counts = { stream: 0, wait: 0, viewer: 0 };
  /** @type {Set<ActivitySubscriber>} */
  const subscribers = new Set();

  const snapshot = () => ({
    monitors: counts.stream + counts.wait,
    streams: counts.stream,
    waits: counts.wait,
    viewers: counts.viewer,
  });

  /** @param {"presence" | "delivery" | "clear"} event @param {unknown} payload */
  const publish = (event, payload) => {
    for (const notify of subscribers) notify(event, payload);
  };

  /** @param {ActivityConnectionKind} kind */
  function open(kind) {
    const id = `${kind}-${++clientId}`;
    let closed = false;
    counts[kind]++;
    publish("presence", snapshot());
    return {
      id,
      close() {
        if (closed) return;
        closed = true;
        counts[kind]--;
        publish("presence", snapshot());
      },
    };
  }

  /** @param {Omit<ActivityDelivery, "id" | "ts">} input */
  function deliver(input) {
    const delivery = {
      id: ++deliveryId,
      ts: new Date().toISOString(),
      ...input,
    };
    deliveries.push(delivery);
    totalChars += delivery.text.length;
    while (
      deliveries.length > 1 &&
      (deliveries.length > capacity || totalChars > MAX_TRANSCRIPT_CHARS)
    ) {
      totalChars -= /** @type {ActivityDelivery} */ (deliveries.shift()).text.length;
    }
    publish("delivery", delivery);
    return delivery;
  }

  function clear() {
    const cleared = deliveries.length;
    deliveries = [];
    totalChars = 0;
    publish("clear", { cleared });
    return { cleared };
  }

  /** @param {ActivitySubscriber} notify */
  function subscribe(notify) {
    subscribers.add(notify);
    return () => subscribers.delete(notify);
  }

  return {
    open,
    deliver,
    clear,
    subscribe,
    snapshot,
    recent: () => deliveries.slice(),
  };
}
