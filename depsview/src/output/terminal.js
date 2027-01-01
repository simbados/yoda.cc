/**
 * The only place from which the command line prints. Node.js only.
 */

import { cleanLine } from "../util/text.js";

/** Colours that depsview uses itself. Results are cleaned before, so they cannot contain any. */
const OWN_COLORS = /(\x1b\[(?:0|3[0-9]|38;5;[0-9]{1,3})m|\n)/;

/**
 * Removes unsafe characters, except line breaks and the colours depsview uses itself.
 * @param {string} text
 * @returns {string}
 */
function makeSafe(text) {
  return String(text)
    .split(OWN_COLORS)
    .map((part, i) => (i % 2 ? part : cleanLine(part)))
    .join("");
}

/**
 * Prints a line to stdout.
 * @param {string} [text]
 */
export function print(text = "") {
  console.log(makeSafe(text));
}

/**
 * Prints a line to stderr, where everything goes that is not part of the result.
 * @param {string} [text]
 */
export function printError(text = "") {
  console.error(makeSafe(text));
}
