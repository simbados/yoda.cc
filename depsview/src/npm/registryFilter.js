/**
 * Separates packages of the public npm registry from all others, which are never looked up.
 */

const PUBLIC_NPM_REGISTRY = "https://registry.npmjs.org/";

/**
 * Returns true when a package's resolved URL points to the public npm registry,
 * or when no resolved URL is recorded (treated as public).
 * @param {string|null|undefined} resolved - the resolved URL from the lock file
 * @returns {boolean}
 */
export function isPublicNpmResolved(resolved) {
  if (!resolved) return true;
  return resolved.startsWith(PUBLIC_NPM_REGISTRY);
}

/**
 * Splits the packages of a lock file into public and private ones. Packages without a
 * `resolved` URL count as public.
 * @param {Array<{ name: string, version: string, resolved: string|null }>} packages
 * @returns {{
 *   publicPkgs:   Array<{ name: string, version: string }>,
 *   privateCount: number,
 *   privatePkgs:  Array<{ name: string, url: string }>
 * }}
 */
export function partitionNpmPackages(packages) {
  const publicPkgs = [];
  const privatePkgs = [];

  for (const pkg of packages) {
    if (isPublicNpmResolved(pkg.resolved)) {
      publicPkgs.push({ name: pkg.name, version: pkg.version });
    } else {
      privatePkgs.push({ name: pkg.name, url: pkg.resolved });
    }
  }

  return { publicPkgs, privateCount: privatePkgs.length, privatePkgs };
}
