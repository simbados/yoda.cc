/**
 * Pure data utilities for non-standard package source detection.
 * No HTML building here — rendering lives in the consumer (reportGenerator.js
 * for HTML reports, web/app.js for the browser UI).
 */

/**
 * Extracts the hostname from a URL string, falling back to the first path
 * segment for non-URL values (e.g. Go module paths like "corp.internal/pkg").
 * @param {string} str
 * @returns {string}
 */
export function domainOf(str) {
  try {
    return new URL(str).hostname;
  } catch {
    const first = str.split("/")[0];
    // Reject bare relative-path segments (., ..) that are not valid domain labels.
    return /^\.\.?$/.test(first) ? str : first;
  }
}

/** Headings of the lists. Swapped packages have `isSwapped` set. */
export const SWAPPED_HEADING = "SWAPPED PACKAGES: the lock file installs another package than the name says. Check this before you install:";
export const ELSEWHERE_HEADING = "Not checked, because they do not clearly come from a registry:";
export const PRIVATE_HEADING = "Not checked, because the source is not the public registry or not known:";

/**
 * Groups packages that were not looked up by the reason or, for web addresses, by host.
 * @param {Array<{ name: string, url: string, reason?: string }>} privatePkgs
 * @returns {Map<string, string[]>} host or reason → package names
 */
export function groupByDomain(privatePkgs) {
  const map = new Map();
  for (const pkg of privatePkgs) {
    const domain = pkg.reason ?? domainOf(pkg.url);
    if (!map.has(domain)) map.set(domain, []);
    map.get(domain).push(pkg.name);
  }
  return map;
}
