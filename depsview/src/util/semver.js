/**
 * SemVer 2.0 versions, as npm and Cargo use them. Browser-safe — no Node.js imports.
 */

/**
 * Parses a semver version string into a comparable struct.
 * Handles an optional leading "v", pre-release identifiers, and build metadata.
 * @param {string} v
 * @returns {{ major: number, minor: number, patch: number, pre: Array<number|string>|null }}
 */
export function parseSemver(v) {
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
export function compareSemver(a, b) {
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
export function isPreRelease(v) {
  return parseSemver(v).pre !== null;
}
