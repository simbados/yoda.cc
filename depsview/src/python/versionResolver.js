/**
 * PEP 440 version resolution for Python packages.
 * Parses version strings into comparable structs and evaluates version specifiers.
 */

/**
 * Parses a PEP 440 version string into a structured object suitable for comparison.
 * Handles epoch, release segments, pre-release (a/b/rc), post-release, and dev releases.
 * @param {string} vStr - raw version string, e.g. "1.2.3", "2.0a1", "1.0.post1", "1.0.dev0"
 * @returns {{ epoch: number, release: number[], pre: [number,number]|null, post: number|null, dev: number|null }}
 */
function parseVersion(vStr) {
  let v = String(vStr).toLowerCase().trim().replace(/^v/, "");
  v = v.split("+")[0]; // strip local version identifier

  let epoch = 0;
  const epochMatch = v.match(/^(\d+)!/);
  if (epochMatch) {
    epoch = parseInt(epochMatch[1], 10);
    v = v.slice(epochMatch[0].length);
  }

  let dev = null;
  const devMatch = v.match(/[._-]?dev(\d*)$/);
  if (devMatch) {
    dev = parseInt(devMatch[1] || "0", 10);
    v = v.slice(0, v.length - devMatch[0].length);
  }

  let post = null;
  const postMatch = v.match(/[._-]?post\.?(\d+)$/i) || v.match(/-(\d+)$/);
  if (postMatch) {
    post = parseInt(postMatch[1], 10);
    v = v.slice(0, v.length - postMatch[0].length);
  }

  let pre = null;
  const preMatch = v.match(/[._-]?(alpha|a|beta|b|c|rc|preview|pre)\.?(\d*)$/i);
  if (preMatch) {
    const kind = preMatch[1].toLowerCase();
    const num = parseInt(preMatch[2] || "0", 10);
    // a/alpha=0, b/beta=1, c/rc/preview=2
    const typeNum = kind === "a" || kind === "alpha" ? 0 : kind === "b" || kind === "beta" ? 1 : 2;
    pre = [typeNum, num];
    v = v.slice(0, v.length - preMatch[0].length);
  }

  const release = v
    .split(".")
    .map((p) => parseInt(p, 10) || 0)
    .filter((_, i) => i < 10);
  if (release.length === 0) release.push(0);

  return { epoch, release, pre, post, dev };
}

/**
 * Compares two parsed version objects following PEP 440 ordering rules.
 * Pre-releases sort below their release; dev releases sort below pre-releases.
 * @param {ReturnType<parseVersion>} a
 * @param {ReturnType<parseVersion>} b
 * @returns {number} negative if a < b, 0 if equal, positive if a > b
 */
function compareVersions(a, b) {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;

  const maxLen = Math.max(a.release.length, b.release.length);
  for (let i = 0; i < maxLen; i++) {
    const av = a.release[i] ?? 0;
    const bv = b.release[i] ?? 0;
    if (av !== bv) return av - bv;
  }

  // pre-release is less than a release: 1.0a1 < 1.0
  // a development version of the release itself comes before all of them: 1.0.dev1 < 1.0a1
  const isEarliest = (v) => v.pre === null && v.post === null && v.dev !== null;
  if (isEarliest(a) !== isEarliest(b)) return isEarliest(a) ? -1 : 1;
  const aHasPre = a.pre !== null;
  const bHasPre = b.pre !== null;
  if (aHasPre !== bHasPre) return aHasPre ? -1 : 1;
  if (aHasPre && bHasPre) {
    if (a.pre[0] !== b.pre[0]) return a.pre[0] - b.pre[0];
    if (a.pre[1] !== b.pre[1]) return a.pre[1] - b.pre[1];
  }

  // post release is greater: 1.0.post1 > 1.0
  const aPost = a.post ?? -1;
  const bPost = b.post ?? -1;
  if (aPost !== bPost) return aPost - bPost;

  // dev release is less: 1.0.dev0 < 1.0
  // null (no dev) → treat as Infinity so it sorts above dev releases
  const aDev = a.dev ?? Infinity;
  const bDev = b.dev ?? Infinity;
  if (aDev !== bDev) return aDev === Infinity ? 1 : bDev === Infinity ? -1 : aDev - bDev;

  return 0;
}

/**
 * Returns true if a parsed version is a pre-release or dev release.
 * @param {ReturnType<parseVersion>} parsed
 * @returns {boolean}
 */
function isParsedPreRelease(parsed) {
  return parsed.pre !== null || parsed.dev !== null;
}

/**
 * Returns true if a raw version string represents a pre-release or dev release.
 * @param {string} vStr
 * @returns {boolean}
 */
function isPreRelease(vStr) {
  try {
    return isParsedPreRelease(parseVersion(vStr));
  } catch {
    return false;
  }
}

/** Text that starts like a version number, e.g. "1.2", "v1.0" or "1!2.0". */
const VERSION_START = /^v?\d/i;

/**
 * Tells whether two versions share all release numbers, e.g. 1.2 and 1.2.0rc1.
 * @param {ReturnType<parseVersion>} a
 * @param {ReturnType<parseVersion>} b
 * @returns {boolean}
 */
function sameRelease(a, b) {
  const length = Math.max(a.release.length, b.release.length);
  return (
    a.epoch === b.epoch &&
    Array.from({ length }, (_, i) => (a.release[i] ?? 0) === (b.release[i] ?? 0)).every(Boolean)
  );
}

/**
 * Tests whether a version satisfies one operator + constraint pair.
 * Handles PEP 440 operators including wildcard `==X.Y.*` and compatible release `~=X.Y`.
 * @param {string} versionStr - candidate version, e.g. "2.31.0"
 * @param {ReturnType<parseVersion>} v - the same version, parsed
 * @param {string|null} operator - one of ===, ==, !=, >=, <=, >, <, ~=; null matches nothing
 * @param {string} constraintStr - constraint version, e.g. "2.0" or "1.4.*"
 * @returns {boolean}
 */
function satisfiesConstraint(versionStr, v, operator, constraintStr) {
  return createTest(operator, constraintStr)(versionStr, v);
}

/**
 * Prepares the test for one operator + constraint pair, so that it can run on many versions.
 * @param {string|null} operator
 * @param {string} constraintStr
 * @returns {(versionStr: string, v: ReturnType<parseVersion>) => boolean}
 */
function createTest(operator, constraintStr) {
  if (operator === "===") {
    const wanted = constraintStr.toLowerCase();
    return (versionStr) => versionStr.toLowerCase() === wanted;
  }
  if (!operator || !VERSION_START.test(constraintStr)) return () => false;

  const isWildcard = constraintStr.endsWith(".*");
  const c = parseVersion(isWildcard ? constraintStr.slice(0, -2) : constraintStr);
  if (isWildcard && (operator === "==" || operator === "!=")) {
    // Missing numbers count as 0, so "==1.0.*" matches the version "1".
    return (_, v) =>
      (v.epoch === c.epoch && c.release.every((n, i) => (v.release[i] ?? 0) === n)) ===
      (operator === "==");
  }
  return (_, v) => compareWith(operator, v, c);
}

/**
 * Applies an operator to two parsed versions.
 * @param {string} operator
 * @param {ReturnType<parseVersion>} v
 * @param {ReturnType<parseVersion>} c - the constraint
 * @returns {boolean}
 */
function compareWith(operator, v, c) {
  const cmp = compareVersions(v, c);

  switch (operator) {
    case "==":
      return cmp === 0;
    case "!=":
      return cmp !== 0;
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      // ">1.7" does not mean 1.7.post1.
      return cmp > 0 && !(v.post !== null && c.post === null && sameRelease(v, c));
    case "<":
      // "<2.0" does not mean 2.0rc1.
      return cmp < 0 && !(isParsedPreRelease(v) && !isParsedPreRelease(c) && sameRelease(v, c));
    default: {
      // "~=": at least the constraint, and the same release without its last number.
      const upper = c.release.slice(0, -1);
      if (cmp < 0) return false;
      return v.epoch === c.epoch && upper.every((n, i) => (v.release[i] ?? 0) === n);
    }
  }
}

/**
 * Parses a PEP 440 version specifier string into an array of [operator, constraintStr] pairs.
 * Handles comma-separated multiple constraints, e.g. ">=2.0,<3.0,!=2.5". A part that cannot
 * be read gets the operator null and matches no version, so mistakes are not hidden.
 * @param {string|null} spec - version specifier string, or null/empty for "any version"
 * @returns {Array<[string|null, string]>} list of [operator, constraintVersion] tuples
 */
function parseVersionSpec(spec) {
  if (!spec || spec.trim() === "" || spec.trim() === "*") return [];
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "*")
    .map((s) => {
      const m = s.match(/^(===|==|!=|>=|<=|~=|>|<)\s*(\S+)$/);
      return m ? [m[1], m[2]] : [null, s];
    });
}

/**
 * Splits a specifier into its alternatives. Python itself has no "or" for versions, but
 * Poetry writes it as "||", e.g. ">=1,<2 || >=3".
 * @param {string|null} spec
 * @returns {string[]}
 */
function alternativesOf(spec) {
  return (spec ?? "").split("||");
}

/** More alternatives than this are not combined, so that crafted files stay harmless. */
const MAX_ALTERNATIVES = 200;

/**
 * Joins version specifiers that must all hold.
 *
 * Examples:
 *   [">=2", null, "<3"]     → ">=2,<3"
 *   ["<1 || >2", "!=3"]     → "<1,!=3||>2,!=3"
 *   [null]                  → null
 *
 * @param {Array<string|null>} specs
 * @returns {string|null} null when every version is fine
 */
function combineSpecs(specs) {
  const wanted = specs.filter((spec) => spec && spec.trim() && spec.trim() !== "*");
  if (wanted.length === 0) return null;
  // Repeated rules and alternatives say nothing new, and would multiply below.
  return [...new Set(wanted)]
    .map((spec) => [...new Set(alternativesOf(spec).map((part) => part.trim()))])
    .map((parts) => parts.slice(0, MAX_ALTERNATIVES))
    .reduce((all, next) =>
      [...new Set(all.flatMap((a) => next.map((b) => (a === b ? a : `${a},${b}`))))].slice(
        0,
        MAX_ALTERNATIVES,
      ),
    )
    .join("||");
}

/**
 * Tells whether one version satisfies a specifier.
 * @param {string} version
 * @param {string|null} spec
 * @returns {boolean}
 */
function matchesSpec(version, spec) {
  const parsed = parseVersion(version);
  return alternativesOf(spec).some((part) =>
    parseVersionSpec(part).every(([op, c]) => satisfiesConstraint(version, parsed, op, c)),
  );
}

/** Version list → the same versions parsed and sorted, newest first. */
const sortedLists = new WeakMap();

/**
 * Sorts a version list, newest first. The result is remembered per list, because the
 * resolver asks for the same lists many times.
 * @param {string[]} versions
 * @returns {Array<{ version: string, parsed: ReturnType<parseVersion>, isPre: boolean }>}
 */
function sortVersions(versions) {
  if (!sortedLists.has(versions)) {
    const entries = versions.map((version) => {
      const parsed = parseVersion(version);
      return { version, parsed, isPre: isParsedPreRelease(parsed) };
    });
    sortedLists.set(
      versions,
      entries.sort((a, b) => compareVersions(b.parsed, a.parsed)),
    );
  }
  return sortedLists.get(versions);
}

/**
 * Resolves the best matching version from a list of all available versions given a version spec.
 * Prefers stable (non-pre-release) versions unless the spec explicitly requires a pre-release.
 * Withdrawn ("yanked") versions are only used when the spec names them exactly (PEP 592).
 * Returns `{ version: null }` when no version satisfies the constraints — callers must treat
 * this as an error rather than silently substituting the latest.
 * @param {string|null} versionSpec - PEP 440 version specifier string, e.g. ">=2.0,<3.0"
 * @param {string[]} allVersions - all published versions from PyPI (unsorted)
 * @param {{ yanked?: Set<string>, excluded?: Set<string>, allowPre?: boolean }} [opts] - `excluded`
 *   versions are never used; `allowPre` treats pre-releases like all other versions
 * @returns {{ version: string|null, isLatest: boolean }}
 */
function resolveVersion(versionSpec, allVersions, opts = {}) {
  const { yanked = new Set(), excluded = new Set(), allowPre = false } = opts;
  if (!allVersions || allVersions.length === 0) {
    return { version: "unknown", isLatest: true };
  }

  const alternatives = alternativesOf(versionSpec).map((part) =>
    parseVersionSpec(part).map(([op, c]) => ({
      test: createTest(op, c),
      isPin: (op === "==" || op === "===") && !c.endsWith(".*"),
    })),
  );
  const sorted = sortVersions(allVersions);
  const usable = sorted.filter(({ version }) => !yanked.has(version));
  const latest = (usable.find((v) => !v.isPre) ?? usable[0] ?? sorted[0]).version;

  /** Tells whether an alternative names exactly this version. */
  const pins = (constraints, { version, parsed }) =>
    constraints.some(({ test, isPin }) => isPin && test(version, parsed));
  const fits = (entry) =>
    alternatives.some(
      (constraints) =>
        (!yanked.has(entry.version) || pins(constraints, entry)) &&
        constraints.every(({ test }) => test(entry.version, entry.parsed)),
    );

  // Without a wish for pre-releases they are only used when there is no stable version,
  // not when the stable ones led to contradictions.
  const fitting = sorted.filter(fits);
  const stable = fitting.filter((v) => !v.isPre);
  const candidates = allowPre || stable.length === 0 ? fitting : stable;
  const match = candidates.find((v) => !excluded.has(v.version));
  return match
    ? { version: match.version, isLatest: match.version === latest }
    : { version: null, isLatest: false };
}

/**
 * Tells whether a specifier asks for pre-releases by naming one, e.g. ">=2.0b1".
 * @param {string|null} spec
 * @returns {boolean}
 */
function namesPreRelease(spec) {
  return alternativesOf(spec)
    .flatMap(parseVersionSpec)
    .some(([op, c]) => /^(?:===?|[<>~]=)$/.test(op ?? "") && VERSION_START.test(c) && isPreRelease(c));
}

export {
  namesPreRelease,
  parseVersion,
  compareVersions,
  resolveVersion,
  parseVersionSpec,
  isPreRelease,
  combineSpecs,
  matchesSpec,
};
