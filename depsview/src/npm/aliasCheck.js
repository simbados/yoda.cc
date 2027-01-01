/**
 * Finds lock file entries that install another package under a name although nothing in the
 * file declares an "npm:" alias for it. A changed lock file can swap a package this way
 * without an address that gives it away.
 *
 * Browser-safe: no Node.js imports.
 */

import { stripTrailingCommas, detectBunResolution } from "./bunLockParser.js";
import { pnpmReferenceId, readYarnEntries, splitBunKey, splitYamlEntry } from "./lockGraph.js";
import { isRegistrySpec, resolveAlias } from "./parserCore.js";
import { getPnpmMajorVersion } from "./pnpmLockParser.js";
import { nextDirectDependencies, nextMajorVersion, splitPnpmLock } from "./pnpmNextLock.js";
import { isPublicNpmAddress } from "./registryFilter.js";
import { getYarnMajorVersion } from "./yarnLockParser.js";

/** Separates a name from an exact version: "@a/b@1.0.0" → "@a/b". */
const NAME_AND_VERSION = /^((?:@[^/@]+\/)?[^/@]+)@v?\d+\.\d+\.\d+/;

/** Sections of a pnpm-lock.yaml in which a project can declare an alias. */
const PNPM_SECTIONS = new Set([
  "importers", "overrides", "catalogs", "specifiers", "dependencies", "devDependencies", "optionalDependencies",
]);

/**
 * Reads the name from the rule of an override, such as "parent>name@>=1".
 * @param {string} key
 * @returns {string}
 */
function nameOfRule(key) {
  // Like pnpm: a ">" after a space, "|" or "@" belongs to a version range.
  const at = key.search(/[^ |@]>/);
  return key.slice(at === -1 ? 0 : at + 2).replace(/^(.[^@]*)@.*$/, "$1");
}

/**
 * Names the npm package behind a package of the JSR registry.
 * Examples: ("@a/b", "jsr:^1.0.0") and ("x", "jsr:@a/b@^1.0.0") → "@jsr/a__b"
 * @param {string} name
 * @param {string} spec
 * @returns {string}
 */
function jsrPackage(name, spec) {
  const full = spec.match(/^jsr:(@[^/@]+\/[^/@]+)/)?.[1] ?? name;
  return `@jsr/${full.replace(/^@/, "").replace("/", "__")}`;
}

/** Collects declared aliases and tells which of the installed ones are not among them. */
function createAliasList() {
  const declared = new Set();
  const installed = new Map();
  /** Name → specs that take it from Git, a folder or an address, where any name is fine. */
  const elsewhere = new Map();
  const idOf = (name, actual) => JSON.stringify([name, actual]);
  return {
    /** @param {string} key - name, or the rule of an override such as "parent>name@1" */
    declare(key, spec) {
      if (typeof spec !== "string") return;
      const name = nameOfRule(key);
      if (spec.startsWith("jsr:")) declared.add(idOf(name, jsrPackage(name, spec)));
      else if (spec.trim().startsWith("npm:")) declared.add(idOf(name, resolveAlias(name, spec).name));
      else if (!isRegistrySpec(spec) && !/^(?:catalog|workspace):/.test(spec)) {
        if (!elsewhere.has(name)) elsewhere.set(name, new Set());
        elsewhere.get(name).add(spec);
      }
    },
    /** @param {string|null} [address] - where the package comes from, if the file says so */
    install(name, actual, version, address = null) {
      if (!name || !actual || name === actual) return;
      const specs = elsewhere.get(name);
      if (specs && (isPublicNpmAddress(address) ? specs.has(address) : address)) return;
      installed.set(idOf(name, actual), { name, actual, version });
    },
    undeclared: () => [...installed].filter(([id]) => !declared.has(id)).map(([, entry]) => entry),
  };
}

/**
 * Declares every "npm:" spec in parsed JSON. `{ "tool": { "specifier": "npm:x@1" } }` counts
 * for "tool". Uses a list instead of recursion, so deeply nested files are no problem.
 */
function declareAll(aliases, data) {
  const open = [["", data]];
  while (open.length > 0) {
    const [parent, value] = open.pop();
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === "string") aliases.declare(key === "specifier" || key === "." ? parent : key, child);
      else if (child && typeof child === "object") open.push([key, child]);
    }
  }
}

function checkPackageLock(aliases, content) {
  const data = JSON.parse(content);
  declareAll(aliases, data.packages ?? {});
  for (const [location, pkg] of Object.entries(data.packages ?? {})) {
    const at = location.lastIndexOf("node_modules/");
    if (at === -1 || typeof pkg?.name !== "string" || pkg.link) continue;
    aliases.install(location.slice(at + "node_modules/".length), pkg.name, pkg.version, pkg.resolved);
  }
}

function checkBunLock(aliases, content) {
  const data = JSON.parse(stripTrailingCommas(content));
  declareAll(aliases, data);
  for (const [key, value] of Object.entries(data.packages ?? {})) {
    const found = typeof value?.[0] === "string" ? detectBunResolution(value[0]) : null;
    if (found?.kind !== "npm" && found?.kind !== "alias") continue;
    const real = resolveAlias(found.name, found.spec ?? found.version);
    aliases.install(splitBunKey(key)[1], real.name, real.versionSpec);
  }
}

function checkYarnLock(aliases, content) {
  // Yarn Classic has no field for the real name. There, only the address can be wrong.
  if (getYarnMajorVersion(content) === 1) return;
  for (const { specs, fields } of readYarnEntries(content)) {
    const resolution = fields.get("resolution") ?? "";
    const at = resolution.indexOf("@", 1);
    if (!resolution.startsWith("npm:", at + 1)) continue;
    const actual = resolution.slice(0, at);
    for (const spec of specs) {
      const split = spec.replace(/^["']|["']$/g, "").match(/^(.[^@]*)@(npm:.*)$/);
      if (!split) continue;
      aliases.declare(split[1], split[2]);
      aliases.install(split[1], actual, fields.get("version"));
    }
  }
}

function checkPnpmLock(aliases, content) {
  const { yaml, next } = splitPnpmLock(content);
  /** Only project dependencies are checked. pnpm does not record what packages ask for. */
  const install = (name, reference, major) => {
    const id = pnpmReferenceId(name, reference, major);
    const actual = id?.match(NAME_AND_VERSION)?.[1];
    aliases.install(name, actual, id?.slice((actual?.length ?? 0) + 1));
  };

  const major = getPnpmMajorVersion(yaml);
  let section = null;
  let group = null;
  let parent = null;
  for (const line of yaml.split("\n")) {
    const trimmed = line.trim();
    const entry = trimmed && trimmed[0] !== "#" ? splitYamlEntry(trimmed) : null;
    if (!entry) continue;
    const [key, value] = entry;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      section = key;
      group = key;
    }
    if (indent === 0 || !PNPM_SECTIONS.has(section)) continue;
    if (section === "importers" && indent === 4) group = key;
    if (!value) {
      parent = key;
      continue;
    }
    aliases.declare(key === "specifier" ? parent : key, value);
    if (!/^(?:d|devD|optionalD)ependencies$/.test(group)) continue;
    if (key === "version") install(parent, value, major);
    else if (key !== "specifier") install(key, value, major);
  }

  for (const doc of next) {
    declareAll(aliases, { settings: doc.settings ?? {}, overrides: doc.overrides ?? {}, projects: doc.projects ?? {} });
    for (const { name, reference } of nextDirectDependencies(doc)) install(name, reference, nextMajorVersion(doc));
  }
}

const CHECKS = {
  "package-lock.json": checkPackageLock,
  "bun.lock": checkBunLock,
  "yarn.lock": checkYarnLock,
  "pnpm-lock.yaml": checkPnpmLock,
};

/**
 * Lists names under which a lock file installs another package without a declared alias.
 * @param {string} filename
 * @param {string} content
 * @returns {Array<{ name: string, spec: string, reason: string, isSwapped: true }>}
 */
export function findUndeclaredAliases(filename, content) {
  const aliases = createAliasList();
  CHECKS[filename](aliases, content);
  // npm keeps overrides in package.json only, so they look the same as a changed file.
  const hint = filename === "package-lock.json" ? " (fine if an override in package.json does this)" : "";
  return aliases.undeclared().map(({ name, actual, version }) => ({
    name,
    spec: `${actual}@${version ?? "unknown"}`,
    reason: `installs another package, and no npm: alias declares it${hint}`,
    isSwapped: true,
  }));
}
