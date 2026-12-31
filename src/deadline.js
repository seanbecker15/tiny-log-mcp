import vm from "node:vm";

const script = new vm.Script("run()");
/** @type {{run: () => void}} */
const sandbox = { run: () => {} };
const context = vm.createContext(sandbox);

/**
 * Runs `fn` and throws if it takes longer than `ms`. Patterns come from agents
 * and log text from any website, and one `error.*timeout` over a long enough
 * line would otherwise hold the process for minutes. Node offers no other way
 * to stop a regular expression.
 *
 * @template T
 * @param {number} ms
 * @param {() => T} fn
 * @returns {T}
 */
export function withDeadline(ms, fn) {
  /** @type {T | undefined} */
  let result;
  sandbox.run = () => {
    result = fn();
  };
  script.runInContext(context, { timeout: ms });
  return /** @type {T} */ (result);
}

/** @param {unknown} err */
export function isDeadlineError(err) {
  return /** @type {NodeJS.ErrnoException} */ (err)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}
