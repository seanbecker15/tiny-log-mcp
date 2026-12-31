import { core } from "./core.js";
import { clock, connect, el, fold, follow, utc } from "./page.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];
/** Matches VIEWER_ENTRIES in src/server.js. */
const MAX_ENTRIES = 10_000;
const RENDER_DELAY_MS = 50;
/** Shorter than a pause for thought, longer than the gap between two keys of a word. */
const FILTER_DELAY_MS = 80;
const DEFAULT_PORT = "7710";
/** Longer source names wrap. They are never cut, so names that start alike stay apart. */
const MAX_SOURCE_WIDTH = 18;
const ERROR = LEVELS.indexOf("error");
/** Matches THE_PERSON in src/server.js. */
const PERSON = "the user";

const list = document.getElementById("log");
const header = document.querySelector("header");
const filterInput = document.getElementById("filter");
const matches = document.getElementById("matches");
const levels = Array.from(document.querySelectorAll("#levels input"));
const sourceButton = document.getElementById("source");
const empty = document.getElementById("empty");
const showAll = document.getElementById("show-all");
const strip = document.getElementById("core");
const earlier = document.getElementById("earlier");
const more = document.getElementById("more");
const actions = document.getElementById("actions");
const erase = document.getElementById("erase");
const confirmErase = document.getElementById("confirm");

/**
 * @typedef {object} Row a line, or a run of identical lines
 * @property {number} first sequence number
 * @property {number} last
 * @property {any} entry the newest of the run
 * @property {string} since when the run started
 * @property {string} meta
 * @property {number} rank position in LEVELS
 * @property {number} size characters
 * @property {boolean} shown passes the filter
 * @property {[from: number, to: number]} readSeqs the part of the run an agent has read
 * @property {string} readBy who read it last and when, or ""
 * @property {boolean} isMarker left by a reader, not logged by the app
 * @property {HTMLElement} el
 */

/** @type {Row[]} */
let rows = [];
/** @type {Row[]} the ones that pass the filter, in page order */
let shown = [];
/** Received but not yet on the page: a burst is added in one go. */
let incoming = [];
let reads = [];
/** The oldest entry the server still holds; agents can read back that far. */
let oldest = 1;
let renderTimer = null;
let filterTimer = null;
let viewFrame = null;
/** @type {Row | null} the row the reader picked; it stays in sight when the filter changes */
let pinned = null;
/** @type {RegExp | null} */
let pattern = null;
let minRank = 0;
let source = "";
let sourceWidth = 0;
/** The marker of the last test started here. This tab alone tucks away what came before it. */
let testStart = Number(sessionStorage.getItem("test")) || 0;
let showsEarlier = false;
/** Says why a link led nowhere, until the next thing the reader does. */
let notice = "";

const feed = follow(list);
const sample = core(strip, (index, block) => {
  nearest(rows[index].first)?.el.scrollIntoView({ block });
  feed.settle();
});
const highlight = window.Highlight ? new window.Highlight() : null;
if (highlight) CSS.highlights.set("match", highlight);

document.getElementById("new-test").addEventListener("click", newTest);
earlier.addEventListener("click", () => {
  showsEarlier = !showsEarlier;
  if (!showsEarlier && pinned?.first < testStart) pin(null);
  refilter();
  // Unfolded lines go above the reader, so show where they end.
  if (showsEarlier) reveal(nearest(testStart));
  else feed.resume();
});
more.addEventListener("click", () => toggleMenu(actions.hidden));
erase.addEventListener("click", () => {
  const what = document.getElementById("erase-what");
  what.textContent = `Erase ${tally(rows)} for you and every agent? The copies on the Agents page go too.`;
  erase.hidden = true;
  confirmErase.hidden = false;
  // Not on the button that erases, so a second Enter does no harm.
  document.getElementById("erase-no").focus();
});
document.getElementById("erase-no").addEventListener("click", () => {
  toggleMenu(false);
  more.focus();
});
document.getElementById("erase-yes").addEventListener("click", async () => {
  if (await ask("/logs", { method: "DELETE" })) {
    toggleMenu(false);
    more.focus();
  } else {
    document.getElementById("erase-what").textContent = "Nothing was erased: no answer. Try again?";
  }
});
document.addEventListener("click", ({ target }) => {
  if (!actions.hidden && !target.closest("#menu")) toggleMenu(false);
});
filterInput.addEventListener("input", () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(applyFilter, FILTER_DELAY_MS);
});
for (const level of levels) level.addEventListener("change", applyFilter);
sourceButton.addEventListener("click", () => only(""));
showAll.addEventListener("click", clearFilter);
list.addEventListener("click", (event) => {
  const { target } = event;
  if (target.closest(".source")) only(source ? "" : target.textContent);
  if (!target.closest(".time")) return;
  // The row is already in sight: mark it without the jump a link would make.
  event.preventDefault();
  const row = rowAt(target.closest("li").value);
  pin(row === pinned ? null : row);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !actions.hidden) {
    toggleMenu(false);
    more.focus();
  }
  if (event.key === "/" && document.activeElement !== filterInput) {
    event.preventDefault();
    filterInput.select();
  }
});
window.addEventListener("hashchange", followLink);
window.addEventListener("scroll", updateView, { passive: true });
new ResizeObserver(updateView).observe(list);

const port = location.port === DEFAULT_PORT ? "" : ` --port ${location.port}`;
document.getElementById("command").textContent =
  `npm run dev 2>&1 | npx -y tiny-log-mcp pipe${port}`;

restoreFilter();
connect("/events", {
  replay(data) {
    reset();
    ({ oldest, entries: incoming, reads } = data);
    // A listener that restarted counts from 1 again, so the number is past the end or not a marker.
    const start = incoming.find(({ seq }) => seq === testStart);
    if (testStart > (incoming.at(-1)?.seq ?? 0) || (start && !start.marker)) startAt(0);
    render();
    followLink();
  },
  entry(entry) {
    oldest = entry.oldest;
    incoming.push(entry);
    schedule();
  },
  read(read) {
    reads.push(read);
    schedule();
  },
  erase() {
    pin(null);
    reset();
    startAt(0);
    update();
  },
});

/** Marks the spot for every reader. Only this tab tucks away what came before. */
async function newTest(event) {
  if (event.detail > 1) return;
  const body = JSON.stringify({ label: "started a new test" });
  const marked = await ask("/markers", { method: "POST", body });
  if (!marked) {
    notice = "no answer";
    update();
    return;
  }
  startAt(marked.cursor);
  pin(null);
  refilter();
  feed.resume();
}

/** The listener's answer, or null when it is gone or refuses. */
async function ask(path, options) {
  try {
    const response = await fetch(path, options);
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function startAt(seq) {
  testStart = seq;
  showsEarlier = false;
  sessionStorage.setItem("test", String(seq));
}

function toggleMenu(open) {
  actions.hidden = !open;
  more.ariaExpanded = String(open);
  erase.hidden = false;
  confirmErase.hidden = true;
}

function plural(n, noun) {
  return `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
}

/** What the app logged in these rows. Markers are not lines of its log. */
function count(some) {
  let lines = 0;
  let errors = 0;
  for (const { first, last, rank, isMarker } of some) {
    if (isMarker) continue;
    lines += last - first + 1;
    if (rank >= ERROR) errors += last - first + 1;
  }
  return { lines, errors };
}

/** "52 lines, 1 error": rows from the oldest on, and the older lines that only the server holds. */
function tally(some) {
  const { lines, errors } = count(some);
  const total = plural(lines + olderLines(), "line");
  return errors > 0 ? `${total}, ${plural(errors, "error")}` : total;
}

function olderLines() {
  return rows.length > 0 ? rows[0].first - oldest : 0;
}

function schedule() {
  if (renderTimer === null) renderTimer = setTimeout(render, RENDER_DELAY_MS);
}

function reset() {
  rows = [];
  shown = [];
  incoming = [];
  reads = [];
  pinned = null;
  notice = "";
  list.replaceChildren();
  feed.resume();
}

/** Adds what arrived and trims what is old. Existing rows stay put, so a text selection survives. */
function render() {
  clearTimeout(renderTimer);
  renderTimer = null;
  const known = rows.length;
  let arrived = 0;
  for (const entry of incoming) {
    const meta = entry.meta ? JSON.stringify(entry.meta) : "";
    let row = rows.at(-1);
    if (row && isRepeat(row, entry, meta)) {
      row.last = entry.seq;
      row.entry = entry;
      refresh(row);
    } else {
      row = createRow(entry, meta);
      rows.push(row);
    }
    if (row.shown) arrived++;
  }
  incoming = [];
  const added = rows.slice(known);
  shown.push(...added.filter((row) => row.shown));
  list.append(...added.map((row) => row.el));
  // Dropping rows above must not move what someone reads. Browsers try, but miss some.
  const reading = feed.active ? null : shown[inView()[0]]?.el;
  const top = reading?.getBoundingClientRect().top;
  trim();
  const moved = reading?.isConnected ? reading.getBoundingClientRect().top - top : 0;
  if (moved !== 0) window.scrollBy(0, moved);
  for (const read of reads) markRead(read);
  reads = [];
  update();
  feed.added(arrived);
}

/** Drops what the server dropped, and what is too much for a page. */
function trim() {
  if (rows.length === 0) return;
  const floor = Math.max(oldest, rows.at(-1).last - MAX_ENTRIES + 1);
  if (rows[0].first >= floor) return;
  const isKept = (row) => row.last >= floor;
  for (const row of rows.splice(0, rows.findIndex(isKept))) row.el.remove();
  shown = shown.filter(isKept);
  rows[0].first = Math.max(rows[0].first, floor);
  refresh(rows[0]);
  if (pinned && !isKept(pinned)) pin(null);
}

function createRow(entry, meta) {
  const { seq, ts, level, text, marker } = entry;
  const row = { first: seq, last: seq, entry, since: ts, meta, rank: LEVELS.indexOf(level) };
  Object.assign(row, { size: text.length + meta.length, readSeqs: [0, -1], readBy: "" });
  row.isMarker = marker !== undefined;
  row.shown = isVisible(row);
  row.el = row.isMarker ? createMarker(row) : createItem(row);
  refresh(row);
  return row;
}

function isRepeat({ entry, meta, isMarker }, { level, source, text, marker }, otherMeta) {
  return (
    !isMarker &&
    marker === undefined &&
    entry.text === text &&
    entry.level === level &&
    entry.source === source &&
    meta === otherMeta
  );
}

/** The pattern sees what an agent's `include` sees: the text, or the metadata. */
function isVisible({ first, rank, entry, meta, isMarker }) {
  if (first < testStart && !showsEarlier) return false;
  if (isMarker) return true;
  if (rank < minRank || (source && entry.source !== source)) return false;
  return !pattern || pattern.test(entry.text) || (meta !== "" && pattern.test(meta));
}

function applyFilter() {
  let problem = "";
  try {
    pattern = filterInput.value ? new RegExp(filterInput.value, "i") : null;
  } catch (err) {
    // Half-typed patterns are normal: say what is missing and keep the last good result.
    problem = err.message.slice(err.message.lastIndexOf(": ") + 2);
  }
  filterInput.setCustomValidity(problem);
  minRank = levels.findIndex((level) => level.checked);
  sourceButton.textContent = source;
  sourceButton.hidden = !source;
  sessionStorage.setItem("filter", JSON.stringify([filterInput.value, minRank, source]));
  notice = "";
  refilter();
}

/** Shows the rows that pass, and hides the rest. */
function refilter() {
  // Keep the reader's place, so an error found by filtering can be read in context.
  const anchor = pinned ?? (feed.active ? null : shown[inView()[0]]);
  // Most keystrokes change few rows, so touch only those: typing must not wait for the list.
  for (const row of rows) {
    const next = isVisible(row);
    if (next !== row.shown) row.el.hidden = !next;
    row.shown = next;
  }
  shown = rows.filter((row) => row.shown);
  update();
  const place = anchor && nearest(anchor.first);
  if (place) reveal(place);
  else feed.added(0);
}

function only(name) {
  source = name;
  applyFilter();
}

function clearFilter() {
  filterInput.value = "";
  levels[0].checked = true;
  only("");
}

/** Returning from the other page keeps the filter; a link to one row must not hide it. */
function restoreFilter() {
  const saved = sessionStorage.getItem("filter");
  if (!saved || location.hash) return;
  const [text, rank, name] = JSON.parse(saved);
  filterInput.value = text;
  levels[rank].checked = true;
  only(name);
}

/** @param {number} seq @param {Row[]} [among] @returns {number} index of the last row starting at or before `seq` */
function indexOf(seq, among = rows) {
  let low = 0;
  let high = among.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (among[middle].first <= seq) low = middle + 1;
    else high = middle - 1;
  }
  return high;
}

function rowAt(seq) {
  const row = rows[indexOf(seq)];
  return row && seq <= row.last ? row : null;
}

/** The shown row closest to a position in the buffer. */
function nearest(seq) {
  const index = indexOf(seq, shown);
  const before = shown[index];
  const after = shown[index + 1];
  if (!before || !after) return before ?? after;
  return seq - before.last <= after.first - seq ? before : after;
}

function followLink() {
  const seq = Number(location.hash.slice(1));
  if (!seq) return;
  const row = rowAt(seq);
  if (row) {
    if (row.first < testStart && !showsEarlier) {
      showsEarlier = true;
      refilter();
    }
    if (!row.shown) clearFilter();
    pin(row);
    reveal(row);
  } else {
    pin(null);
    notice = seq < oldest ? `#${seq} is gone` : `#${seq} is not on this page`;
    update();
  }
}

function pin(row) {
  pinned?.el.removeAttribute("aria-current");
  pinned = row;
  notice = "";
  row?.el.setAttribute("aria-current", "true");
  history.replaceState(null, "", row ? `#${row.first}` : location.pathname);
  if (row) feed.pause();
}

function reveal(row) {
  row.el.scrollIntoView({ block: "center" });
  feed.pause();
}

function markRead({ client, ts, seqs }) {
  for (const [from, to] of seqs) {
    for (let i = Math.max(0, indexOf(from)); rows[i]?.first <= to; i++) {
      const row = rows[i];
      const start = Math.max(from, row.first);
      const end = Math.min(to, row.last);
      if (start > end) continue;
      const [first, last] = row.readSeqs;
      const touches = start <= last + 1 && end >= first - 1;
      row.readSeqs = touches ? [Math.min(start, first), Math.max(end, last)] : [start, end];
      row.readBy = `Read by ${client} at ${clock(ts)}`;
      refresh(row);
    }
  }
}

function update() {
  const isFiltered = pattern !== null || minRank > 0 || source !== "";
  const older = olderLines();
  const past = rows.slice(0, indexOf(testStart - 1) + 1);
  const isTucked = past.length > 0 && !showsEarlier;
  const held = count(isTucked ? rows.slice(past.length) : rows).lines + (isTucked ? 0 : older);
  const found = count(shown).lines;
  const plus = older > 0 && !isTucked ? "+" : "";
  matches.textContent =
    filterInput.validationMessage ||
    notice ||
    (isFiltered ? `${found.toLocaleString()}${plus} of ${held.toLocaleString()}` : "");
  earlier.hidden = past.length === 0;
  earlier.ariaExpanded = String(showsEarlier);
  earlier.textContent = `Earlier: ${tally(past)}`;
  strip.dataset.older = older > 0 ? `+${older.toLocaleString()}` : "";
  strip.title =
    older > 0
      ? `${older.toLocaleString()} older lines: only agents can read them`
      : "Every line, oldest first";
  empty.hidden = count(rows).lines > 0;
  showAll.hidden = !isFiltered || held === 0 || found > 0;
  sample.draw(rows);
  updateView();
}

/** @returns {[from: number, to: number]} positions in `shown` of the rows on screen */
function inView() {
  const top = header.getBoundingClientRect().bottom;
  const firstBelow = (y) => {
    let low = 0;
    let high = shown.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (shown[middle].el.getBoundingClientRect().bottom <= y) low = middle + 1;
      else high = middle;
    }
    return Math.min(low, shown.length - 1);
  };
  return [firstBelow(top), firstBelow(window.innerHeight)];
}

function updateView() {
  if (viewFrame === null) viewFrame = requestAnimationFrame(drawView);
}

function drawView() {
  viewFrame = null;
  const visible = shown.length > 0 ? inView() : [0, -1];
  sample.frame(...visible.map((position) => indexOf(shown[position]?.first ?? 0)));
  markMatches(shown.slice(visible[0], visible[1] + 1));
}

/** Highlights what the filter matched, only on screen: rows can hold a lot of text. Unfolds a match. */
function markMatches(visible) {
  highlight?.clear();
  if (!highlight || !pattern) return;
  const everywhere = new RegExp(pattern, "gi");
  for (const row of visible) {
    const box = row.el.querySelector(".message");
    const texts = document.createTreeWalker(row.el, NodeFilter.SHOW_TEXT);
    let isFirst = true;
    while (texts.nextNode()) {
      const node = texts.currentNode;
      if (!node.parentElement.closest(".text, .meta")) continue;
      for (const { 0: match, index } of node.data.matchAll(everywhere)) {
        if (!match) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + match.length);
        highlight.add(range);
        // As the browser's search does it: scrolling a clipped box to a match unfolds it.
        const edge = box.getBoundingClientRect().bottom;
        if (isFirst && range.getBoundingClientRect().top >= edge) box.scrollTop = 1;
        isFirst = false;
      }
    }
  }
}

/** @param {Row} row */
function createItem({ entry, meta, shown: isShown }) {
  const item = el("li", entry.level);
  item.hidden = !isShown;

  const read = el("span", "read");
  read.role = "img";
  const time = el("a", "time", el("span", ""), el("span", "ms"));
  // Info is the norm, so it goes unmarked.
  const level = el("abbr", "level", entry.level === "info" ? "" : entry.level[0].toUpperCase());
  level.title = entry.level;
  const name = el(entry.source ? "button" : "span", "source", entry.source ?? "");

  const end = entry.text.indexOf("\n");
  const [line, frames] =
    end < 0 ? [entry.text, ""] : [entry.text.slice(0, end), entry.text.slice(end)];
  const message = el("div", "message", el("span", "text line", line), el("span", "repeats"));
  if (frames) message.append(el("span", "text", frames));
  item.append(read, time, level, name, message, ...fold(message, entry.text, feed.pause));
  // Metadata runs on after a single line, and goes below anything longer.
  const isLong = frames || item.lastChild !== message;
  if (meta) (isLong ? item : message).append(" ", el("span", "meta", meta));
  if (name.textContent.length > sourceWidth) {
    sourceWidth = name.textContent.length;
    list.style.setProperty("--source", `${Math.min(sourceWidth, MAX_SOURCE_WIDTH)}ch`);
  }
  return item;
}

/** A line across the page, with who left it and when. */
function createMarker({ first, entry: { ts, text, marker }, shown: isShown }) {
  const item = el("li", "marker");
  item.hidden = !isShown;
  item.value = first;
  const time = el("a", "time", clock(ts));
  time.href = `#${first}`;
  time.title = `#${first} · ${utc(ts)}`;
  item.append(time, el("span", "label", `${marker === PERSON ? "You" : marker}: ${text}`));
  return item;
}

/** What changes when a line repeats, an agent reads it or the start of a run is dropped. */
function refresh({ isMarker, el: item, first, last, entry, since, readSeqs, readBy }) {
  if (isMarker) return;
  const [read, time] = item.children;
  const runs = last - first + 1;
  item.value = first;
  time.href = `#${first}`;
  time.firstChild.textContent = clock(entry.ts);
  time.lastChild.textContent = entry.ts.slice(19, 23);
  time.title =
    runs > 1
      ? `#${first} to #${last} · first ${utc(since)}, last ${utc(entry.ts)}`
      : `#${first} · ${utc(entry.ts)}`;
  item.querySelector(".repeats").textContent = runs > 1 ? `×${runs.toLocaleString()}` : "";

  // Part of a run is not all of it, so its edge is broken.
  const seen = readSeqs[1] - Math.max(readSeqs[0], first) + 1;
  read.hidden = !readBy || seen < 1;
  if (read.hidden) return;
  read.classList.toggle("part", seen < runs);
  read.title = seen < runs ? `${readBy}: ${seen} of ${runs}` : readBy;
  read.ariaLabel = read.title;
}
