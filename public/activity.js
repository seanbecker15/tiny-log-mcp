import { clearButton, clock, connect, el, fold, follow, utc } from "./page.js";

const MAX_DELIVERIES = 200;

const list = document.getElementById("deliveries");
const feed = follow(list);
const clear = () => list.replaceChildren();

clearButton("/activity");
connect("/activity-events", {
  replay(deliveries) {
    clear();
    deliveries.forEach(add);
    feed.resume();
  },
  delivery(delivery) {
    add(delivery);
    feed.added(1);
  },
  clear,
});

/** A stream delivers one entry at a time, so one stream's entries in a row share a heading. */
function add(delivery) {
  const { channel, client, args } = delivery;
  const key = JSON.stringify([channel, client, args]);
  let item = list.lastElementChild;
  if (channel !== "stream" || item?.dataset.key !== key) {
    item = el("li", "", heading(delivery), el("div", "payloads"));
    item.dataset.key = key;
    list.append(item);
  }
  item.lastElementChild.append(payload(delivery));

  const payloads = list.getElementsByClassName("payload");
  if (payloads.length > MAX_DELIVERIES) {
    const group = payloads[0].parentElement;
    (group.children.length > 1 ? payloads[0] : group.parentElement).remove();
  }
}

function heading({ ts, client, tool, args, seqs }) {
  const time = el("a", "time", clock(ts));
  time.title = utc(ts);
  if (seqs.length > 0) time.href = `/#${seqs[0][0]}`;
  const parts = Object.entries(args).map(([name, value]) => {
    const shown = typeof value === "string" ? value : JSON.stringify(value);
    return el("span", "arg", `${name} `, el("b", "", shown));
  });
  return el("div", "heading", el("strong", "", client), time, el("code", "", tool, ...parts));
}

function payload({ text, error }) {
  const box = el("div", "text", ...tinted(text));
  const block = el("div", "payload", box, ...fold(box, text, feed.pause));
  block.toggleAttribute("data-error", error);
  return block;
}

/** The text as delivered. The first line of a warning or error has its color and links to the log. */
function tinted(text) {
  return text.split(/^(#\d+ \S+ (?:WARN|ERROR|FATAL).*)/m).map((part, index) => {
    if (index % 2 === 0) return part;
    const [, seq, level] = /^#(\d+) \S+ (\w+)/.exec(part);
    const link = el("a", level.toLowerCase(), part);
    link.href = `/#${seq}`;
    return link;
  });
}
