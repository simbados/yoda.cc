/**
 * Counts the results that are direct dependencies.
 *
 * Resolvers that can list several versions of one package mark each result with
 * `direct`. For all others the package name decides.
 *
 * @param {Iterable<{ name: string, direct?: boolean }>} results
 * @param {Set<string>} directNames - lower-case names with runs of `-`, `_` and `.` written as `-`
 * @returns {number}
 */
export function countDirect(results, directNames) {
  return [...results].filter(
    (r) => r.direct ?? directNames.has(r.name.toLowerCase().replace(/[-_.]+/g, "-")),
  ).length;
}
