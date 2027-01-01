/**
 * pnpm-lock.yaml parser.
 * Uses a line-based state machine instead of a YAML library to avoid
 * third-party dependencies.  Supports lockfile format versions 5, 6, 9 and 12.
 * Version 13 is written as JSON and read through pnpmNextLock.js. One file can hold
 * documents of both kinds; their packages are combined.
 *
 * Format summary:
 *   v5  (pnpm ≤6)  lockfileVersion: 5.x
 *     packages section key:  /name/version:      (scoped: /@scope/name/version:)
 *     peer-dep suffix:       /name/version_peer@x or /name/version_<hash>
 *     dev flag:              dev: true  inside each entry block
 *
 *   v6  (pnpm 7/8) lockfileVersion: '6.0'
 *     packages section key:  /name@version:      (scoped: /@scope/name@version:)
 *     dev flag:              dev: true  inside each entry block
 *
 *   v9  (pnpm 9+)  lockfileVersion: '9.0'
 *     packages section key:  name@version:       (scoped: @scope/name@version:)
 *     peer-dep suffix:       name@version(peer@x)(peer2@y):
 *                            (multiple ()-groups; nested () legal inside each group)
 *     patch suffix:          name@version(patch_hash=…)         optionally
 *                            followed by (peer@x)(peer2@y) suffix
 *     dev flag:              absent from packages; read from importers: section
 *
 *   v12 (pnpm 12)  like v9; packages from a named registry carry its name:
 *     packages section key:  name@registry-name:version:
 *
 * v6/v9 key parsing mirrors pnpm's @pnpm/deps.path package (see
 * deps/path/src/index.ts upstream): use indexOf('@', 1) to find the
 * name/version boundary (handles scoped names and specs that themselves
 * contain '@'), and walk backwards from the trailing ')' counting paren
 * nesting to find the start of the outermost suffix.
 *
 * Non-tarball resolution kinds (directory / git / binary / custom:* per the
 * Resolution union in @pnpm/lockfile.types) are surfaced via
 * parsePnpmDangerousDeps so they appear in the "non-standard sources" panel
 * instead of being sent to the public registry with a junk version string.
 */

import {
  nextDirectDependencies,
  nextMajorVersion,
  nextPackages,
  splitPnpmLock,
} from "./pnpmNextLock.js";

/** Lock file versions depsview can read, by the way the document is written. */
const KNOWN_YAML_VERSIONS = new Set([5, 6, 9, 12]);
const KNOWN_NEXT_VERSIONS = new Set([13]);

/** Explains each `resolution.type`. */
const TYPE_REASONS = {
  directory: "local folder (resolution.type: directory)",
  git: "git source (resolution.type: git)",
  binary: "binary download (resolution.type: binary)",
};

/** Version prefixes of tools that pnpm installs from somewhere other than npm. */
const TOOL_PREFIXES = new Set(["runtime", "tool", "aqua", "gh-release", "crate"]);

/**
 * Explains why a package cannot be looked up on the public npm registry.
 *
 * Examples:
 *   ("a@1.0.0", "1.0.0", null, null)               → null (a normal package)
 *   ("a@1.0.0", "1.0.0", "git", null)              → "git source (resolution.type: git)"
 *   ("a@corp:1.2.3", "corp:1.2.3", null, null)     → 'other registry ("corp")'
 *   ("npm.corp.invalid/a/1.0.0", "1.0.0", null, null) → 'other registry ("npm.corp.invalid")'
 *
 * @param {string}      key     - package key as written in the file
 * @param {string}      version - version part of the package key
 * @param {string|null} type    - `resolution.type`
 * @param {string|null} tarball - `resolution.tarball`; its host is checked later
 * @returns {string|null}
 */
function nonRegistryReason(key, version, type, tarball) {
  if (type && Object.hasOwn(TYPE_REASONS, type)) return TYPE_REASONS[type];
  if (type?.startsWith("custom:")) return `custom resolver (${type})`;
  // Up to v6, a key can start with the host of another registry: "host/name/1.0.0".
  const host = key.match(/^([^@/]+)\//)?.[1];
  const prefix = version.match(/^([^:/]+):/)?.[1];
  if (TOOL_PREFIXES.has(prefix)) return `tool installed by pnpm (${prefix})`;
  if (type) return `other source (resolution.type: ${type})`;
  if (prefix === "file") return TYPE_REASONS.directory;
  if (prefix && !/^(?:https?|ssh|git(?:\+\w+)?)$/.test(prefix)) return `other registry ("${prefix}")`;
  if (tarball) return null;
  if (prefix) return "direct URL";
  return host ? `other registry ("${host}")` : null;
}

/**
 * Lists every package of the JSON-style documents with the reason why it cannot be
 * looked up, if there is one.
 * @param {object[]} documents
 * @returns {Array<{ name: string, version: string, dev: boolean, resolved: string|null, reason: string|null }>}
 */
function readNextPackages(documents) {
  return documents.flatMap((doc) =>
    nextPackages(doc).flatMap(([key, { resolution }]) => {
      const parsed = parsePackageKey(key, nextMajorVersion(doc));
      if (!parsed) return [];
      const type = typeof resolution?.type === "string" ? resolution.type : null;
      const resolved = typeof resolution?.tarball === "string" ? resolution.tarball : null;
      return [{ ...parsed, dev: false, resolved, reason: nonRegistryReason(key, parsed.version, type, resolved) }];
    }),
  );
}

/**
 * Lists the lock file versions in a file that depsview does not know.
 * @param {string} content
 * @returns {string[]}
 */
function unknownPnpmVersions(content) {
  const { yaml, next } = splitPnpmLock(content);
  const yamlVersions = [...yaml.matchAll(/^['"]?lockfileVersion['"]?:\s*['"]?([\d.]+)/gm)].map((m) => m[1]);
  return [
    ...yamlVersions.filter((version) => !KNOWN_YAML_VERSIONS.has(parseInt(version, 10))),
    ...next
      .filter((doc) => !KNOWN_NEXT_VERSIONS.has(nextMajorVersion(doc)))
      .map((doc) => (typeof doc.lockfileVersion === "string" && doc.lockfileVersion.match(/^\d[\d.]*$/)?.[0]) || "unknown"),
  ];
}

/**
 * Returns the notes shown with the results of a pnpm-lock.yaml.
 * @param {string} content
 * @returns {string|null}
 */
function getPnpmNote(content) {
  const { yaml, next } = splitPnpmLock(content);
  const unknown = unknownPnpmVersions(content);
  const major = next.length ? nextMajorVersion(next.at(-1)) : getPnpmMajorVersion(yaml);
  const notes = [
    unknown.length > 0 &&
      `depsview does not know pnpm lock file version ${unknown.join(", ")}. Packages may be missing from this list.`,
    unknown.length === 0 &&
      major >= 9 &&
      `pnpm-lock.yaml v${major} does not flag transitive packages as dev-only — dev classification is derived from direct devDependencies across every importer.`,
  ].filter(Boolean);
  return notes.length ? notes.join(" ") : null;
}

/**
 * Removes one pair of surrounding quotes.
 * @param {string} text
 * @returns {string}
 */
function unquote(text) {
  return text.replace(/^['"]|['"]$/g, "");
}

/**
 * Walks backwards from a trailing ')' counting paren nesting, mirroring
 * pnpm's indexOfDepPathSuffix in deps/path/src/index.ts.
 *
 * When the open-paren counter returns to zero between two characters, the
 * character at i+1 is the start of the outermost ()-group. If that group is
 * the literal "(patch_hash=…)", any further peer-deps group starting after
 * the patch group is reported separately.
 *
 * @param {string} s - depPath, with v5/v6 leading '/' already stripped
 * @returns {{ peersIndex: number, patchHashIndex: number }} -1 for absent
 */
function indexOfDepPathSuffix(s) {
  if (!s.endsWith(")")) return { peersIndex: -1, patchHashIndex: -1 };
  let open = 1;
  for (let i = s.length - 2; i >= 0; i--) {
    if (s[i] === "(") open--;
    else if (s[i] === ")") open++;
    else if (open === 0) {
      if (s.substring(i + 1).startsWith("(patch_hash=")) {
        return {
          patchHashIndex: i + 1,
          peersIndex: s.indexOf("(", i + 2),
        };
      }
      return { patchHashIndex: -1, peersIndex: i + 1 };
    }
  }
  return { peersIndex: -1, patchHashIndex: -1 };
}

/**
 * Removes the outermost peer-deps and patch-hash suffixes from a v6/v9
 * depPath. Mirrors pnpm's removeSuffix() in deps/path/src/index.ts.
 *
 * @param {string} s
 * @returns {string}
 */
function stripPnpmSuffix(s) {
  const { peersIndex, patchHashIndex } = indexOfDepPathSuffix(s);
  if (patchHashIndex !== -1) return s.substring(0, patchHashIndex);
  if (peersIndex !== -1) return s.substring(0, peersIndex);
  return s;
}

/**
 * Parses a package entry key from the packages: section into { name, version }.
 *
 * For v5, name and version are separated by '/' so lastIndexOf('/') is correct.
 * For v6/v9, the boundary is '@' but the spec part can itself contain '@'
 * (npm: aliases, git+ssh URLs), so we use indexOf('@', 1) — same algorithm as
 * pnpm's @pnpm/deps.path parse(). The leading '@' of scoped names is skipped
 * by starting the search at index 1.
 *
 * @param {string} key           - key text with leading/trailing quotes and trailing ':' already stripped
 * @param {number} majorVersion  - parsed major version of the lockfile
 * @returns {{ name: string, version: string }|null} null when the key cannot be parsed
 */
function parsePackageKey(key, majorVersion) {
  let s = key.startsWith("/") ? key.slice(1) : key;

  if (majorVersion <= 5) {
    const lastSlash = s.lastIndexOf("/");
    if (lastSlash === -1) return null;
    // Peers and patches follow the version after "_", which no npm version contains:
    // "/name/1.0.0_react@17.0.2" or "/name/1.0.0_<hash>".
    const version = s.slice(lastSlash + 1).split("_")[0];
    return { name: s.slice(0, lastSlash), version };
  }

  s = stripPnpmSuffix(s);

  const atIdx = s.indexOf("@", 1);
  if (atIdx === -1) return null;
  const name = s.slice(0, atIdx);
  const version = s.slice(atIdx + 1);
  if (!name || !version) return null;
  return { name, version };
}

/**
 * Reads the major version number from a pnpm-lock.yaml file.
 * Returns 6 as a conservative default when the field is absent.
 * @param {string} content - raw pnpm-lock.yaml file content
 * @returns {number}
 */
function getPnpmMajorVersion(content) {
  for (const line of content.split("\n")) {
    const m = line.match(/^['"]?lockfileVersion['"]?:\s*['"]?(\d+)/);
    if (m) return parseInt(m[1], 10);
  }
  return 6;
}

/**
 * Extracts the value of `type:` from a single-line inline `resolution: {…}`
 * block. Returns null when no type field is present (the typical TarballResolution
 * shape: `resolution: {integrity: …, tarball: …}` has no type field).
 *
 * Matches values with or without surrounding quotes, terminated by ',', '}',
 * whitespace, or end of line — sufficient for the inline form pnpm always emits.
 *
 * @param {string} resolutionLine - the trimmed line beginning with "resolution:"
 * @returns {string|null}
 */
function extractResolutionType(resolutionLine) {
  const m = resolutionLine.match(/[{,]\s*['"]?type['"]?\s*:\s*['"]?([^,}\s'"]+)/);
  return m ? m[1] : null;
}

/**
 * Extracts the tarball URL from a single-line `resolution: {…}` block.
 * @param {string} resolutionLine - the trimmed line beginning with "resolution:"
 * @returns {string|null}
 */
function extractTarball(resolutionLine) {
  const m = resolutionLine.match(/[{,]\s*['"]?tarball['"]?\s*:\s*([^,}\s]+)/);
  return m ? m[1].replace(/^['"]|['"]$/g, "") : null;
}

/**
 * Lists every package of the YAML documents with the reason why it cannot be looked up,
 * if there is one. Reading starts from the package key alone, so an entry with missing
 * or unusual details never loses its reason.
 * @param {string} yaml
 * @param {number} majorVersion
 * @returns {Array<{ name: string, version: string, dev: boolean, resolved: string|null, reason: string|null }>}
 */
function readYamlPackages(yaml, majorVersion) {
  const packages = [];
  let inPackages = false;
  let current = null;
  let inResolution = false;

  for (const rawLine of yaml.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inPackages = unquote(trimmed.slice(0, -1)) === "packages" && trimmed.endsWith(":");
      current = null;
    } else if (!inPackages) {
      continue;
    } else if (indent === 2 && trimmed.endsWith(":")) {
      const key = unquote(trimmed.slice(0, -1));
      const parsed = parsePackageKey(key, majorVersion);
      current = parsed && { ...parsed, key, dev: false, resolution: [] };
      inResolution = false;
      if (current) packages.push(current);
    } else if (indent === 4 && current) {
      inResolution = /^['"]?resolution['"]?\s*:/.test(trimmed);
      if (inResolution) current.resolution.push(trimmed);
      if (trimmed === "dev: true") current.dev = true;
    } else if (inResolution && current) {
      current.resolution.push(trimmed);
    }
  }

  return packages.map(({ key, resolution, ...pkg }) => {
    // Joined, a resolution reads the same whether it was written on one line or several.
    const text = resolution.join(",");
    const resolved = extractTarball(text);
    const reason =
      nonRegistryReason(key, pkg.version, extractResolutionType(text), resolved) ??
      // pnpm writes no escapes here. They could hide an address.
      (text.includes("\\") ? "source cannot be read" : null);
    return { ...pkg, resolved, reason };
  });
}

/**
 * Parses a pnpm-lock.yaml file and returns a flat, deduplicated list of
 * installed packages.
 *
 * Algorithm:
 *   1. Detect the lockfile major version from the lockfileVersion: field.
 *   2. Read the packages (readYamlPackages, readNextPackages). Packages that are not on
 *      an npm registry carry a reason; they are left out here so that they never reach
 *      the resolver, and are reported by parsePnpmDangerousDeps.
 *   3. For v9, walk the importers: section to collect direct dep classifications:
 *        prodImporterNames  — names under dependencies / optionalDependencies
 *        devImporterNames   — names under devDependencies
 *      A name is "dev-only" iff it appears in devImporterNames AND not in
 *      prodImporterNames across the union of all importers. This handles the
 *      monorepo case where the same name is dev in one workspace and prod in
 *      another — the package is shipping and must not be excluded.
 *   4. Deduplicate by name@version and address.
 *   5. Filter out dev-only packages unless includeTests is true.
 *
 * @param {string}  content              - raw pnpm-lock.yaml file content
 * @param {boolean} [includeTests=false] - when true, dev packages are included
 * @returns {Array<{ name: string, version: string, resolved: string|null }>}
 */
function parsePnpmLock(content, includeTests = false) {
  const { yaml, next } = splitPnpmLock(content);
  const lines = yaml.split("\n");
  const majorVersion = getPnpmMajorVersion(yaml);

  /** @type {Set<string>} direct prod/optional dep names across every importer (v9) */
  const prodImporterNames = new Set();
  /** @type {Set<string>} direct devDependency names across every importer (v9) */
  const devImporterNames = new Set();

  let inImporters = false;
  let importerDepType = null; // 'prod' | 'dev' | null

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const key = trimmed.endsWith(":") ? unquote(trimmed.slice(0, -1)) : null;

    if (indent === 0) {
      importerDepType = null;
      inImporters = key === "importers";
    } else if (!inImporters || key === null) {
      continue;
    } else if (indent === 2) {
      importerDepType = null;
    } else if (indent === 4) {
      if (key === "dependencies" || key === "optionalDependencies") importerDepType = "prod";
      else if (key === "devDependencies") importerDepType = "dev";
      else importerDepType = null;
    } else if (indent === 6 && importerDepType) {
      (importerDepType === "prod" ? prodImporterNames : devImporterNames).add(key);
    }
  }
  for (const { name, dev } of next.flatMap(nextDirectDependencies)) {
    (dev ? devImporterNames : prodImporterNames).add(name);
  }

  // v9 dev-only set: names that appear in devDependencies of at least one
  // importer AND never appear in dependencies/optionalDependencies of any
  // importer. Matches the cross-workspace semantics: a package that ships
  // prod from any workspace must not be excluded.
  const devOnly = new Set();
  for (const name of devImporterNames) {
    if (!prodImporterNames.has(name)) devOnly.add(name);
  }

  const results = [];
  const seen = new Set();
  const packages = [...readYamlPackages(yaml, majorVersion), ...readNextPackages(next)];
  // Several entries can describe one version with different peers. It is only a
  // development package when all of them are.
  const shipped = new Set(packages.filter((p) => !p.dev).map((p) => `${p.name}@${p.version}`));
  for (const entry of packages) {
    const id = `${entry.name}@${entry.version}`;
    // Packages with a reason are reported by parsePnpmDangerousDeps instead.
    // The same version can come from two places, of which only one is public.
    const source = `${id} ${entry.resolved}`;
    if (entry.reason || seen.has(source)) continue;
    seen.add(source);
    const isDev = majorVersion >= 9 || next.length ? devOnly.has(entry.name) : !shipped.has(id);
    if (!includeTests && isDev) continue;
    results.push({ name: entry.name, version: entry.version, resolved: entry.resolved });
  }
  return results;
}

/**
 * Returns the question to ask before packages are looked up. pnpm leaves out where a
 * package comes from when it can work out the address from .npmrc, so a private package
 * then looks like a public one.
 * @param {string}  content              - raw pnpm-lock.yaml file content
 * @param {boolean} [includeTests=false] - when true, dev packages are looked up too
 * @returns {string|null} null when the source of every package is known
 */
function getPnpmWarning(content, includeTests = false) {
  return parsePnpmLock(content, includeTests).some((pkg) => !pkg.resolved)
    ? "pnpm-lock.yaml usually does not say which registry a package comes from. If this project uses a private registry, depsview cannot tell its packages apart from public ones and will look them up on the public npm registry. This can reveal internal package names to npm. If the project only uses public packages, you can safely continue."
    : null;
}

/**
 * Extracts non-registry package entries from pnpm-lock.yaml for the
 * "non-standard sources" panel. Walks the packages: section and emits one row
 * per entry whose `resolution:` block carries an explicit `type:` field
 * (directory, git, binary, custom:*) or that comes from a named registry. Entries with the implicit
 * TarballResolution shape (no `type:`) are excluded — tarball URLs pointing
 * to non-registry hosts are already handled by the partitionNpmPackages
 * "private registry" pathway and should not be double-reported here.
 *
 * Throws for a damaged version 13 file, like parsePnpmLock.
 *
 * @param {string} content - raw pnpm-lock.yaml file content
 * @returns {Array<{ name: string, spec: string, reason: string }>}
 */
function parsePnpmDangerousDeps(content) {
  const { yaml, next } = splitPnpmLock(content);
  const packages = [
    ...readYamlPackages(yaml, getPnpmMajorVersion(yaml)),
    ...readNextPackages(next),
  ].filter((pkg) => pkg.reason);
  const unique = new Map(packages.map((pkg) => [`${pkg.name}|${pkg.version}`, pkg]));
  return [...unique.values()].map(({ name, version, reason }) => ({ name, spec: version, reason }));
}

export {
  getPnpmNote,
  getPnpmWarning,
  parsePnpmLock,
  parsePnpmDangerousDeps,
  getPnpmMajorVersion,
  parsePackageKey,
  indexOfDepPathSuffix,
  stripPnpmSuffix,
  extractResolutionType,
};
