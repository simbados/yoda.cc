/**
 * Semver version resolution for npm packages.
 * Implements the semver 2.0 specification and the npm range syntax
 * (^, ~, x-ranges, comparator sets, || unions).
 */

/**
 * Parses a semver version string into a comparable struct.
 * Handles an optional leading "v", pre-release identifiers, and build metadata.
 * @param {string} v
 * @returns {{ major: number, minor: number, patch: number, pre: Array<number|string>|null }}
 */
function parseSemver(v) {
  const s = String(v).trim().replace(/^v/, "").split("+")[0];
  const dashIdx = s.indexOf("-");
  const core = dashIdx === -1 ? s : s.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? null : s.slice(dashIdx + 1);

  const parts = core.split(".");
  const major = parseInt(parts[0], 10) || 0;
  const minor = parseInt(parts[1], 10) || 0;
  const patch = parseInt(parts[2], 10) || 0;

  const pre = preStr ? preStr.split(".").map((p) => (/^\d+$/.test(p) ? parseInt(p, 10) : p)) : null;

  return { major, minor, patch, pre };
}

/**
 * Compares two parsed semver objects.
 * Returns negative when a < b, 0 when equal, positive when a > b.
 * Pre-release versions sort below the corresponding release (1.0.0-alpha < 1.0.0).
 * Among pre-release identifiers, numeric parts compare numerically and string
 * parts compare lexically; numeric < string per semver spec.
 * @param {ReturnType<parseSemver>} a
 * @param {ReturnType<parseSemver>} b
 * @returns {number}
 */
function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  // null pre (release) > non-null pre (pre-release)
  if (a.pre === null && b.pre !== null) return 1;
  if (a.pre !== null && b.pre === null) return -1;
  if (a.pre !== null && b.pre !== null) {
    const len = Math.max(a.pre.length, b.pre.length);
    for (let i = 0; i < len; i++) {
      if (i >= a.pre.length) return -1;
      if (i >= b.pre.length) return 1;
      const ai = a.pre[i],
        bi = b.pre[i];
      const aNum = typeof ai === "number",
        bNum = typeof bi === "number";
      if (aNum && bNum) {
        if (ai !== bi) return ai - bi;
        continue;
      }
      if (aNum) return -1; // numeric < string in semver pre-release ordering
      if (bNum) return 1;
      const cmp = String(ai).localeCompare(String(bi));
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

/**
 * Returns true when a version string has a pre-release identifier.
 * @param {string} v
 * @returns {boolean}
 */
function isPreRelease(v) {
  try {
    return parseSemver(v).pre !== null;
  } catch {
    return false;
  }
}

// ── Range expansion ───────────────────────────────────────────────────────────

/**
 * Splits a version into its core and its pre-release suffix, so that dots inside
 * the suffix are not mistaken for version parts.
 *
 * Example: splitPreRelease("1.0.0-beta.2") → ["1.0.0", "-beta.2"]
 *
 * @param {string} s
 * @returns {[string, string]} suffix is "" for a release version
 */
function splitPreRelease(s) {
  const version = s.replace(/^[v=]+/, "").split("+")[0];
  const dash = version.indexOf("-");
  return dash === -1 ? [version, ""] : [version.slice(0, dash), version.slice(dash)];
}

/**
 * Rewrites hyphen ranges as comparators. A partial upper bound includes all of its
 * versions.
 *
 * Examples:
 *   expandHyphenRange("1.2.3 - 2.3.4") → ">=1.2.3 <=2.3.4"
 *   expandHyphenRange("1.2.3 - 2")     → ">=1.2.3 <3.0.0-0"
 *
 * @param {string} range
 * @returns {string} the range unchanged when it is not a hyphen range
 */
function expandHyphenRange(range) {
  const match = /^(\S+)\s+-\s+(\S+)$/.exec(range);
  if (!match) return range;
  const upper = match[2].split(".").filter((part) => !/^[xX*]$/.test(part));
  if (upper.length >= 3) return `>=${match[1]} <=${match[2]}`;
  if (upper.length === 0) return `>=${match[1]}`;
  const next = [...upper.slice(0, -1), Number(upper.at(-1)) + 1, 0, 0].slice(0, 3);
  return `>=${match[1]} <${next.join(".")}-0`;
}

/**
 * Expands a tilde range (~X.Y.Z) into [>= lower, < upper] comparators.
 * ~1.2.3 → >=1.2.3 <1.3.0
 * ~1.2   → >=1.2.0 <1.3.0
 * ~1     → >=1.0.0 <2.0.0
 * @param {string} s - version string after the ~
 * @returns {Array<{ op: string, ver: ReturnType<parseSemver> }>}
 */
function expandTilde(s) {
  const [core, pre] = splitPreRelease(s);
  const parts = core.split(".");
  const major = parseInt(parts[0], 10) || 0;
  const hasMinor = parts.length >= 2 && !/^[xX*]$/.test(parts[1]);
  const minor = hasMinor ? parseInt(parts[1], 10) || 0 : 0;
  const patch = parts.length >= 3 && !/^[xX*]$/.test(parts[2]) ? parseInt(parts[2], 10) || 0 : 0;

  const lower = parseSemver(`${major}.${minor}.${patch}${pre}`);
  const upper = parseSemver(hasMinor ? `${major}.${minor + 1}.0-0` : `${major + 1}.0.0-0`);

  return [
    { op: ">=", ver: lower },
    { op: "<", ver: upper },
  ];
}

/**
 * Expands a caret range (^X.Y.Z) into [>= lower, < upper] comparators.
 * The upper bound is set by incrementing the leftmost non-zero component.
 * ^1.2.3 → >=1.2.3 <2.0.0
 * ^0.2.3 → >=0.2.3 <0.3.0
 * ^0.0.3 → >=0.0.3 <0.0.4
 * ^1.2   → >=1.2.0 <2.0.0
 * ^0.0   → >=0.0.0 <0.1.0
 * ^0     → >=0.0.0 <1.0.0
 * @param {string} s - version string after the ^
 * @returns {Array<{ op: string, ver: ReturnType<parseSemver> }>}
 */
function expandCaret(s) {
  const [core, pre] = splitPreRelease(s);
  const parts = core.split(".");
  const isWild = (p) => !p || /^[xX*]$/.test(p);

  const major = parseInt(parts[0], 10) || 0;
  const minor = parts.length >= 2 && !isWild(parts[1]) ? parseInt(parts[1], 10) || 0 : null;
  const patch = parts.length >= 3 && !isWild(parts[2]) ? parseInt(parts[2], 10) || 0 : null;

  const lower = parseSemver(`${major}.${minor ?? 0}.${patch ?? 0}${pre}`);

  let upper;
  if (major > 0) {
    upper = parseSemver(`${major + 1}.0.0-0`);
  } else if (minor === null) {
    upper = parseSemver("1.0.0-0");
  } else if (minor > 0) {
    upper = parseSemver(`0.${minor + 1}.0-0`);
  } else if (patch === null) {
    upper = parseSemver("0.1.0-0");
  } else if (patch > 0) {
    upper = parseSemver(`0.0.${patch + 1}-0`);
  } else {
    upper = parseSemver("0.0.1-0");
  }

  return [
    { op: ">=", ver: lower },
    { op: "<", ver: upper },
  ];
}

/**
 * Expands an X-range (1.x, 1.2.*, *) into comparator objects.
 * 1.x   → >=1.0.0 <2.0.0
 * 1.2.x → >=1.2.0 <1.3.0
 * *     → [] (any version — no constraints)
 * @param {string} s
 * @returns {Array<{ op: string, ver: ReturnType<parseSemver> }>}
 */
function expandXRange(s) {
  const parts = s.split(".");
  const isWild = (p) => !p || /^[xX*]$/.test(p);

  if (isWild(parts[0])) return [];

  const major = parseInt(parts[0], 10);

  if (parts.length < 2 || isWild(parts[1])) {
    return [
      { op: ">=", ver: parseSemver(`${major}.0.0`) },
      { op: "<", ver: parseSemver(`${major + 1}.0.0`) },
    ];
  }

  const minor = parseInt(parts[1], 10);

  if (parts.length < 3 || isWild(parts[2])) {
    return [
      { op: ">=", ver: parseSemver(`${major}.${minor}.0`) },
      { op: "<", ver: parseSemver(`${major}.${minor + 1}.0`) },
    ];
  }

  return [{ op: "=", ver: parseSemver(s) }];
}

/**
 * Tests whether a parsed version satisfies one comparator.
 * @param {ReturnType<parseSemver>} v
 * @param {{ op: string, ver: ReturnType<parseSemver> }} comparator
 * @returns {boolean}
 */
function satisfiesComparator(v, { op, ver }) {
  const cmp = compareSemver(v, ver);
  switch (op) {
    case "=":
    case "==":
      return cmp === 0;
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    default:
      return true;
  }
}

/**
 * Parses a single whitespace-free token (no || or spaces) into comparator objects.
 * Handles ~, ^, X-ranges, explicit operator comparators, and bare exact versions.
 * @param {string} token
 * @returns {Array<{ op: string, ver: ReturnType<parseSemver> }>}
 */
function parseComparatorToken(token) {
  const s = token.trim();
  if (!s || s === "*") return [];
  if (s.startsWith("~")) return expandTilde(s.slice(1).trim());
  if (s.startsWith("^")) return expandCaret(s.slice(1).trim());

  const opMatch = s.match(/^(>=|<=|>|<|={1,2})\s*(.+)$/);
  if (opMatch) {
    try {
      return [{ op: opMatch[1].replace("==", "="), ver: parseSemver(opMatch[2]) }];
    } catch {
      return [];
    }
  }

  // X-range or bare version
  if (/[xX*]/.test(s) || /^\d+(\.\d+)?$/.test(s)) return expandXRange(s);

  try {
    return [{ op: "=", ver: parseSemver(s) }];
  } catch {
    return [];
  }
}

/**
 * Tests whether a version string satisfies an npm range string.
 * The range may contain || (OR) and space-separated AND comparators.
 * An empty range or "*" matches every version.
 * @param {string} versionStr
 * @param {string} rangeStr
 * @returns {boolean}
 */
function satisfiesRange(versionStr, rangeStr) {
  let v;
  try {
    v = parseSemver(versionStr);
  } catch {
    return false;
  }

  const orParts = rangeStr.split("||").map((s) => s.trim());

  return orParts.some((andPart) => {
    if (!andPart || andPart === "*") return true;
    // npm permits whitespace between a comparator operator and its version
    // (e.g. ">= 3.1.0 < 4"). Glue each operator to the version that follows it
    // before splitting on whitespace, otherwise a bare ">=" token is mis-parsed
    // as its own comparator and the range never matches. ">=" / "<=" are listed
    // first so they are glued as units rather than as ">" + "=".
    const comparators = expandHyphenRange(andPart)
      .replace(/(>=|<=|>|<|=)\s+/g, "$1")
      .split(/\s+/)
      .filter(Boolean)
      .flatMap(parseComparatorToken);
    return comparators.every((c) => satisfiesComparator(v, c));
  });
}

/**
 * Returns whether a spec is a dist-tag such as "next" rather than a version range.
 * @param {string} spec
 * @returns {boolean}
 */
function isDistTag(spec) {
  return !/^(?:[\d^~<>=*|\s]|v\d|[xX](?:\.|$))/.test(spec);
}

/**
 * Tells whether an already chosen version can be reused for another range. As in npm,
 * a pre-release fits only a range that names a pre-release of the same version, and a
 * dist-tag accepts any chosen version.
 *
 * Examples:
 *   canReuseVersion("2.0.0-rc.1", ">=1.0.0")     → false
 *   canReuseVersion("2.0.0-rc.1", "^2.0.0-rc.0") → true
 *
 * @param {string} version
 * @param {string|null} versionSpec
 * @returns {boolean}
 */
function canReuseVersion(version, versionSpec) {
  const spec = (versionSpec ?? "").trim() || "*";
  if (isDistTag(spec)) return true;
  if (!satisfiesRange(version, spec)) return false;
  if (!isPreRelease(version)) return true;
  const [core] = splitPreRelease(version);
  return spec.split(/[\s|]+/).some((part) => {
    const [partCore, pre] = splitPreRelease(part.replace(/^[\^~<>=]+/, ""));
    return pre !== "" && partCore === core;
  });
}

/**
 * Returns the highest version of a list, or null when the list is empty.
 * @param {string[]} versions
 * @returns {string|null}
 */
function highestVersion(versions) {
  let best = null;
  let bestParsed = null;
  for (const version of versions) {
    const parsed = parseSemver(version);
    if (best === null || compareSemver(parsed, bestParsed) > 0) {
      best = version;
      bestParsed = parsed;
    }
  }
  return best;
}

/**
 * Picks the version npm would install for a range or dist-tag:
 *   1. A dist-tag such as "next" selects the version it points to. No spec means any version.
 *   2. For a range, the version tagged "latest" wins when it fits and is not deprecated.
 *   3. Otherwise the highest fitting version, avoiding deprecated ones where possible.
 * Pre-releases are used only when no stable version fits.
 *
 * Returns `{ version: null }` when no version satisfies the constraints — callers
 * must treat this as an error rather than silently substituting the latest.
 *
 * Example: "^1.2.5" with latest = 1.3.0 and versions 1.2.5, 1.3.0, 1.3.1 → 1.3.0
 *
 * @param {string|null} versionSpec - npm range or dist-tag, e.g. "^1.2.3", ">=1.0.0 <2.0.0", "next"
 * @param {string[]} allVersions - all published versions (unsorted)
 * @param {{ distTags?: Record<string, string>, isDeprecated?: (version: string) => boolean }} [opts]
 * @returns {{ version: string|null, isLatest: boolean }}
 */
function resolveVersion(versionSpec, allVersions, opts = {}) {
  if (!allVersions || allVersions.length === 0) return { version: "unknown", isLatest: true };
  const { distTags = {}, isDeprecated = () => false } = opts;

  const spec = (versionSpec ?? "").trim() || "*";
  const latest = allVersions.includes(distTags.latest) ? distTags.latest : null;

  if (Object.hasOwn(distTags, spec) && allVersions.includes(distTags[spec])) {
    return { version: distTags[spec], isLatest: distTags[spec] === latest };
  }

  const range = spec === "latest" ? "*" : spec;
  if (isDistTag(range)) return { version: null, isLatest: false };

  if (
    latest &&
    !isDeprecated(latest) &&
    (range === "*" || !isPreRelease(latest)) &&
    satisfiesRange(latest, range)
  ) {
    return { version: latest, isLatest: true };
  }

  const fitting = allVersions.filter((v) => satisfiesRange(v, range));
  const stable = fitting.filter((v) => !isPreRelease(v));
  const pool = stable.length > 0 ? stable : fitting;
  const version = highestVersion(pool.filter((v) => !isDeprecated(v))) ?? highestVersion(pool);
  const newest = latest ?? highestVersion(allVersions.filter((v) => !isPreRelease(v)));
  return { version, isLatest: version !== null && version === newest };
}

export { parseSemver, compareSemver, isPreRelease, satisfiesRange, canReuseVersion, resolveVersion };
