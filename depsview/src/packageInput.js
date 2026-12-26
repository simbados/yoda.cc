/**
 * Package input parser.
 * Converts a raw user-supplied package identifier into a { name, version } pair
 * suitable for passing to the per-ecosystem dep resolvers.
 */

import { normalizeExtra } from "./python/markers.js";
import { hideCredentials } from "./python/parserCore.js";

/**
 * Parses a raw npm package identifier into { name, version }.
 * Handles scoped packages (e.g. "@babel/core") by skipping the leading "@" when
 * searching for the version separator.
 * Returns version 'latest' when no version is specified.
 * @param {string} input - trimmed user input, e.g. "eslint", "eslint@8", "@babel/core@7.24"
 * @returns {{ name: string, version: string }}
 */
function parseNpm(input) {
  const searchFrom = input.startsWith("@") ? 1 : 0;
  const atIdx = input.indexOf("@", searchFrom);
  if (atIdx === -1) return { name: input, version: "latest" };
  const version = input.slice(atIdx + 1);
  return { name: input.slice(0, atIdx), version: version || "latest" };
}

/**
 * Parses a raw Python package identifier into { name, version }.
 * Recognises PEP 440 specifier operators (==, >=, <=, !=, ~=, >, <).
 * Returns version null when no specifier is present, which callers treat as "latest stable".
 * @param {string} input - trimmed user input, e.g. "requests", "requests>=2.0", "uvicorn[standard]"
 * @returns {{ name: string, version: string|null, extras?: string[] }} `extras` only when there are any
 */
function parsePython(input) {
  // As in a requirements.txt: "tomli (>=2) ; python_version < '3.11' --hash=…"
  const requirement = input
    .replace(/\s+/g, " ")
    .split(";")[0]
    .split(" --")[0]
    .trim()
    .replace(/^([\w.-]+ ?(?:\[[^\]]*\])?) ?\(([^()]*)\)$/, "$1$2");
  const match = requirement.match(
    /^([A-Za-z0-9][A-Za-z0-9._-]*)[ ]?(?:\[([^\]]*)\])?[ ]?(?:(===|==|>=|<=|!=|~=|>|<)\s*(.+))?$/,
  );
  // Not a package name, for example an address. It is shown, but never looked up.
  if (!match) return { name: hideCredentials(input), version: null };
  const extras = (match[2] ?? "").split(/[\s,]+/).filter(Boolean).map(normalizeExtra);
  return {
    name: match[1],
    version: match[3] ? `${match[3]}${match[4]}` : null,
    ...(extras.length > 0 && { extras }),
  };
}

/**
 * Parses a raw Go module identifier into { name, version }.
 * The version is separated from the module path by "@", or by whitespace as in a
 * go.mod line. A leading `require` and a trailing `// comment` are ignored.
 * Returns version 'latest' when no version is specified.
 * @param {string} input - trimmed user input, e.g. "github.com/gin-gonic/gin", "github.com/gin-gonic/gin@v1.9.1", "github.com/gin-gonic/gin v1.9.1 // indirect"
 * @returns {{ name: string, version: string }}
 */
function parseGo(input) {
  const spec = input
    .replace(/\s\/\/[\s\S]*$/, "")
    .replace(/^require\s+/, "")
    .trim();
  const goModLine = spec.match(/^([^\s@]+)\s+(v\d\S*|latest)$/);
  if (goModLine) return { name: goModLine[1], version: goModLine[2] };

  const atIdx = spec.indexOf("@");
  if (atIdx === -1) return { name: spec, version: "latest" };
  const version = spec.slice(atIdx + 1);
  return { name: spec.slice(0, atIdx), version: version || "latest" };
}

/**
 * Parses a raw Rust crate identifier into { name, version }.
 * The version requirement is separated from the crate name by "@" (e.g.
 * "tokio@1.35", "clap@^4"). The version part may be any Cargo version
 * requirement, which the resolver interprets with Cargo SemVer rules.
 * Returns version 'latest' when no version is specified.
 * @param {string} input - trimmed user input, e.g. "serde", "tokio@1", "clap@^4.5"
 * @returns {{ name: string, version: string }}
 */
function parseRust(input) {
  const atIdx = input.indexOf("@");
  if (atIdx === -1) return { name: input, version: "latest" };
  const version = input.slice(atIdx + 1);
  return { name: input.slice(0, atIdx), version: version || "latest" };
}

/**
 * Parses a raw user-supplied package identifier into { name, version } for the given ecosystem.
 * Delegates to the ecosystem-specific parser (parseNpm, parsePython, parseGo, parseRust).
 *
 * For npm, go, and rust, version is 'latest' when not specified.
 * For python, version is null when no PEP 440 specifier is present (resolves to latest stable).
 *
 * @param {string} raw - raw user input, e.g. "eslint@8", "requests>=2.0", "github.com/gin-gonic/gin@latest"
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @returns {{ name: string, version: string|null }}
 */
export function parsePackageInput(raw, ecosystem) {
  const input = raw.trim();
  if (ecosystem === "npm") return parseNpm(input);
  if (ecosystem === "go") return parseGo(input);
  if (ecosystem === "rust") return parseRust(input);
  return parsePython(input);
}
