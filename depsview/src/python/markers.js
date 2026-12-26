/**
 * Environment markers (PEP 508), the part of a requirement after ";".
 * Example: `tomli>=2; python_version < "3.11" and extra == "toml"`
 *
 * depsview does not know where a project will run, so a marker is answered twice:
 *   - markerCanApply: could it hold on any Python version and system? Such packages are listed.
 *   - markerApplies:  does it hold for the newest Python on 64-bit Linux? Only the version
 *     rules of such requirements count, because rules for old Pythons contradict new ones.
 *
 * Browser-safe: no Node.js imports.
 */

import { matchesSpec } from "./versionResolver.js";

/** Newer than every Python 3, but still below "4", which many markers use as upper limit. */
const NEWEST_PYTHON = "3.99";

const ENVIRONMENT = {
  __proto__: null,
  python_version: NEWEST_PYTHON,
  python_full_version: `${NEWEST_PYTHON}.0`,
  implementation_version: `${NEWEST_PYTHON}.0`,
  os_name: "posix",
  sys_platform: "linux",
  platform_system: "Linux",
  platform_machine: "x86_64",
  platform_python_implementation: "CPython",
  implementation_name: "cpython",
};
const VERSION_VARIABLES = new Set(["python_version", "python_full_version", "implementation_version"]);

const TOKEN =
  /\s*(?:([()])|"([^"]*)"|'([^']*)'|(===|[<>=!~]=|[<>])|(not\s+in|in|and|or)\b|([A-Za-z_][\w.]*))/y;
const MAX_DEPTH = 50;

/**
 * Writes the name of an extra in its normal form.
 * @param {string} name - e.g. "Foo_Bar"
 * @returns {string} e.g. "foo-bar"
 */
export function normalizeExtra(name) {
  return name.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

/**
 * Splits a marker into tokens.
 * @param {string} marker
 * @returns {Array<{ type: "bracket"|"text"|"operator"|"word"|"name", value: string }>|null} null when it is not valid
 */
function tokenize(marker) {
  const tokens = [];
  const text = marker.trim();
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const m = TOKEN.exec(text);
    if (!m) return null;
    if (m[1]) tokens.push({ type: "bracket", value: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined) tokens.push({ type: "text", value: m[2] ?? m[3] });
    else if (m[4]) tokens.push({ type: "operator", value: m[4] });
    else if (m[5]) {
      const value = m[5].replace(/\s+/, " ");
      tokens.push({ type: value.endsWith("in") ? "operator" : "word", value });
    } else tokens.push({ type: "name", value: m[6] });
  }
  return tokens;
}

/** The same comparison with both sides swapped. */
const MIRRORED = { "<": ">", ">": "<", "<=": ">=", ">=": "<=" };

/**
 * Answers one comparison.
 * @param {string} name     - marker variable
 * @param {string} operator
 * @param {string} value    - text it is compared with
 * @param {boolean} swapped - true for `"linux" in sys_platform`, where the text comes first
 * @param {Set<string>} extras - normalised names of the wanted extras
 * @param {boolean} anywhere - true to accept every Python version and system
 * @returns {boolean}
 */
function compare(name, operator, value, swapped, extras, anywhere) {
  if (name === "extra") {
    const wanted = extras.has(normalizeExtra(value));
    return operator === "!=" ? !wanted : wanted;
  }
  const actual = ENVIRONMENT[name];
  if (anywhere || actual === undefined) return true;
  if (operator === "in" || operator === "not in") {
    const [part, whole] = swapped ? [value, actual] : [actual, value];
    return whole.includes(part) === (operator === "in");
  }
  const op = swapped ? (MIRRORED[operator] ?? operator) : operator;
  if (VERSION_VARIABLES.has(name)) return matchesSpec(actual, `${op}${value}`);
  if (op === "!=") return actual !== value;
  return op === "==" || op === "===" ? actual === value : true;
}

/**
 * Evaluates a marker. An unreadable marker counts as true, so that its package is listed.
 * @param {string|null|undefined} marker
 * @param {Set<string>} extras
 * @param {boolean} anywhere
 * @returns {boolean}
 */
function evaluate(marker, extras, anywhere) {
  if (!marker?.trim()) return true;
  const tokens = tokenize(marker);
  if (!tokens) return true;
  let at = 0;
  let valid = true;

  /** Reads one comparison or an expression in brackets. */
  function readTerm(depth) {
    const first = tokens[at++];
    if (first?.value === "(" && first.type === "bracket" && depth < MAX_DEPTH) {
      const inner = readAny(depth + 1);
      if (tokens[at++]?.value !== ")") valid = false;
      return inner;
    }
    const operator = tokens[at++];
    const second = tokens[at++];
    if (operator?.type !== "operator" || !second) valid = false;
    else if (first.type === "name" && second.type === "text")
      return compare(first.value, operator.value, second.value, false, extras, anywhere);
    else if (first.type === "text" && second.type === "name")
      return compare(second.value, operator.value, first.value, true, extras, anywhere);
    else valid = false;
    return true;
  }
  /** Reads terms joined by "and". */
  function readAll(depth) {
    let result = readTerm(depth);
    while (valid && tokens[at]?.type === "word" && tokens[at].value === "and") {
      at += 1;
      result = readTerm(depth) && result;
    }
    return result;
  }
  /** Reads groups joined by "or". */
  function readAny(depth) {
    let result = readAll(depth);
    while (valid && tokens[at]?.type === "word" && tokens[at].value === "or") {
      at += 1;
      result = readAll(depth) || result;
    }
    return result;
  }

  const result = readAny(0);
  return valid && at === tokens.length ? result : true;
}

/**
 * Tells whether a requirement can apply on any Python version and system.
 * @param {string|null|undefined} marker
 * @param {Set<string>} [extras] - normalised names of the wanted extras
 * @returns {boolean}
 */
export function markerCanApply(marker, extras = new Set()) {
  return evaluate(marker, extras, true);
}

/**
 * Tells whether a requirement applies to the newest Python on 64-bit Linux.
 * @param {string|null|undefined} marker
 * @param {Set<string>} [extras] - normalised names of the wanted extras
 * @returns {boolean}
 */
export function markerApplies(marker, extras = new Set()) {
  return evaluate(marker, extras, false);
}
