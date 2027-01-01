/**
 * yarn.lock parser — supports Yarn Classic (v1) and Yarn Berry (v2+).
 *
 * Classic (v1): identified by "# yarn lockfile v1". Custom key-space-value syntax:
 *   lodash@^4.17.0, lodash@^4.0.0:  ← unquoted/quoted header, no protocol prefix
 *     version "4.17.21"              ← space-separated, value quoted
 *     resolved "https://registry.yarnpkg.com/..."
 *   Packages from elsewhere are recognised by their address, or by the header for folders.
 *
 * Berry (v2+): identified by "__metadata:". Standard YAML syntax:
 *   "lodash@npm:^4.17.0":            ← quoted, explicit @npm: protocol
 *     version: 4.17.21               ← YAML colon-separated
 *     resolution: "lodash@npm:4.17.21"  ← identifier only, NO tarball URL
 *     linkType: hard                  ← hard = installed, soft = workspace symlink
 *   Registry config lives in .yarnrc.yml — NOT in the lockfile. Packages of a private
 *   registry usually cannot be recognised; see getWarning in lockRegistry.js.
 *
 * Neither format flags packages as dev-only. includeTests is accepted for interface
 * consistency but has no effect — all installed packages are returned.
 */

import { isRegistrySpec, resolveAlias } from "./parserCore.js";

/**
 * Returns 1 for Yarn Classic or 2 for Yarn Berry.
 * @param {string} content - raw yarn.lock file content
 * @returns {1|2}
 */
function getYarnMajorVersion(content) {
  if (content.includes("# yarn lockfile v1")) return 1;
  if (content.includes("__metadata:")) return 2;
  return 1;
}

/**
 * Extracts the package name from a Classic specifier like `lodash@^4.17.0` or
 * `"@scope/name@^1.0.0"`. Strips surrounding quotes, then splits on the last `@`.
 * For an alias such as `my-alias@npm:lodash@^4.17.0` the real name is returned.
 * Returns null when no valid separator is found.
 * @param {string} spec
 * @returns {string|null}
 */
function parseClassicSpecifier(spec) {
  const s = spec.replace(/^["']|["']$/g, "").trim();
  const i = s.indexOf("@", 1);
  return i > 0 ? resolveAlias(s.slice(0, i), s.slice(i + 1)).name : null;
}

/**
 * Splits "@scope/name@range" into name and range. Surrounding quotes are removed.
 * @param {string} spec
 * @returns {{ name: string, range: string }|null} null when there is no range
 */
function splitSpecifier(spec) {
  const s = spec.replace(/^["']|["']$/g, "").trim();
  const at = s.indexOf("@", 1);
  return at > 0 ? { name: s.slice(0, at), range: s.slice(at + 1) } : null;
}

/**
 * Reads an address from Yarn Classic. The part after "#" is only a checksum or commit.
 * @param {string} value - e.g. "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz#abc"
 * @returns {string}
 */
function readClassicAddress(value) {
  return value.split("#")[0].replace("https://registry.yarnpkg.com/", "https://registry.npmjs.org/");
}

/**
 * Turns a Yarn Classic entry into a package.
 * @param {string[]} specs - header, e.g. ["lodash@^4.17.0", "lodash@^4.0.0"]
 * @param {Map<string, string>} fields
 * @returns {{ name: string, version: string, resolved: string|null }|null}
 */
function readClassicEntry(specs, fields) {
  const name = parseClassicSpecifier(specs[0]);
  const version = fields.get("version");
  if (!name || !version) return null;
  if (fields.get("resolved")) return { name, version, resolved: readClassicAddress(fields.get("resolved")) };
  // Yarn records no address for a folder; only the header tells that it is one.
  const elsewhere = specs.map((spec) => splitSpecifier(spec)?.range).find((r) => r && !isRegistrySpec(r));
  return { name, version, resolved: elsewhere ?? null };
}

/**
 * Turns a Yarn Berry entry into a package. `resolution` says what was installed, e.g.
 * "lodash@npm:4.17.21", "tool@https://host.invalid/tool.git#commit=…" or, for a registry
 * with unusual addresses, "a@npm:1.0.0::__archiveUrl=https%3A%2F%2Fhost.invalid%2Fa.tgz".
 * @param {string[]} specs
 * @param {Map<string, string>} fields
 * @returns {{ name: string, version: string, resolved: string|null }|null} null for parts of
 *   the project, and for patches, whose original package has an entry of its own
 */
function readBerryEntry(specs, fields) {
  const installed = splitSpecifier(fields.get("resolution") ?? specs[0]);
  const version = fields.get("version");
  if (!installed || !version || fields.get("linkType") !== "hard") return null;
  const { name, range } = installed;
  if (/^(?:workspace|patch):/.test(range)) return null;
  if (!range.startsWith("npm:")) return { name, version, resolved: range };
  const archive = range.match(/[:&]__archiveUrl=([^&]+)/)?.[1];
  if (!archive) return { name, version, resolved: null };
  try {
    return { name, version, resolved: decodeURIComponent(archive) };
  } catch {
    return { name, version, resolved: archive };
  }
}

/**
 * Parses a yarn.lock file (Classic v1 or Berry v2+) and returns a flat, deduplicated
 * list of installed packages.
 *
 * Classic writes fields as `key "value"`, Berry as `key: value`.
 *
 * @param {string}  content              - raw yarn.lock file content
 * @param {boolean} [includeTests=false] - accepted for interface consistency; has no effect
 * @returns {Array<{ name: string, version: string, resolved: string|null }>} `resolved` is the
 *   address as written in the file, also for Git and folders; null when there is none
 */
function parseYarnLock(content, includeTests = false) {
  const isBerry = getYarnMajorVersion(content) === 2;
  const packages = new Map();
  let specs = null;
  let fields = new Map();

  const finishEntry = () => {
    const pkg = specs && (isBerry ? readBerryEntry : readClassicEntry)(specs, fields);
    // The same version can come from two places, of which only one is public.
    if (pkg) packages.set(`${pkg.name}@${pkg.version} ${pkg.resolved}`, pkg);
    specs = null;
    fields = new Map();
  };

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      finishEntry();
      if (trimmed.endsWith(":") && trimmed !== "__metadata:") {
        specs = trimmed.slice(0, -1).split(/"?, "?/);
      }
    } else if (indent === 2 && specs) {
      const field = trimmed.match(isBerry ? /^(\w+):\s+(\S.*)$/ : /^(\w+)\s+(\S.*)$/);
      if (field) fields.set(field[1], field[2].replace(/^["']|["']$/g, ""));
    }
  }
  finishEntry();
  return [...packages.values()];
}

export { parseYarnLock, getYarnMajorVersion, parseClassicSpecifier };
