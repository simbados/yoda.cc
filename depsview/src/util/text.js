/**
 * Makes text from files and servers safe to print. A package name or an error message can
 * contain characters that clear a terminal, change its colours or reorder what is shown.
 *
 * Browser-safe: no Node.js imports.
 */

/** Longest text from a server that is shown. */
const MAX_TEXT_LENGTH = 300;

/**
 * Control characters (including the start of terminal commands and line breaks), characters
 * that change the text direction, and invisible ones.
 */
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|[\udb40-\udb43][\udc00-\udfff]|\ud834[\udd73-\udd7a]|\ud82f[\udca0-\udca3]|\ud80d[\udc30-\udc3f]/g;

/**
 * Replaces unsafe characters with spaces. The rest, including spacing, stays as it is.
 * @param {string} text
 * @returns {string}
 */
export function cleanLine(text) {
  return String(text).replace(UNSAFE, " ");
}

/**
 * Cleans a text, shortens runs of spaces and cuts it off when it is long.
 *
 * Examples:
 *   cleanText("use \x1b[31mfoo\x1b[0m\ninstead")  → "use [31mfoo [0m instead"
 *   cleanText(42)                                 → null
 *
 * @param {unknown} value
 * @param {number} [max=MAX_TEXT_LENGTH]
 * @returns {string|null} null when the value is not a text or has no visible characters
 */
export function cleanText(value, max = MAX_TEXT_LENGTH) {
  if (typeof value !== "string") return null;
  const cleaned = cleanLine(value).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/**
 * Copies a result with all its texts cleaned. Keys of maps stay unchanged, because they are
 * used to find entries and are not shown.
 * @template T
 * @param {T} value - texts, lists, maps, sets and plain objects
 * @returns {T}
 */
export function cleanStrings(value) {
  if (typeof value === "string") return cleanLine(value);
  if (Array.isArray(value)) return value.map(cleanStrings);
  if (value instanceof Map) return new Map([...value].map(([key, entry]) => [key, cleanStrings(entry)]));
  if (value instanceof Set) return new Set([...value].map(cleanStrings));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cleanStrings(entry)]));
}
