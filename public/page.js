/** What both pages share: the connection, following the newest row, clearing, folding, time. */

const FOLD_LINES = 14;
const FOLD_CHARS = 1500;
/** An armed button goes back to safe if nobody confirms. */
const ARMED_MS = 4000;

const root = document.documentElement;

/** @param {string} tag @param {string} className @param {...(string | Node)} children */
export function el(tag, className, ...children) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

/** The reader's own clock. Tooltips add `utc`, which is what agents quote. */
export function clock(ts) {
  return new Date(ts).toTimeString().slice(0, 8);
}

export function utc(ts) {
  return `${ts.slice(0, 10)} ${ts.slice(11, 23)} UTC`;
}

/**
 * Opens a server-sent event feed. Each connection starts with a `replay` of what
 * exists, which replaces whatever the page shows.
 *
 * @param {string} url
 * @param {Record<string, (data: any) => void>} handlers by event name
 */
export function connect(url, handlers) {
  const feed = new EventSource(url);
  for (const [event, handle] of Object.entries({ presence: showPresence, ...handlers })) {
    feed.addEventListener(event, ({ data }) => handle(JSON.parse(data)));
  }
  feed.onopen = () => showConnection("live");
  feed.onerror = () => showConnection("offline");
}

function showConnection(state) {
  if (root.dataset.connection === state) return;
  root.dataset.connection = state;
  // Announced to screen readers; CSS shows it to everyone else only when offline.
  document.getElementById("connection").textContent = state;
}

function showPresence({ monitors, streams, waits, viewers }) {
  const nav = document.getElementById("presence");
  const watching = `${streams} streaming, ${waits} waiting`;
  nav.dataset.count = monitors || "";
  nav.title = `What agents read · ${watching}`;
  const summary = document.getElementById("watching");
  if (!summary) return;
  summary.textContent = monitors ? watching : "0 watching";
  summary.title = `Pages open: ${viewers}`;
}

/**
 * Keeps the page at the newest row. Scrolling away pauses that, returning to
 * the bottom resumes it, however the reader scrolls. While paused, the button
 * shows how many rows arrived below and jumps to them.
 *
 * @param {HTMLElement} list
 */
export function follow(list) {
  const button = document.getElementById("newest");
  let following = true;
  let missed = 0;
  /** Where `pause` left the page. Its own scroll event must not resume following. */
  let pausedAt = -1;

  function set(next) {
    following = next;
    button.hidden = next;
    if (next) missed = 0;
    button.dataset.count = missed ? missed.toLocaleString() : "";
    button.title = missed ? `Newest, ${missed} new` : "Newest";
    button.ariaLabel = button.title;
  }
  function toBottom() {
    if (following) window.scrollTo(0, root.scrollHeight);
  }
  function settle() {
    pausedAt = -1;
    const atBottom = root.scrollHeight - root.clientHeight - window.scrollY < 8;
    if (following !== atBottom) set(atBottom);
  }
  function pause() {
    pausedAt = window.scrollY;
    set(false);
  }
  function resume() {
    set(true);
    toBottom();
  }

  button.addEventListener("click", resume);
  window.addEventListener("scroll", () => window.scrollY === pausedAt || settle(), {
    passive: true,
  });
  // Rows rewrap at a new width and settle on their height when first drawn.
  new ResizeObserver(toBottom).observe(list);
  set(true);
  return {
    /** Call after adding `count` rows. */
    added(count) {
      if (following) return toBottom();
      missed += count;
      set(false);
    },
    /** Call after moving the page: follows only if that reached the bottom. */
    settle,
    pause,
    resume,
    get active() {
      return following;
    },
  };
}

/**
 * A clear button that asks first, in place: one press spells out what will
 * happen, a second does it. Double-clicks count once.
 *
 * @param {string} path what to DELETE
 */
export function clearButton(path) {
  const button = document.getElementById("clear");
  const label = button.querySelector("span");
  let timer;
  const arm = (armed) => {
    clearTimeout(timer);
    button.toggleAttribute("data-armed", armed);
    label.textContent = armed ? button.dataset.confirm : "";
    if (armed) timer = setTimeout(arm, ARMED_MS, false);
  };
  button.addEventListener("click", (event) => {
    if (event.detail > 1) return;
    const armed = button.hasAttribute("data-armed");
    if (armed) fetch(path, { method: "DELETE" });
    arm(!armed);
  });
  button.addEventListener("blur", () => arm(false));
  button.addEventListener("keydown", (event) => {
    if (event.key === "Escape") arm(false);
  });
}

/**
 * Clips a box with long text. All of the text stays in the page, so selecting,
 * copying and the browser's own search see it whole.
 *
 * @param {HTMLElement} box
 * @param {string} text
 * @param {() => void} onToggle called before the reader folds or unfolds it
 * @returns {HTMLElement[]} the button that goes below the box, if it needs one
 */
export function fold(box, text, onToggle) {
  const lines = text.split("\n").length;
  if (lines <= FOLD_LINES && text.length <= FOLD_CHARS) return [];
  const size = lines > 1 ? `${lines} lines` : `${text.length.toLocaleString()} characters`;
  const button = el("button", "fold", size);
  const set = (folded) => {
    box.classList.toggle("folded", folded);
    button.ariaExpanded = String(!folded);
  };
  button.addEventListener("click", () => {
    onToggle();
    set(!box.classList.contains("folded"));
  });
  // Only the browser's search, or a selection dragged past the edge, scrolls a clipped box.
  box.addEventListener("scroll", () => {
    if (box.scrollTop === 0) return;
    box.scrollTop = 0;
    set(false);
  });
  set(true);
  return [button];
}

/** Selecting down to a clipped edge means the whole text, so a copied stack is never cut short. */
document.addEventListener("pointerup", () => {
  const selection = getSelection();
  if (selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const { endContainer: node, endOffset } = range;
  const box = node.parentElement?.closest(".folded");
  if (!box) return;
  const next = document.createRange();
  next.setStart(node, Math.min(endOffset + 1, node.length));
  next.setEnd(node, Math.min(endOffset + 2, node.length));
  if (next.getBoundingClientRect().top >= box.getBoundingClientRect().bottom - 1) {
    range.setEnd(box, box.childNodes.length);
  }
});
