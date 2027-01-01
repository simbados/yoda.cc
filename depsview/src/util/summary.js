/**
 * Numbers and sentences that describe a result list. Browser-safe — no Node.js imports.
 */

/**
 * Writes a package name in the form in which names are compared.
 * @param {string} name - e.g. "Foo_Bar"
 * @returns {string} e.g. "foo-bar"
 */
export function comparableName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/**
 * Counts the results that are direct dependencies.
 *
 * Resolvers that can list several versions of one package mark each result with
 * `direct`. For all others the package name decides.
 *
 * @param {Iterable<{ name: string, direct?: boolean }>} results
 * @param {Set<string>} directNames - names as returned by comparableName
 * @returns {number}
 */
export function countDirect(results, directNames) {
  return [...results].filter((r) => r.direct ?? directNames.has(comparableName(r.name))).length;
}

/**
 * Example: summaryText(12, 3) → "12 packages total (3 direct, 9 transitive)"
 * @param {number} total
 * @param {number|null} direct - null when unknown
 * @returns {string}
 */
export function summaryText(total, direct) {
  const counts = direct === null ? "" : ` (${direct} direct, ${total - direct} transitive)`;
  return `${total} package${total === 1 ? "" : "s"} total${counts}`;
}

/**
 * Says how many packages were not looked up, because their names may be private.
 * @param {number} count
 * @returns {string|null} null when there are none
 */
export function skippedNote(count) {
  if (!count) return null;
  return `${count} package${count === 1 ? "" : "s"} not checked (source is not the public registry, or not known).`;
}
