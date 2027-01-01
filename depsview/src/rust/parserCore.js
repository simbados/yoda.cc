/**
 * Pure string parsers for Rust / Cargo dependency files.
 * No filesystem or network access — safe to load in browser environments via the
 * web/src symlink. Implements a minimal TOML reader scoped to what Cargo.toml and
 * Cargo.lock actually use (top-level tables, [[array]] tables, scalar string and
 * integer values, single-line and multi-line arrays of strings, single-line
 * inline tables). Full TOML compliance is intentionally out of scope.
 *
 * References:
 *   https://doc.rust-lang.org/cargo/guide/cargo-toml-vs-cargo-lock.html
 *   https://doc.rust-lang.org/cargo/reference/manifest.html
 *   https://doc.rust-lang.org/cargo/reference/specifying-dependencies.html
 *   https://doc.rust-lang.org/cargo/reference/pkgid-spec.html
 */

import { hideCredentials } from "../util/credentials.js";

/**
 * Normalises a crate name for use as a Map key (lowercase, runs of `-`/`_`
 * collapsed to a single `-`). crates.io treats `foo-bar` and `foo_bar` as
 * distinct crates, but normalisation here is only ever used for deduplication
 * within a single run, so a slightly tolerant key is safe.
 * @param {string} name
 * @returns {string}
 */
export function normalizeCrateName(name) {
  return name.toLowerCase().replace(/[-_]+/g, "-");
}

/**
 * Strips a single trailing `#` comment from a TOML line, while leaving `#`
 * characters that sit inside double-quoted strings untouched. Quote tracking is
 * single-pass and does not honour escapes inside basic strings — sufficient for
 * Cargo files where comments after string values are exceedingly rare.
 * @param {string} line
 * @returns {string}
 */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

/**
 * Unwraps a TOML basic (double-quoted) or literal (single-quoted) string.
 * For anything that does not look like a quoted string, returns the trimmed
 * input unchanged. No escape processing is performed; Cargo file string values
 * (crate names, version requirements, URLs, paths) never need it in practice.
 * @param {string} raw
 * @returns {string}
 */
function unquote(raw) {
  const s = raw.trim();
  if (s.length >= 2) {
    const first = s[0],
      last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

/**
 * Splits an inline-table body or array body into top-level comma-separated
 * tokens while respecting nested `[]` / `{}` brackets and double-quoted strings.
 * Empty tokens that result from a trailing comma are filtered out.
 * @param {string} body
 * @returns {string[]}
 */
function splitTopLevel(body) {
  const out = [];
  let depthBrace = 0,
    depthBracket = 0,
    inStr = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"' && body[i - 1] !== "\\") inStr = !inStr;
    if (inStr) continue;
    if (c === "{") depthBrace++;
    else if (c === "}") depthBrace--;
    else if (c === "[") depthBracket++;
    else if (c === "]") depthBracket--;
    else if (c === "," && depthBrace === 0 && depthBracket === 0) {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  const tail = body.slice(start);
  if (tail.trim() !== "") out.push(tail);
  return out;
}

/**
 * Parses the body of an inline table (the text inside `{ ... }`) into a flat
 * `{ key: rawValueString }` map. Values keep their TOML literal form so the
 * caller can decide whether to unquote them, parse them as arrays, etc.
 * @param {string} body - text between the surrounding braces (braces excluded)
 * @returns {Record<string, string>}
 */
function parseInlineTable(body) {
  const fields = {};
  for (const token of splitTopLevel(body)) {
    const eqIdx = token.indexOf("=");
    if (eqIdx === -1) continue;
    const key = unquote(token.slice(0, eqIdx));
    const val = token.slice(eqIdx + 1).trim();
    if (key) fields[key] = val;
  }
  return fields;
}

/**
 * Joins a TOML multi-line array literal that begins on `firstLine` (which
 * already contains the opening `[`) by consuming subsequent lines from
 * `lines` starting at `startIdx`. Returns the concatenated body (everything
 * after the opening `[` up to and excluding the matching `]`) plus the line
 * index of the closing bracket. When the array is single-line, returns the
 * inner body and the same start index.
 *
 * The joiner is bracket-depth aware so nested arrays inside inline tables do
 * not terminate the outer scan prematurely.
 *
 * @param {string} firstLine    - the first physical line, expected to contain `[`
 * @param {string[]} lines      - the full line array
 * @param {number}  startIdx    - index of `firstLine` in `lines`
 * @returns {{ body: string, endIdx: number }}
 */
function joinMultilineArray(firstLine, lines, startIdx) {
  const openIdx = firstLine.indexOf("[");
  if (openIdx === -1) return { body: "", endIdx: startIdx };

  let depthBracket = 0,
    depthBrace = 0,
    inStr = false;
  let collected = "";
  for (let i = startIdx; i < lines.length; i++) {
    const line = i === startIdx ? firstLine.slice(openIdx + 1) : lines[i];
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (c === '"' && line[j - 1] !== "\\") inStr = !inStr;
      if (!inStr) {
        if (c === "[") depthBracket++;
        else if (c === "]") {
          if (depthBracket === 0 && depthBrace === 0) {
            collected += line.slice(0, j);
            return { body: collected, endIdx: i };
          }
          depthBracket--;
        } else if (c === "{") depthBrace++;
        else if (c === "}") depthBrace--;
      }
    }
    collected += line + "\n";
  }
  return { body: collected, endIdx: lines.length - 1 };
}

/**
 * Recognised section header in a TOML file: returns the trimmed header path
 * and whether it was an `[[array of tables]]` header. Returns null when the
 * line is not a header.
 * @param {string} line - already trimmed
 * @returns {{ path: string, isArray: boolean }|null}
 */
function parseHeader(line) {
  const arr = line.match(/^\[\[(.+?)\]\]\s*$/);
  if (arr) return { path: arr[1].trim(), isArray: true };
  const tbl = line.match(/^\[(.+?)\]\s*$/);
  if (tbl) return { path: tbl[1].trim(), isArray: false };
  return null;
}

/**
 * Finds the end of an inline table that may span lines and returns its text.
 * @param {string} value - text from the opening `{` to the end of its line
 * @param {string[]} lines
 * @param {number} startIdx - index of the line `value` comes from
 * @returns {{ text: string, endIdx: number }|null} null when the table never closes
 */
function joinInlineTable(value, lines, startIdx) {
  let depth = 0;
  let inStr = false;
  let collected = "";
  for (let i = startIdx; i < lines.length; i++) {
    const line = i === startIdx ? value : lines[i];
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (c === '"' && line[j - 1] !== "\\") inStr = !inStr;
      if (inStr) continue;
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        return { text: collected + line.slice(0, j + 1), endIdx: i };
      }
    }
    collected += line + "\n";
  }
  return null;
}

/**
 * Reads the strings of a TOML array literal.
 * @param {string|undefined} raw - e.g. `["derive", "rc"]`
 * @returns {string[]}
 */
function parseStringArray(raw) {
  const text = (raw ?? "").trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return [];
  return splitTopLevel(text.slice(1, -1)).map(unquote).filter(Boolean);
}

/**
 * Classifies a Cargo dependency table. `includeDev` controls whether
 * `[dev-dependencies]` (and the same name under any `[target.<cfg>.…]` prefix) are
 * included. A table for one crate, such as `[dependencies.serde]`, is recognised for
 * every kind; `crate` then holds the crate's local name.
 *
 * Recognised tables:
 *   - [dependencies]
 *   - [build-dependencies]
 *   - [dev-dependencies]                       (when includeDev)
 *   - [target.<cfg>.dependencies]
 *   - [target.<cfg>.build-dependencies]
 *   - [target.<cfg>.dev-dependencies]          (when includeDev)
 *   - [workspace.dependencies]
 *
 * The `<cfg>` portion is matched lazily so quoted target triples like
 * `"cfg(unix)"` are handled without a TOML-quoted-key parser.
 *
 * @param {string} sectionPath
 * @param {boolean} includeDev
 * @returns {{ kind: 'normal'|'build'|'dev'|'workspace', crate: string|null }|null}
 */
function classifyDependencyTable(sectionPath, includeDev) {
  const match = sectionPath.match(
    /^(workspace\.|target\..+\.)?(build-|dev-)?dependencies(?:\.("[^"]+"|'[^']+'|[\w-]+))?$/i,
  );
  if (!match) return null;
  const [, prefix, variant, rawCrate] = match;
  const crate = rawCrate ? unquote(rawCrate) : null;
  if (prefix === "workspace.") return variant ? null : { kind: "workspace", crate };
  if (variant === "dev-") return includeDev ? { kind: "dev", crate } : null;
  return { kind: variant === "build-" ? "build" : "normal", crate };
}

/**
 * Returns true when a Cargo dependency-table entry should be treated as a
 * non-standard source rather than a public crates.io lookup. Recognises `git`,
 * `path`, and (alternative) `registry` keys inside the inline table.
 *
 * `workspace = true` is **not** dangerous — the resolved version comes from the
 * root workspace `[workspace.dependencies]` table, but it is still a crates.io
 * reference. We surface workspace entries as a soft "skip" rather than a flag.
 *
 * @param {Record<string,string>} fields - already-parsed inline-table fields
 * @returns {string|null} reason string when dangerous; null otherwise
 */
function inlineTableDangerReason(fields) {
  if (fields.git !== undefined) return "git dependency";
  if (fields.path !== undefined) return "path dependency";
  if (fields.registry !== undefined || fields["registry-index"] !== undefined) return "alternative registry";
  return null;
}

/**
 * Lists the crates a manifest declares itself. Patched ones are included, because a Cargo.lock
 * can still take them from crates.io.
 * @param {ReturnType<parseCargoToml>} manifest
 * @returns {string[]}
 */
export function directCrateNames({ deps, dangerousDeps }) {
  return [...deps, ...dangerousDeps.filter((dep) => dep.isPatched)].map((dep) => dep.name);
}

/** Keys that describe a crate, as opposed to names of crates. */
const PATCH_FIELDS = new Set(
  ["git", "branch", "tag", "rev", "path", "version", "registry", "registry-index", "package"].concat([
    "features",
    "default-features",
    "optional",
  ]),
);

/**
 * Finds the crates named in one line of `[patch]` or `[replace]`.
 *
 * Examples:
 *   foo = { git = "…" }                      → foo
 *   foo2 = { package = "foo", path = "…" }   → foo2, foo
 *   crates-io = { foo = { path = "…" } }     → crates-io, foo
 *   "https://…/crates.io-index#foo:1.0.0"    → foo
 *
 * @param {string} key
 * @param {string} value
 * @returns {string[]} can also contain the name of a source, such as "crates-io"
 */
function readPatchedNames(key, value) {
  const [first, ...rest] = unquote(key).replace(/^.*#/, "").replace(/:.*$/, "").match(/[\w-]+/g) ?? [];
  // Texts can look like keys: "https://host.invalid/a/foo.git". Quoted keys are kept.
  const withoutTexts = value.replace(/("[^"]*"|'[^']*')(\s*[.=])?/g, (text, _, after) => (after ? text : '""'));
  const keys = [...withoutTexts.matchAll(/(?:^|[^\w-])([\w-]+)["']?\s*[.=]/g)].map((match) => match[1]);
  const renamed = [...value.matchAll(/(?:^|[^\w-])package["']?\s*=\s*["']([^"']+)/g)].map((match) => match[1]);
  const names = [...rest, ...keys].filter((name) => !PATCH_FIELDS.has(name));
  return [first, ...names, ...renamed, ...(/\bpackage["']?$/.test(key) ? [unquote(value.replace(/,\s*$/, ""))] : [])].filter(Boolean);
}

/**
 * Parses a Cargo.toml manifest into a list of declared dependencies plus a
 * dangerousDeps array for non-registry entries (`git = ...`, `path = ...`,
 * `registry = ...`).
 *
 * Behaviour:
 *   - `[dependencies]` and `[build-dependencies]` are always included.
 *   - `[dev-dependencies]` is included only when `includeDev` is true.
 *   - `[target.<cfg>.dependencies]` tables are honoured the same way.
 *   - `[workspace.dependencies]` is read so workspace-inherited deps in the
 *     root manifest still contribute crates to the resolution set.
 *   - `package = "foo"` (renamed deps) resolves the on-registry crate name
 *     from the `package` key; the key itself becomes the local alias.
 *   - `workspace = true` entries are skipped because their version lives in the
 *     workspace root manifest. When that is this same file, the features they add
 *     are kept.
 *   - `[features]` entries such as `"tokio/full"` add to that dependency's features,
 *     because Cargo.lock covers all features of the project.
 *
 * @param {string} content
 * @param {boolean} [includeDev=false]
 * @returns {{
 *   deps: Array<{ name: string, versionSpec: string|null, features?: string[], defaultFeatures?: false }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>
 * }} `features` and `defaultFeatures` are only present when the manifest sets them
 */
export function parseCargoToml(content, includeDev = false) {
  const lines = content.split("\n").map((line) => stripComment(line.replace(/\r$/, "")));
  const declared = [];
  const seen = new Set();
  const extraFeatures = new Map();

  /** Remembers features that another part of the manifest adds to a dependency. */
  const addFeatures = (localName, features) => {
    if (!extraFeatures.has(localName)) extraFeatures.set(localName, new Set());
    for (const feature of features) extraFeatures.get(localName).add(feature);
  };

  /** Switches default features on for a dependency that the workspace declares without them. */
  const inheritedDefaults = new Set();

  /** Records one dependency, unless its table already declared the same name. */
  const declare = (table, localName, fields, spec) => {
    const isInherited = fields.workspace === "true";
    const features = parseStringArray(fields.features);
    const defaults = fields["default-features"] ?? fields.default_features;
    if (isInherited) {
      addFeatures(localName, features);
      if (defaults === "true") inheritedDefaults.add(localName);
      return;
    }
    const key = JSON.stringify([table, localName]);
    if (seen.has(key)) return;
    seen.add(key);
    declared.push({ localName, fields, features, defaultFeatures: defaults !== "false", spec });
  };

  /** Names of crates that [patch] or [replace] takes from elsewhere. */
  const patched = new Set();
  /** Records the names in one line of such a table, which can be written in many ways. */
  const addPatched = (key, value) => readPatchedNames(key, value).forEach((name) => patched.add(name));
  let isPatchTable = false;
  let section = null;
  let isFeatureTable = false;
  let table = "";
  let crateTable = null;
  let openCrates = new Map();
  let hasUnclosedTable = false;

  /** Returns the fields of a crate that is described over several lines. */
  const openCrate = (name) => {
    if (!openCrates.has(name)) openCrates.set(name, {});
    return openCrates.get(name);
  };

  /** Records the crates described over several lines once their table ends. */
  const finishTable = () => {
    for (const [name, fields] of openCrates) {
      const spec = Object.entries(fields).map(([key, value]) => `${key} = ${value}`);
      declare(table, name, fields, `${name} = { ${spec.join(", ")} }`);
    }
    openCrates = new Map();
    crateTable = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const header = parseHeader(line);
    if (header) {
      finishTable();
      section = header.isArray ? null : classifyDependencyTable(header.path, includeDev);
      isFeatureTable = !header.isArray && header.path === "features";
      const patch = header.path.match(/^(?:patch(?:\.(?:"[^"]*"|'[^']*'|[\w-]+))?|replace)(?:\.(.+))?$/);
      // A table for another source, such as [patch."https://host.invalid/a/b"], leaves crates.io alone.
      isPatchTable = patch !== null && !/^patch\.["'](?!.*crates\.io)/.test(header.path);
      if (isPatchTable && patch[1]) addPatched(patch[1], "");
      table = header.path;
      if (section?.crate) {
        table = header.path.slice(0, header.path.lastIndexOf("dependencies") + 12);
        // A crate may itself be called "…dependencies"; its table is still unique.
        crateTable = openCrate(section.crate);
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if ((!section && !isFeatureTable && !isPatchTable) || eqIdx === -1) continue;
    const rawKey = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (!rawKey) continue;
    if (isPatchTable) {
      addPatched(rawKey, value);
      continue;
    }

    if (value.startsWith("{") && !hasUnclosedTable) {
      const joined = joinInlineTable(value, lines, i);
      // One table that never closes means a broken file; searching again for every
      // further line would take very long.
      hasUnclosedTable = !joined;
      if (joined) {
        value = joined.text;
        i = joined.endIdx;
      }
    } else if (value.startsWith("[")) {
      const joined = joinMultilineArray(value, lines, i);
      value = `[${joined.body}]`;
      i = joined.endIdx;
    }

    const dottedKey = rawKey.match(/^("[^"]+"|'[^']+'|[\w-]+)\s*\.\s*([\w-]+)$/);
    if (isFeatureTable) {
      for (const entry of parseStringArray(value)) {
        const match = entry.match(/^([^/?]+)\??\/(.+)$/);
        if (match) addFeatures(match[1], [match[2]]);
      }
    } else if (crateTable) {
      crateTable[unquote(rawKey)] = value;
    } else if (dottedKey) {
      // `serde.version = "1"` is short for a key in the crate's own table.
      openCrate(unquote(dottedKey[1]))[unquote(dottedKey[2])] = value;
    } else if (value.startsWith('"') || value.startsWith("'")) {
      declare(table, unquote(rawKey), { version: value }, `${rawKey} = ${value}`);
    } else if (value.startsWith("{") && value.endsWith("}")) {
      const fields = parseInlineTable(value.slice(1, -1));
      declare(table, unquote(rawKey), fields, `${rawKey} = ${value}`);
    }
  }
  finishTable();

  const deps = [];
  const dangerousDeps = [];
  for (const { localName, fields, features, defaultFeatures, spec } of declared) {
    const name = fields.package ? unquote(fields.package) : localName;
    const reason =
      inlineTableDangerReason(fields) ?? (patched.has(name) ? "taken from elsewhere by [patch]" : null);
    if (reason) {
      // Only Cargo.lock tells whether a patch is in use.
      const isPatched = !inlineTableDangerReason(fields);
      dangerousDeps.push({ name, spec: hideCredentials(spec), reason, ...(isPatched && { isPatched }) });
      continue;
    }
    const allFeatures = [...new Set([...features, ...(extraFeatures.get(localName) ?? [])])];
    deps.push({
      name,
      versionSpec: fields.version ? unquote(fields.version) : null,
      ...(allFeatures.length > 0 && { features: allFeatures }),
      ...(!defaultFeatures && !inheritedDefaults.has(localName) && { defaultFeatures: false }),
    });
  }

  return { deps, dangerousDeps };
}

/**
 * Source URL prefixes that identify the public crates.io registry. Cargo
 * historically uses the git-protocol URL and, since 1.70, the sparse-protocol
 * URL. The sparse form is sometimes rewritten by Cargo when migrating
 * lockfiles, but both forms appear in the wild and both are treated as
 * "public registry" here.
 */
const CRATES_IO_SOURCES = new Set([
  "registry+https://github.com/rust-lang/crates.io-index",
  "sparse+https://index.crates.io/",
]);

/**
 * Returns true when a Cargo.lock `source` field value points at the public
 * crates.io registry (either the git or sparse protocol URL).
 * @param {string|null|undefined} source
 * @returns {boolean}
 */
export function isCratesIoSource(source) {
  if (!source) return false;
  return CRATES_IO_SOURCES.has(source);
}

/**
 * Parses a Cargo.lock file into a deduplicated list of `[[package]]` entries, including
 * the `[root]` table of old files.
 *
 * Each returned entry carries the package `name`, `version`, and the raw
 * `source` string (or null when omitted, which Cargo does for workspace
 * members and path-only crates — i.e. the project under analysis itself).
 *
 * `dependencies` holds the entries as written: "name", "name version" when the name is
 * listed in several versions, or "name version (source)" in older files.
 *
 * Packages with `source === null` are kept in the result so the caller can
 * decide whether to filter them out (the partitioner does — workspace
 * members are not registry-resolvable).
 *
 * @param {string} content
 * @returns {Array<{ name: string, version: string, source: string|null, dependencies: string[] }>}
 */
export function parseCargoLock(content) {
  const lines = content.split("\n");
  const packages = [];

  let inPackage = false;
  let current = null;

  /** Pushes the current package once its block ends, deduplicating on name@version@source. */
  const seen = new Set();
  const flush = () => {
    if (!current) return;
    if (!current.name || !current.version) {
      current = null;
      return;
    }
    const key = `${current.name}@${current.version}@${current.source ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      packages.push(current);
    }
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = stripComment(lines[i]).replace(/\r$/, "");
    const line = raw.trim();
    if (!line) continue;

    const header = parseHeader(line);
    if (header) {
      flush();
      // Before 2018, Cargo described the project itself in a [root] table.
      inPackage = header.path === (header.isArray ? "package" : "root");
      if (inPackage) current = { name: "", version: "", source: null, dependencies: [] };
      continue;
    }

    if (!inPackage || !current) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1).trim();

    if (key === "dependencies") {
      const { body, endIdx } = joinMultilineArray(value, lines, i);
      current.dependencies = splitTopLevel(body).map(unquote).filter(Boolean);
      i = endIdx;
      continue;
    }

    if (key === "name") current.name = unquote(value);
    else if (key === "version") current.version = unquote(value);
    else if (key === "source") current.source = unquote(value);
    // `checksum` and other fields are ignored.
  }
  flush();

  return packages;
}
