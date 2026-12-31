/**
 * Canonical levels, lowest to highest severity. Every ingested level is
 * normalized onto one of these so `level_min` filtering works regardless of
 * which logger produced the record.
 */
export const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];

const RANK = new Map(LEVELS.map((level, index) => [level, index]));
const INFO_RANK = LEVELS.indexOf("info");

const ALIASES = new Map(
  Object.entries({
    log: "info",
    notice: "info",
    success: "info",
    http: "debug",
    verbose: "trace",
    silly: "trace",
    warning: "warn",
    err: "error",
    critical: "fatal",
    crit: "fatal",
    emerg: "fatal",
    emergency: "fatal",
    alert: "fatal",
    panic: "fatal",
  }),
);

/**
 * Maps any logger's level onto a canonical level. Understands names (pino,
 * winston, consola, Python `WARNING`/`CRITICAL`, syslog), pino/bunyan numerics
 * (10–60) and syslog severities (0–7). Unknown values become "info".
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeLevel(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return fromNumber(value);
  }
  if (typeof value === "string") {
    const named = levelNamed(value);
    if (named) return named;
    const numeric = Number(value);
    if (value.trim() !== "" && Number.isFinite(numeric)) return fromNumber(numeric);
  }
  return "info";
}

/** The canonical level for a name any logger uses, such as "WARNING". */
/** @param {string} name @returns {string | undefined} */
export function levelNamed(name) {
  const key = name.trim().toLowerCase();
  return RANK.has(key) ? key : ALIASES.get(key);
}

/** @param {string} level @returns {number} position in LEVELS; unknown levels rank as "info". */
export function levelRank(level) {
  return RANK.get(level) ?? INFO_RANK;
}

/** @param {number} n @returns {string} */
function fromNumber(n) {
  if (n >= 10) {
    // pino / bunyan: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal
    if (n >= 60) return "fatal";
    if (n >= 50) return "error";
    if (n >= 40) return "warn";
    if (n >= 30) return "info";
    if (n >= 20) return "debug";
    return "trace";
  }
  // syslog severities: 0 emerg … 3 err, 4 warning, 5 notice, 6 info, 7 debug
  if (n <= 2) return "fatal";
  if (n === 3) return "error";
  if (n === 4) return "warn";
  if (n <= 6) return "info";
  return "debug";
}

const LEVEL_WORDS = "trace|debug|verbose|info|notice|warn(?:ing)?|err(?:or)?|fatal|critical|panic";
/** Ways a line states its own level: `level=info`, `[warn]`, `error:`, `… ERROR …`. */
const LABELS = [
  new RegExp(`\\blevel=["']?(${LEVEL_WORDS})\\b`, "i"),
  new RegExp(`^\\W*(${LEVEL_WORDS})(?:\\[\\w+\\])?[\\]:]`, "i"),
  new RegExp(
    `^.{0,60}?(?<![\\w/.-])(${LEVEL_WORDS.replaceAll("?:", "").toUpperCase()})(?![\\w/-])`,
  ),
];
const HTTP_STATUS =
  /\b(?:(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (?:\/|https?:)\S*.*?|^Completed) ([1-5]\d\d)\b(?! ?m?s\b)/;
/** Words that mention failure without reporting one: "0 errors", paths, passed tests, stack frames. */
const BENIGN =
  /\b(?:0|no|non)[ -](?:errors?|warnings?|fail(?:ed|ures?)|fatal)\b|\S*\/\S*|^\s*[✓✔√].*|^\s+at .*/gi;

/** Enough to find a label or a keyword, and short enough that no pattern gets slow. */
const GUESS_CHARS = 500;

/**
 * Guesses the level of a plain line of output, trusting the line's own label
 * and HTTP status before keywords.
 * @param {string} text
 * @returns {string}
 */
export function guessLevel(text) {
  const line = text.slice(0, GUESS_CHARS);
  const status = Number(HTTP_STATUS.exec(line)?.[1]);
  if (status) return status >= 500 ? "error" : status >= 400 ? "warn" : "info";
  for (const label of LABELS) {
    const match = label.exec(line);
    if (match) return normalizeLevel(match[1]);
  }
  const claims = line.replace(BENIGN, " ");
  if (/\b(?:panicked|panic serving|segmentation fault)\b|^(?:fatal|panic)\b/i.test(claims))
    return "fatal";
  if (
    /\berr!|errors?\b|exception\b|\b(?:uncaught|unhandled|failed|crashed|traceback|command not found|ECONN\w+|EADDR\w+)\b|\bFAIL\b|^\s*[✕✗×⨯✖]/i.test(
      claims,
    )
  ) {
    return "error";
  }
  if (/warnings?\b|\bdeprecat\w*|^\s*⚠/i.test(claims)) return "warn";
  return "info";
}
