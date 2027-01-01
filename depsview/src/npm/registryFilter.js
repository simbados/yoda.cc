/**
 * Separates packages of the public npm registry from all others. Names of the others can be
 * private, so they are never looked up.
 */

/** Hosts of the public npm registry. Yarn uses its own name for the same registry. */
const PUBLIC_NPM_HOSTS = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);

/** An exact version, as opposed to an address or a path in its place. */
const EXACT_VERSION = /^v?\d+\.\d+\.\d+/;

/**
 * Tells whether an address points to the public npm registry. Old lock files use "http:".
 * @param {string|null|undefined} address - e.g. "https://registry.npmjs.org/a/-/a-1.0.0.tgz"
 * @returns {boolean}
 */
export function isPublicNpmAddress(address) {
  if (!/^https?:\/\//.test(address ?? "")) return false;
  try {
    const { hostname, port } = new URL(address);
    return PUBLIC_NPM_HOSTS.has(hostname) && port === "";
  } catch {
    return false;
  }
}

/**
 * Reads which package an address of the public registry belongs to.
 * Example: "https://registry.npmjs.org/@a%2fb/-/b-1.0.0.tgz" → "@a/b"
 * @param {string} address
 * @returns {string|null} "" when it cannot be told, null when the address names no package
 */
export function packageOfAddress(address) {
  let path = new URL(address).pathname;
  if (path === "/") return null;
  try {
    path = decodeURIComponent(path);
  } catch {
    return "";
  }
  if (/\/\.{0,2}\//.test(path)) return "";
  return path.match(/^\/((?:@[^/]+\/)?[^/@]+)(?:\/|$)/)?.[1] ?? "";
}

/**
 * Explains in a few words where a package comes from.
 * @param {string} address - as written in the lock file
 * @returns {string|undefined} undefined for a web address, whose host says enough
 */
function describeAddress(address) {
  if (/^https?:\/\//.test(address)) return undefined;
  const isGit = /^(?:git|ssh|github|gitlab|bitbucket|gist)\b|^[\w.-]+@[\w.-]+:/.test(address);
  return isGit ? "Git repository" : "local file or other source";
}

/**
 * Names the package at an entry's address when it is not the one in `name`.
 * @param {{ name: string, version: string, resolved: string|null, isBundled?: boolean }} pkg
 * @returns {string|null} null when the address fits or says nothing
 */
function otherPackage({ name, version, resolved, isBundled }) {
  // A bundled package arrives inside the package at this address. Without an exact version
  // the entry is an address itself, which is listed as not checked.
  if (isBundled || !isPublicNpmAddress(resolved) || !EXACT_VERSION.test(version)) return null;
  const actual = packageOfAddress(resolved);
  return actual === null || actual === name ? null : actual || "unknown";
}

/**
 * Lists the entries whose public address belongs to another package.
 * @param {Array<{ name: string, version: string, resolved: string|null, isBundled?: boolean }>} packages
 * @returns {Array<{ name: string, spec: string, reason: string, isSwapped: true }>}
 */
export function findSwappedPackages(packages) {
  const swapped = new Map();
  for (const pkg of packages) {
    const actual = otherPackage(pkg);
    if (actual === null) continue;
    const { name, resolved } = pkg;
    const reason = `address belongs to another package: ${actual}`;
    swapped.set(JSON.stringify([name, resolved]), { name, spec: resolved, reason, isSwapped: true });
  }
  return [...swapped.values()];
}

/**
 * Splits the packages of a lock file into those to look up and those to leave alone. An entry
 * whose public address belongs to another package is in neither list, see findSwappedPackages.
 *
 * Only an address of the public registry makes a package public. Without an address, the
 * name is looked up when it appears with a public address elsewhere in the file, or when the
 * file records no addresses at all. In the second case `isGuess` is true, and the user has to
 * agree before anything is sent.
 *
 * @param {Array<{ name: string, version: string, resolved: string|null, isBundled?: boolean }>} packages
 *   `resolved` is the address as written in the file, also when it is a path or a Git address
 * @param {{ recordsAddresses?: boolean }} [options] - false for formats that leave addresses
 *   out on purpose (pnpm, Yarn Berry) and ask for themselves
 * @returns {{
 *   publicPkgs:   Array<{ name: string, version: string }>,
 *   privateCount: number,
 *   privatePkgs:  Array<{ name: string, url: string, reason?: string }>,
 *   isGuess:      boolean
 * }} `reason` explains sources that are not a web address
 */
export function partitionNpmPackages(packages, { recordsAddresses = true } = {}) {
  const publicNames = new Set(
    packages
      .filter((pkg) => isPublicNpmAddress(pkg.resolved) && otherPackage(pkg) === null)
      .map((pkg) => pkg.name),
  );
  // pnpm can list one version several times. One private address is enough to not send it.
  const privateIds = new Set(
    packages
      .filter((pkg) => pkg.resolved && !isPublicNpmAddress(pkg.resolved))
      .map((pkg) => `${pkg.name}@${pkg.version}`),
  );
  const hasAddresses = packages.some((pkg) => /^https?:/.test(pkg.resolved ?? ""));
  const publicPkgs = new Map();
  const privatePkgs = new Map();
  let isGuess = false;

  for (const pkg of packages) {
    if (otherPackage(pkg) !== null) continue;
    const { name, version, resolved } = pkg;
    const address = resolved || (EXACT_VERSION.test(version) ? null : version);
    const isKnown = publicNames.has(name);
    const isPublic = address
      ? isPublicNpmAddress(address) && EXACT_VERSION.test(version)
      : isKnown || (!privateIds.has(`${name}@${version}`) && (!recordsAddresses || !hasAddresses));
    if (isPublic) {
      if (!address && !isKnown) isGuess = true;
      publicPkgs.set(`${name}@${version}`, { name, version });
      continue;
    }
    // Already listed with its address.
    if (!address && privateIds.has(`${name}@${version}`)) continue;
    const reason = !address
      ? "no address in the lock file"
      : isPublicNpmAddress(address)
        ? "no exact version in the lock file"
        : describeAddress(address);
    privatePkgs.set(JSON.stringify([name, address]), {
      name,
      url: address ?? "",
      ...(reason && { reason }),
    });
  }

  return {
    publicPkgs: [...publicPkgs.values()],
    privateCount: privatePkgs.size,
    privatePkgs: [...privatePkgs.values()],
    isGuess: isGuess && recordsAddresses,
  };
}
