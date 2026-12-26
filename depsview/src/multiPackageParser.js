/**
 * Multi-package input parser for the web UI textarea.
 * Splits a free-form text field containing one or more package identifiers into
 * individual { name, version } entries suitable for the per-ecosystem dep resolvers.
 *
 * Supported separator formats (in priority order):
 *   1. Commas — with or without surrounding whitespace: "eslint, eslint@9" or "eslint,eslint@9"
 *   2. Newlines — one package per line
 *   3. Any other character flanked by at least one space on each side: "eslint | eslint@8"
 *
 * Characters that are never treated as separators (valid inside package identifiers):
 *   word chars [a-zA-Z0-9_], @, ., -, /, =, >, <, ~, !, +
 * This prevents Go module paths (github.com/owner/repo), Python version specifiers
 * (requests>=2.0), and scoped npm packages (@babel/core) from being split incorrectly.
 */

import { parsePackageInput } from "./packageInput.js";
import { isPublicGoModule } from "./go/moduleFilter.js";

/**
 * Splits raw multi-package text into individual trimmed token strings.
 * Handles commas, newlines, and any non-package character flanked by spaces.
 * Empty tokens (from trailing separators, blank lines, etc.) are discarded.
 * @param {string} rawText
 * @returns {string[]}
 */
export function splitPackageTokens(rawText) {
  const text = String(rawText).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  // Commas separate entries; \s* on both sides also consumes any surrounding
  // whitespace including newlines, so "eslint,\neslint@9" works correctly.
  const commaSplit = text.split(/\s*,\s*/);

  // After comma-splitting, newlines still separate any remaining adjacent entries.
  const lines = commaSplit.flatMap((chunk) => chunk.split(/\n+/));

  // A non-package character flanked by at least one space on each side is a separator.
  // The character set [^\w@.\-\/=><~!+\s] matches anything that is NOT a word char,
  // @, ., -, /, =, >, <, ~, !, +, or whitespace.
  const spacedSep = /\s+[^\w@.\-\/=><~!+\s]+\s+/g;
  const tokens = lines.flatMap((line) => line.split(spacedSep));

  return tokens
    .map((t) => t.trim().replace(/^[^\w@.\-\/=><~!+]+|[^\w@.\-\/=><~!+]+$/g, ""))
    .filter(Boolean);
}

/**
 * Removes spaces and quotes around an entry, as left over from code.
 * @param {string} token
 * @returns {string}
 */
function trimQuotes(token) {
  const isJunk = (ch) => /[\s"'`;:]/.test(ch);
  let start = 0;
  let end = token.length;
  while (start < end && isJunk(token[start])) start += 1;
  while (end > start && isJunk(token[end - 1])) end -= 1;
  return token.slice(start, end);
}

/** The condition in "tomli>=2; python_version < '3.11'". It ends at a comma. */
const MARKER =
  /;\s*[("']*(?:python_|sys_platform|os_name|platform_|implementation_|extra\s*[=!])[^,]*/g;

/**
 * Splits Python package input into requirements. Unlike in other ecosystems, a comma can be
 * part of an entry: "requests>=2,<3" and "celery[redis,sqs]" are one package each.
 * @param {string} rawText
 * @returns {string[]}
 */
function splitPythonTokens(rawText) {
  const isSeparator = (word) => /^[^\w@.\-/=><~!+,[\]()"']+$/.test(word);
  const text = String(rawText)
    .split(/\r\n?|\n/)
    .map((line) =>
      ` ${line}`
        .split(/\s#/)[0]
        .replace(MARKER, "")
        .replace(/\s--?[a-z][^\s,]*/gi, "")
        .split(/\s+/)
        .map((word) => (isSeparator(word) ? "\n" : word))
        .join(" "),
    )
    .join("\n");
  const lastBracket = text.lastIndexOf("]");
  const tokens = [];
  let token = "";
  let inExtras = false;
  // A comma belongs to the entry when an operator follows it. That is only known one
  // character later, so it is held back.
  let hasComma = false;
  const finish = () => {
    tokens.push(token);
    token = "";
    hasComma = false;
    inExtras = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") finish();
    else if (hasComma && /\s/.test(ch)) continue;
    else if (ch === "[" && i < lastBracket) {
      if (hasComma) finish();
      inExtras = true;
      token += ch;
    } else if (inExtras) {
      token += ch;
      if (ch === "]") inExtras = false;
    } else if (ch === ",") {
      if (hasComma) finish();
      hasComma = true;
    } else {
      if (hasComma && /[<>=!~]/.test(ch)) {
        token += ",";
        hasComma = false;
      } else if (hasComma) finish();
      token += ch;
    }
  }
  finish();
  return tokens.map(trimQuotes).filter((t) => /\w/.test(t));
}

/**
 * Splits Go package input into module tokens, tolerating pasted go.mod text.
 * Comments are removed before splitting, because a comma inside a comment would
 * otherwise turn comment text into a module name. Directives that name no
 * dependency (`module`, `go`, `toolchain`, block openers) are dropped.
 * @param {string} rawText
 * @returns {string[]}
 */
function splitGoTokens(rawText) {
  const withoutComments = String(rawText)
    .split(/\r\n?|\n/)
    .map((line) => {
      const commentIdx = line.search(/(?:^|\s)\/\//);
      return commentIdx === -1 ? line : line.slice(0, commentIdx);
    })
    .join("\n");
  return splitPackageTokens(withoutComments).filter(
    (token) =>
      !/^(?:require|replace|exclude|retract)$/.test(token) &&
      !/^(?:module|toolchain)\s+\S+$/.test(token) &&
      !/^go\s+\d\S*$/.test(token),
  );
}

/**
 * Parses Go package-search input, holding back private modules from pasted go.mod lines.
 * Names typed as `module` or `module@version` are deliberate lookups and always kept.
 * go.mod-style lines (`module v1.2.3`) are usually pasted in bulk, so those on hosts
 * outside the public allowlist are returned separately and must not be sent to the proxy.
 * @param {string} rawText - raw user input from the package textarea
 * @returns {{
 *   packages: Array<{ name: string, version: string }>,
 *   privatePkgs: Array<{ name: string, url: string }>
 * }}
 */
export function parseGoPackageSearch(rawText) {
  const packages = [];
  const privatePkgs = [];
  for (const token of splitGoTokens(rawText)) {
    const entry = parsePackageInput(token, "go");
    const isDeliberate = token === entry.name || token.startsWith(`${entry.name}@`);
    if (isDeliberate || isPublicGoModule(entry.name)) packages.push(entry);
    else privatePkgs.push({ name: entry.name, url: entry.name });
  }
  return { packages, privatePkgs };
}

/**
 * Parses a free-form multi-package textarea value into an array of { name, version } entries.
 * Splits the input with splitPackageTokens, then delegates each token to parsePackageInput
 * for ecosystem-specific name/version extraction.
 * For Go, comments and non-dependency go.mod directives are dropped (see splitGoTokens).
 * Returns an empty array when the input is blank or contains only separator characters.
 * @param {string} rawText - raw user input from the package textarea
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @returns {Array<{ name: string, version: string|null }>}
 */
export function parseMultiPackageInput(rawText, ecosystem) {
  const split = { go: splitGoTokens, python: splitPythonTokens }[ecosystem] ?? splitPackageTokens;
  return split(rawText).map((token) => parsePackageInput(token, ecosystem));
}
