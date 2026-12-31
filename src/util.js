/**
 * The error's message, or the value as text. `fetch` reports every network
 * failure as "fetch failed" and keeps the reason in `cause`.
 * @param {unknown} err
 * @returns {string}
 */
export function errorMessage(err) {
  if (!(err instanceof Error)) return String(err);
  const { code } = /** @type {{code?: string}} */ (err.cause ?? {});
  return code ? `${err.message}: ${code}` : err.message;
}

/**
 * JSON.stringify that never throws: survives cycles, bigints, errors and
 * hostile getters.
 * @param {unknown} value
 * @returns {string}
 */
export function safeStringify(value) {
  // Objects between the root and the current key. Only meeting one of these
  // again is a cycle; the same object under two keys is not.
  /** @type {unknown[]} */
  const ancestors = [];
  try {
    const json = JSON.stringify(value, function (_key, item) {
      if (typeof item === "bigint") return item.toString();
      if (!item || typeof item !== "object") return item;
      while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
      if (ancestors.includes(item)) return "[Circular]";
      const plain =
        item instanceof Error
          ? { name: item.name, message: item.message, stack: item.stack }
          : item;
      ancestors.push(plain);
      return plain;
    });
    return json ?? String(value);
  } catch (err) {
    return `[unreadable: ${errorMessage(err)}]`;
  }
}

/**
 * A listener base URL as people type it; the scheme is optional.
 * @param {string} value
 * @returns {URL}
 */
export function listenerUrl(value) {
  try {
    return new URL(value.includes("://") ? value : `http://${value}`);
  } catch {
    throw new Error(`not a listener URL: ${value}`);
  }
}
