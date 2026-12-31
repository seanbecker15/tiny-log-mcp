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
 * @property {boolean} [erased] the text went with the logs; who read and when stays
 */

/** @typedef {[first: number, last: number]} SeqRange */

/** @typedef {"stream" | "wait" | "viewer"} ActivityConnectionKind */
/** @typedef {(event: "presence" | "delivery" | "clear" | "erase", payload: any) => void} ActivitySubscriber */
/** @typedef {ReturnType<typeof createActivity>} Activity */

/**
 * The logs of one read, with neighbors joined into ranges. Markers are not logs.
 * @param {import("./store.js").Entry[]} entries
 * @returns {SeqRange[]}
 */
export function seqRanges(entries) {
  /** @type {SeqRange[]} */
  const ranges = [];
  for (const { seq, marker } of entries) {
    if (marker) continue;
    const last = ranges.at(-1);
    if (last && last[1] === seq - 1) last[1] = seq;
    else ranges.push([seq, seq]);
  }
  return ranges;
}

/**
 * Tracks active observers and a bounded, in-memory transcript of what log
 * payloads were delivered to agents. Erasing the logs takes the copies in here
 * too, and leaves who read which entries and when.
 */
export function createActivity({ capacity = DEFAULT_ACTIVITY_CAPACITY } = {}) {
  /** @type {ActivityDelivery[]} */
  let deliveries = [];
  let totalChars = 0;
  let deliveryId = 0;
  let clientId = 0;
  const counts = { stream: 0, wait: 0, viewer: 0 };
  /** The newest log each reader was given. Outlives the transcript, so an erase can name them all. */
  /** @type {Map<string, number>} */
  const readers = new Map();
  let erases = 0;
  /** @type {Set<ActivitySubscriber>} */
  const subscribers = new Set();

  const snapshot = () => ({
    monitors: counts.stream + counts.wait,
    streams: counts.stream,
    waits: counts.wait,
    viewers: counts.viewer,
  });

  /** @param {"presence" | "delivery" | "clear" | "erase"} event @param {unknown} payload */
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

  /** Notes who was given which logs, at the moment they were read. */
  /** @param {string} reader @param {SeqRange[]} seqs */
  function noteRead(reader, seqs) {
    const last = seqs.at(-1)?.[1];
    if (last) readers.set(reader, Math.max(last, readers.get(reader) ?? 0));
  }

  /** Removes what was delivered, and the arguments, which can quote it. */
  function erase() {
    erases++;
    deliveries = deliveries.map((delivery) => ({ ...delivery, args: {}, text: "", erased: true }));
    totalChars = 0;
    publish("erase", deliveries.slice());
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
    erase,
    noteRead,
    /** Who was given any log from `seq` on. @param {number} seq */
    readersSince: (seq) => [...readers].filter(([, last]) => last >= seq).map(([name]) => name),
    /** Goes up with each erase, so what was asked before one can be told from what came after. */
    get erases() {
      return erases;
    },
    subscribe,
    snapshot,
    recent: () => deliveries.slice(),
  };
}

/**
 * Erases the logs and the copies of them in the transcript. The transcript goes
 * first: a watcher is sent the marker that follows, and that is worth keeping.
 * @param {import("./store.js").Store} store
 * @param {Activity} activity
 * @param {string} by
 */
export function eraseLogs(store, activity, by) {
  const readers = activity.readersSince(store.oldest);
  activity.erase();
  return { ...store.erase(by), readers };
}
