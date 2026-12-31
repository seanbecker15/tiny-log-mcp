const LEVELS = 6;
const WARN = 3;
const ERROR = 4;
/** Bar lengths from warning up. They repeat what color says, for readers who cannot rely on color. */
const PROBLEM_LENGTHS = [0.78, 1, 1];
const MAX_GRAIN = 4;
const READ_LANE = 3;
/** How many pixels from an error a press still lands on it. */
const SNAP = 4;
/** A hand is never still, so a press becomes a drag only after this many pixels. */
const DRAG = 3;
const MIN_THUMB = 12;

/** Lines run from a word to a payload, so their lengths are drawn on a log scale. */
function length(rank, size) {
  return PROBLEM_LENGTHS[rank - WARN] ?? 0.12 + 0.55 * Math.min(1, Math.log10(size + 1) / 3);
}

/**
 * The core sample: every row in one strip, oldest at the top. Each row is a
 * grain as long as its text, problems stand out, and the left lane marks what
 * agents read. It replaces the scrollbar: press to go there, or drag the frame.
 *
 * @param {HTMLElement} strip holds a canvas and the frame
 * @param {(index: number, block: "start" | "center") => void} onSeek
 */
export function core(strip, onSeek) {
  const canvas = strip.querySelector("canvas");
  const thumb = strip.querySelector("i");
  const context = canvas.getContext("2d");
  /** @type {{rank: number, size: number, shown: boolean, readBy: string, isMarker: boolean}[]} */
  let rows = [];
  let grain = MAX_GRAIN;
  let thumbTop = 0;
  let thumbHeight = 0;
  /** The press in progress: where it started and where in the frame it holds. */
  let press = null;

  /** @param {typeof rows} nextRows */
  function draw(nextRows = rows) {
    rows = nextRows;
    const style = getComputedStyle(strip);
    const color = (name) => style.getPropertyValue(name);
    const [plain, warn, error] = ["--grain", "--warn", "--error"].map(color);
    const colors = [plain, plain, plain, warn, error, error];
    const { clientWidth: width, clientHeight: height } = strip;
    const scale = window.devicePixelRatio;
    canvas.width = width * scale;
    canvas.height = height * scale;
    context.scale(scale, scale);
    grain = Math.min(MAX_GRAIN, height / Math.max(1, rows.length));

    // Several rows can share a pixel: the most severe one that passes the filter wins it.
    const lines = new Map();
    const markers = [];
    for (const [index, { rank, size, shown, readBy, isMarker }] of rows.entries()) {
      const y = grain < 1 ? Math.floor(index * grain) : index * grain;
      if (isMarker) {
        markers.push(y);
        continue;
      }
      const weight = rank + (shown ? LEVELS : 0);
      const line = lines.get(y) ?? { weight: -1, size: 0, read: false };
      if (weight > line.weight) Object.assign(line, { weight, size });
      line.read ||= readBy !== "";
      lines.set(y, line);
    }
    const lane = READ_LANE + 3;
    for (const [y, { weight, size, read: isRead }] of lines) {
      const rank = weight % LEVELS;
      context.globalAlpha = 1;
      context.fillStyle = color("--read");
      if (isRead) context.fillRect(0, y, READ_LANE, Math.max(1, grain));
      context.globalAlpha = weight < LEVELS ? 0.22 : 1;
      context.fillStyle = colors[rank];
      const thickness = Math.max(rank < WARN ? 1 : 2, grain - 1);
      context.fillRect(lane, y, (width - lane) * length(rank, size), thickness);
    }
    // Last, so no line covers where a test starts.
    context.globalAlpha = 1;
    context.fillStyle = color("--ink");
    for (const y of markers) context.fillRect(0, y, width, 1);
  }

  /** The error closest to `index` if one is within reach, otherwise `index`. */
  function snap(index) {
    for (let away = 0; away <= SNAP / grain; away++) {
      for (const near of [index - away, index + away]) {
        if (rows[near]?.shown && rows[near].rank >= ERROR) return near;
      }
    }
    return index;
  }

  const offset = (event) => event.clientY - strip.getBoundingClientRect().top;
  const rowAt = (y) => Math.min(rows.length - 1, Math.max(0, Math.floor(y / grain)));

  strip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || rows.length === 0) return;
    strip.setPointerCapture(event.pointerId);
    const y = offset(event);
    const grip = y - thumbTop;
    const onThumb = grip >= 0 && grip <= thumbHeight;
    press = { y, grip: onThumb ? grip : thumbHeight / 2, dragging: false };
    if (!onThumb) onSeek(snap(rowAt(y)), "center");
  });
  strip.addEventListener("pointermove", (event) => {
    if (!press) return;
    const y = offset(event);
    press.dragging ||= Math.abs(y - press.y) > DRAG;
    if (press.dragging) onSeek(rowAt(y - press.grip), "start");
  });
  strip.addEventListener("lostpointercapture", () => {
    press = null;
  });
  new ResizeObserver(() => draw()).observe(strip);
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => requestAnimationFrame(() => draw()));

  return {
    draw,
    /** Frames the rows on screen. */
    frame(from, to) {
      thumb.hidden = rows.length === 0;
      thumbTop = from * grain;
      thumbHeight = Math.max(MIN_THUMB, (to - from + 1) * grain);
      thumb.style.transform = `translateY(${thumbTop}px)`;
      thumb.style.height = `${thumbHeight}px`;
    },
  };
}
