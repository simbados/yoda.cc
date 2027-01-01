/**
 * Pure package.json dependency parser — no Node.js imports.
 * Browser-compatible. Filesystem operations live in npm/parser.js.
 */

/** A version, a range or a tag such as "next". Addresses and paths contain other characters. */
const VERSION_OR_TAG = /^[\w\s.^~<>=|*+,-]*$/;
/** npm takes these for a folder or a file. */
const PATH_WITHOUT_SLASH = /^(?:\.{1,2}|.*\.(?:tgz|tar|tar\.gz))$/i;
/** A package name, with or without a scope. */
const PACKAGE_NAME = /^(?:@[^/@\s]+\/)?[^/@\s:]+$/;

/**
 * Tells whether a version spec asks an npm registry for a package. Everything that is not
 * clearly a version, range, tag or alias of one comes from elsewhere: paths, Git addresses,
 * short forms such as "owner/repo", and other registries such as "jsr:" or "corp:".
 * @param {string|unknown} spec
 * @returns {boolean}
 */
function isRegistrySpec(spec) {
  if (typeof spec !== "string") return false;
  const { name, versionSpec } = resolveAlias("alias", spec.trim());
  const range = versionSpec ?? "";
  return PACKAGE_NAME.test(name) && VERSION_OR_TAG.test(range) && !PATH_WITHOUT_SLASH.test(range);
}

/**
 * Returns a human-readable reason string for a non-registry npm spec.
 * @param {string} spec
 * @returns {string}
 */
function specReason(spec) {
  const s = String(spec).trim();
  if (/^https?:/.test(s)) return "direct URL";
  if (/^(?:file:|link:|portal:|~?[/\\]|\.)/.test(s) || PATH_WITHOUT_SLASH.test(s)) return "local path";
  if (/^(?:git|ssh|github|gitlab|bitbucket|gist)\b.*:|^[\w.-]+@[\w.-]+:|^[\w.-]+\/[^:]+$/.test(s)) {
    return "git reference";
  }
  if (s.startsWith("catalog:")) return "version is set in a catalog file";
  if (s.startsWith("patch:")) return "changed copy of a package";
  return "non-registry spec";
}

/**
 * Returns the version rule inside a patch of a package from the registry. Yarn writes
 * "patch:lodash@npm%3A^4.17.0#./my.patch" for `lodash` ^4.17.0 with changes of one's own.
 * @param {unknown} spec
 * @returns {unknown} other values unchanged
 */
function withoutPatch(spec) {
  const range = String(spec).match(/^patch:(?:@[^/@]+\/)?[^/@]+@npm(?::|%3A)([^#]*)/i)?.[1];
  return range === undefined ? spec : range.replace(/%20/g, " ");
}

/**
 * Lists direct dependencies that `overrides` (npm, pnpm) or `resolutions` (Yarn) take from
 * elsewhere. Keys can carry a version, as in "foo@^1". Rules for what another package needs,
 * such as "bar>foo" or nested tables, do not change the project's own dependencies.
 * @param {unknown} table
 * @param {Record<string, unknown>} declared - the project's own dependencies
 * @returns {Array<{ name: string, spec: string }>}
 */
function readOverrides(table, declared) {
  if (!table || typeof table !== "object") return [];
  return Object.entries(table).flatMap(([key, value]) => {
    // In a nested table, "." stands for the package itself.
    const rule = value?.["."] ?? value;
    // "$foo" repeats the rule of the project's own dependency "foo".
    const spec = /^\$/.test(rule) ? declared[rule.slice(1)] : withoutPatch(rule);
    const name = key.match(/^(?:\*\*\/)?((?:@[^/@>]+\/)?[^/@>]+)(?:@[^>]*)?$/)?.[1];
    // "-" removes the package.
    if (!name || typeof spec !== "string" || spec === "-" || isRegistrySpec(spec)) return [];
    return [{ name, spec }];
  });
}

/**
 * Resolves an npm alias to the package it really installs. Dependencies that are
 * not aliases are returned unchanged.
 *
 * Examples:
 *   resolveAlias("@jest/react-is-19", "npm:react-is@^19.2.5") → { name: "react-is", versionSpec: "^19.2.5" }
 *   resolveAlias("a", "npm:@scope/b")                         → { name: "@scope/b", versionSpec: null }
 *   resolveAlias("lodash", "^4.0.0")                          → { name: "lodash", versionSpec: "^4.0.0" }
 *
 * @param {string} name - name used in the dependency list
 * @param {string|null} versionSpec - its version spec
 * @returns {{ name: string, versionSpec: string|null }}
 */
function resolveAlias(name, versionSpec) {
  const spec = (versionSpec ?? "").trim();
  if (!spec.startsWith("npm:")) return { name, versionSpec };
  const target = spec.slice(4);
  // Yarn and Bun also write plain versions this way, e.g. "npm:^1.2.3" or "npm:4.17.21".
  if (/^(?:[\^~<>=*]|v?\d+(?:\.|$))/.test(target)) return { name, versionSpec: target };
  const at = target.indexOf("@", 1);
  return at === -1
    ? { name: target || name, versionSpec: null }
    : { name: target.slice(0, at), versionSpec: target.slice(at + 1) || null };
}

/**
 * Parses a package.json content string into regular deps and non-registry specs.
 * Always reads `dependencies`; reads `devDependencies` only when includeTests is true.
 * Workspace references (`workspace:`) are silently skipped — they are a monorepo
 * tool detail, not a security concern. All other non-registry specs, and packages that an
 * override takes from elsewhere, are collected in `dangerousDeps`. They are shown to the
 * user and never looked up.
 * @param {string} content - raw package.json content
 * @param {boolean} includeTests - when true, devDependencies are included
 * @returns {{ deps: Array<{ name: string, versionSpec: string|null, alias?: string }>, dangerousDeps: Array<{ name: string, spec: string, reason: string }> }}
 */
function parsePackageJson(content, includeTests = false) {
  const data = JSON.parse(content);
  const deps = [];
  const dangerousDeps = [];

  const all = { ...data.devDependencies, ...data.optionalDependencies, ...data.dependencies };
  const overrides = [data.overrides, data.resolutions, data.pnpm?.overrides].flatMap((table) => readOverrides(table, all));
  const overridden = new Map(overrides.map(({ name, spec }) => [name, spec]));

  const collect = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const [name, declared] of Object.entries(obj)) {
      const spec = overridden.get(name) ?? withoutPatch(declared);
      if (isRegistrySpec(spec)) {
        const dep = resolveAlias(name, String(spec).trim() || null);
        // The alias is kept because npm treats it as a package of its own.
        deps.push(dep.name === name ? dep : { ...dep, alias: name });
      } else if (!/^workspace:/.test(String(spec).trim())) {
        dangerousDeps.push({ name, spec: String(spec), reason: specReason(spec) });
      }
    }
  };

  collect(data.dependencies);
  if (includeTests) collect(data.devDependencies);

  return { deps, dangerousDeps };
}

export { parsePackageJson, isRegistrySpec, resolveAlias };
