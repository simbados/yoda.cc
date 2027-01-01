/**
 * Reads the links between packages from npm lock files.
 *
 * The lock file parsers return flat package lists. This module reads the same files
 * a second time for "who needs whom", which the dependency paths in the web UI use.
 * The graph shape is described in util/dependencyPaths.js. Package ids match the
 * names and versions returned by the parsers.
 *
 * package-lock.json v1 and Yarn Classic do not record which packages are direct
 * dependencies, so `direct` is null for them.
 *
 * Browser-safe: no Node.js imports.
 */

import { usesPackages } from "./lockParser.js";
import { packageId } from "../util/dependencyPaths.js";
import { detectBunResolution, stripTrailingCommas } from "./bunLockParser.js";
import { resolveAlias } from "./parserCore.js";
import { getPnpmMajorVersion, parsePackageKey, stripPnpmSuffix } from "./pnpmLockParser.js";
import {
  nextDirectDependencies,
  nextMajorVersion,
  nextPackageReferences,
  nextPackages,
  splitPnpmLock,
} from "./pnpmNextLock.js";
import { getYarnMajorVersion, withoutLongKey } from "./yarnLockParser.js";

/** Limits far above real projects, so that crafted files cannot freeze the page. */
const MAX_LOCATION_LENGTH = 2000;
const MAX_DEPTH = 100;

/**
 * Removes one pair of surrounding quotes.
 * @param {string} s
 * @returns {string}
 */
function unquote(s) {
  return s.replace(/^["']|["']$/g, "");
}

/**
 * Collects links between packages. Several installed copies of one version share an
 * id, so their links are combined.
 * @returns {{ edges: Map<string, Set<string>>, link: (id: string, targets: Iterable<string|null>) => void }}
 */
function createEdges() {
  const edges = new Map();
  return {
    edges,
    link(id, targets) {
      if (!edges.has(id)) edges.set(id, new Set());
      const known = edges.get(id);
      for (const target of targets) if (target) known.add(target);
    },
  };
}

/**
 * Finds packages by install location. A name is looked up in the location itself and
 * then in each parent, like Node.js does with node_modules folders.
 * @param {(location: string) => string} parentOf - gives the next outer location, "" at the top
 * @returns {{ add: (location: string, name: string, id: string|null) => void, resolver: (location: string) => (name: string) => string|null }}
 */
function createLocationIndex(parentOf) {
  const scopes = new Map();
  return {
    add(location, name, id) {
      if (!scopes.has(location)) scopes.set(location, new Map());
      scopes.get(location).set(name, id);
    },
    resolver(location) {
      const visible = [];
      for (let at = location; visible.length < MAX_DEPTH; at = parentOf(at)) {
        if (scopes.has(at)) visible.push(scopes.get(at));
        if (!at) break;
      }
      return (name) => visible.find((scope) => scope.has(name))?.get(name) ?? null;
    },
  };
}

/**
 * Builds the graph object from collected links. Development dependencies count as
 * direct when they are listed too.
 * @param {Map<string, Set<string>>} edges
 * @param {Set<string>} prod
 * @param {Set<string>} dev
 * @param {boolean} includeTests
 * @returns {{ edges: Map<string, Set<string>>, direct: Set<string>, devDirect: Set<string> }}
 */
function buildGraph(edges, prod, dev, includeTests) {
  return includeTests
    ? { edges, direct: new Set([...prod, ...dev]), devDirect: new Set() }
    : { edges, direct: prod, devDirect: dev };
}

/**
 * Lists the names a package needs at run time. Optional peers are left out, because
 * they are not the reason a package was installed.
 * @param {object} pkg - package entry with npm's dependency fields
 * @returns {string[]}
 */
function neededNames(pkg) {
  const optionalPeers = new Set(pkg.optionalPeers ?? []);
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter(
    (name) => !pkg.peerDependenciesMeta?.[name]?.optional && !optionalPeers.has(name),
  );
  return [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...peers,
  ];
}

/**
 * Lists the folders that are installed through a "file:" dependency. They are packages
 * like any other, while workspaces belong to the project.
 * @param {Map<string, object>} packages - entries of a package-lock.json by location
 * @returns {Set<string>}
 */
function findLocalFolders(packages) {
  const names = new Set();
  for (const [location, pkg] of packages) {
    if (location.includes("node_modules/")) continue;
    const specs = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
    for (const [name, spec] of Object.entries(specs)) {
      if (String(spec).startsWith("file:")) names.add(name);
    }
  }
  const folders = new Set();
  for (const [location, pkg] of packages) {
    const name = location.slice(location.lastIndexOf("node_modules/") + "node_modules/".length);
    if (pkg.link && names.has(name)) folders.add(pkg.resolved);
  }
  return folders;
}

/**
 * Reads the graph of a package-lock.json v2 or v3.
 *
 * Entries outside node_modules are the project itself, its workspaces, or local
 * packages added with "file:". The dependencies of the first two count as direct.
 * @param {object} data - parsed JSON
 * @param {boolean} includeTests
 * @returns {object} dependency graph
 */
function graphFromPackages(data, includeTests) {
  const packages = new Map(
    Object.entries(data.packages ?? {}).filter(([key]) => key.length <= MAX_LOCATION_LENGTH),
  );
  const marker = "node_modules/";
  const hasWorkspaces = Boolean(packages.get("")?.workspaces);
  const localFolders = findLocalFolders(packages);
  const isProject = (location) =>
    !location.includes(marker) &&
    (location === "" ||
      (hasWorkspaces && !location.startsWith("..") && !localFolders.has(location)));

  const idAt = (location) => {
    const pkg = packages.get(location);
    if (pkg.link) {
      const isLocal = packages.has(pkg.resolved) && !isProject(pkg.resolved);
      return isLocal && !packages.get(pkg.resolved).link ? idAt(pkg.resolved) : null;
    }
    const folder = location.slice(location.lastIndexOf("/") + 1);
    const installedAs = location.includes(marker)
      ? location.slice(location.lastIndexOf(marker) + marker.length)
      : folder;
    if (!pkg.version && location.includes(marker)) return null;
    return packageId(pkg.name || installedAs, pkg.version ?? "local");
  };

  const index = createLocationIndex((location) => {
    const at = location.lastIndexOf(marker);
    return at === -1
      ? location.slice(0, Math.max(location.lastIndexOf("/"), 0))
      : location.slice(0, Math.max(at - 1, 0));
  });
  for (const location of packages.keys()) {
    const at = location.lastIndexOf(marker);
    if (at === -1) continue;
    const parent = location.slice(0, Math.max(at - 1, 0));
    index.add(parent, location.slice(at + marker.length), idAt(location));
  }

  const { edges, link } = createEdges();
  const prod = new Set();
  const dev = new Set();
  for (const [location, pkg] of packages) {
    if (pkg.link) continue;
    const resolve = index.resolver(location);
    const needed = neededNames(pkg).map(resolve);
    if (!isProject(location)) {
      const id = idAt(location);
      if (id) link(id, needed);
      continue;
    }
    for (const id of needed) if (id) prod.add(id);
    for (const name of Object.keys(pkg.devDependencies ?? {})) {
      const id = resolve(name);
      if (id) dev.add(id);
    }
  }
  return buildGraph(edges, prod, dev, includeTests);
}

/**
 * Reads the graph of a package-lock.json v1, where nested `dependencies` are installed
 * copies and `requires` lists what a package needs. Development packages are left out
 * unless they are listed too.
 * @param {object} data - parsed JSON
 * @param {boolean} includeTests
 * @returns {object} dependency graph with unknown direct dependencies
 */
function graphFromRequires(data, includeTests) {
  const { edges, link } = createEdges();
  const idOf = (name, pkg) => {
    if (!pkg.version) return null;
    const real = resolveAlias(name, pkg.version);
    return packageId(real.name, real.versionSpec);
  };

  const visit = (installed, parentScopes) => {
    if (parentScopes.length >= MAX_DEPTH) return;
    const scopes = [installed, ...parentScopes];
    for (const [name, pkg] of installed) {
      const nested = pkg.dependencies ? new Map(Object.entries(pkg.dependencies)) : null;
      const visible = nested ? [nested, ...scopes] : scopes;
      const id = idOf(name, pkg);
      if (id && (includeTests || pkg.dev !== true)) {
        const targets = Object.keys(pkg.requires ?? {}).map((needed) => {
          const scope = visible.find((s) => s.has(needed));
          return scope ? idOf(needed, scope.get(needed)) : null;
        });
        link(id, targets);
      }
      if (nested) visit(nested, scopes);
    }
  };

  visit(new Map(Object.entries(data.dependencies ?? {})), []);
  return { edges, direct: null, devDirect: new Set() };
}

/**
 * Reads the dependency graph of a package-lock.json (v1, v2 or v3).
 * @param {string} content
 * @param {boolean} [includeTests=false]
 * @returns {object} dependency graph
 */
export function readPackageLockGraph(content, includeTests = false) {
  const data = JSON.parse(content);
  return usesPackages(data)
    ? graphFromPackages(data, includeTests)
    : graphFromRequires(data, includeTests);
}

/**
 * Splits a YAML mapping line into key and value.
 * Example: "'@types/node': 18.17.2" → ["@types/node", "18.17.2"]
 * @param {string} line - trimmed line
 * @returns {[string, string]|null} null when the line is not a mapping
 */
export function splitYamlEntry(line) {
  const quote = line[0] === "'" || line[0] === '"' ? line[0] : null;
  const end = quote ? line.indexOf(`${quote}:`, 1) + 1 : line.search(/:(?:\s|$)/);
  if (end <= 0) return null;
  return [unquote(line.slice(0, end)), unquote(line.slice(end + 1).trim())];
}

/**
 * Turns a package key from pnpm-lock.yaml into a package id. Packages from git or a
 * local folder may have no version; their key is used as it is.
 * @param {string} key
 * @param {number} majorVersion - lock file version
 * @returns {string}
 */
function pnpmKeyId(key, majorVersion) {
  const parsed = parsePackageKey(key, majorVersion);
  if (parsed) return packageId(parsed.name, parsed.version);
  return majorVersion <= 5 ? key : stripPnpmSuffix(key);
}

/**
 * Turns a dependency reference from pnpm-lock.yaml into a package id.
 *
 * Examples:
 *   ("qs", "6.14.0(peer@1.0.0)", 9)              → "qs@6.14.0"
 *   ("ri19", "react-is@19.2.5", 9)               → "react-is@19.2.5"
 *   ("foo", "github.com/acme/foo/abc123", 6)     → "github.com/acme/foo/abc123"
 *   ("web", "link:../web", 9)                    → null
 *
 * @param {string} name
 * @param {string} reference
 * @param {number} majorVersion - lock file version
 * @returns {string|null} null for links to other workspaces
 */
export function pnpmReferenceId(name, reference, majorVersion) {
  if (!reference || reference.startsWith("link:")) return null;
  // Up to v6, everything but a plain version is written as the full package key.
  const isKey =
    majorVersion < 9 ? !/^\d/.test(reference) : /^@?[^@(:]+@[^(]/.test(reference);
  if (isKey) return pnpmKeyId(reference, majorVersion);
  return pnpmKeyId(`${name}${majorVersion <= 5 ? "/" : "@"}${reference}`, majorVersion);
}

/**
 * Reads the dependency graph of a pnpm-lock.yaml. The YAML documents are read here and
 * the JSON-style ones (v13) through pnpmNextLock.js.
 * Links are listed under `packages:` up to v6 and under `snapshots:` from v9 on.
 * Direct dependencies are listed under `importers:`, or at the top level when the
 * project has no workspaces.
 * @param {string} content
 * @param {boolean} [includeTests=false]
 * @returns {object} dependency graph
 */
export function readPnpmLockGraph(content, includeTests = false) {
  const { yaml, next } = splitPnpmLock(content);
  const majorVersion = getPnpmMajorVersion(yaml);
  const linkSection = majorVersion >= 9 ? "snapshots" : "packages";
  const { edges, link } = createEdges();
  const prod = new Set();
  const dev = new Set();
  const directGroups = new Map([
    ["dependencies", prod],
    ["optionalDependencies", prod],
    ["packageManagerDependencies", prod],
    ["configDependencies", prod],
    ["devDependencies", dev],
  ]);

  let section = null;
  let targets = null; // the set that the following dependency lines belong to
  let current = null; // links of the package entry being read
  let directName = null;

  for (const line of yaml.split("\n")) {
    let trimmed = line.trim();
    if (!trimmed || trimmed[0] === "#") continue;
    let indent = line.length - line.trimStart().length;
    // YAML writes very long keys as "? key", and their content after ": ".
    if (trimmed.startsWith("? ")) {
      trimmed = `${trimmed.slice(2)}:`;
    } else if (trimmed.startsWith(": ")) {
      trimmed = trimmed.slice(2);
      indent += 2;
    }
    const entry = splitYamlEntry(trimmed);
    if (!entry) continue;
    const [key, value] = entry;

    if (indent === 0) {
      section = directGroups.has(key) ? "direct" : key;
      targets = directGroups.get(key) ?? null;
      continue;
    }

    if (section === linkSection) {
      if (indent === 2) {
        const id = pnpmKeyId(key, majorVersion);
        link(id, []);
        current = edges.get(id);
        targets = null;
      } else if (indent === 4) {
        targets = key === "dependencies" || key === "optionalDependencies" ? current : null;
      } else if (indent === 6 && targets) {
        const id = pnpmReferenceId(key, value, majorVersion);
        if (id) targets.add(id);
      }
      continue;
    }

    if (section !== "importers" && section !== "direct") continue;
    const nameIndent = section === "importers" ? 6 : 2;
    if (section === "importers" && indent <= 4) {
      targets = indent === 4 ? (directGroups.get(key) ?? null) : null;
    } else if (targets && indent === nameIndent) {
      directName = key;
      const id = pnpmReferenceId(key, value, majorVersion);
      if (id) targets.add(id);
    } else if (targets && indent === nameIndent + 2 && key === "version") {
      const id = pnpmReferenceId(directName, value, majorVersion);
      if (id) targets.add(id);
    }
  }

  for (const doc of next) {
    const major = nextMajorVersion(doc);
    for (const [key, entry] of nextPackages(doc)) {
      const needed = nextPackageReferences(entry);
      link(
        pnpmKeyId(key, major),
        needed.map(([name, reference]) => pnpmReferenceId(name, reference, major)),
      );
    }
    for (const { name, reference, dev: isDev } of nextDirectDependencies(doc)) {
      const id = pnpmReferenceId(name, reference, major);
      if (id) (isDev ? dev : prod).add(id);
    }
  }
  return buildGraph(edges, prod, dev, includeTests);
}

/**
 * Splits an install location in a bun.lock: "parent/@scope/name" → ["parent", "@scope/name"].
 * @param {string} key
 * @returns {[string, string]}
 */
export function splitBunKey(key) {
  const slash = key.lastIndexOf("/");
  const scope = key.lastIndexOf("/", slash - 1);
  const start = slash > 0 && key[scope + 1] === "@" ? scope + 1 : slash + 1;
  return [key.slice(0, Math.max(start - 1, 0)), key.slice(start)];
}

/**
 * Reads the dependency graph of a bun.lock. Package keys are install locations such
 * as "parent/child", looked up from the innermost location outwards.
 * @param {string} content
 * @param {boolean} [includeTests=false]
 * @returns {object} dependency graph
 */
export function readBunLockGraph(content, includeTests = false) {
  const data = JSON.parse(stripTrailingCommas(content));
  const packages = new Map(
    Object.entries(data.packages ?? {}).filter(
      ([key, value]) => key.length <= MAX_LOCATION_LENGTH && typeof value?.[0] === "string",
    ),
  );

  const index = createLocationIndex((location) => splitBunKey(location)[0]);
  const ids = new Map();
  for (const [key, [canonical]] of packages) {
    const found = detectBunResolution(canonical);
    let id = null;
    if (found && found.kind !== "workspace" && found.kind !== "root") {
      const { name, versionSpec } =
        found.kind === "alias"
          ? resolveAlias(found.name, found.spec)
          : { name: found.name, versionSpec: found.version ?? found.spec };
      id = packageId(name, versionSpec);
      ids.set(key, id);
    }
    index.add(...splitBunKey(key), id);
  }

  const { edges, link } = createEdges();
  for (const [key, id] of ids) {
    const info = packages.get(key).find((part) => part && typeof part === "object") ?? {};
    link(id, neededNames(info).map(index.resolver(key)));
  }

  const prod = new Set();
  const dev = new Set();
  for (const [folder, workspace] of Object.entries(data.workspaces ?? {})) {
    // Other workspaces can have their own copies, stored below the workspace name.
    const name = folder === "" ? "" : String(workspace.name ?? "");
    const resolve = index.resolver(name.length <= MAX_LOCATION_LENGTH ? name : "");
    const add = (group, names) => {
      for (const name of names) {
        const id = resolve(name);
        if (id) group.add(id);
      }
    };
    add(prod, neededNames(workspace));
    add(dev, Object.keys(workspace.devDependencies ?? {}));
  }
  return buildGraph(edges, prod, dev, includeTests);
}

/**
 * Splits a yarn.lock into entries.
 * @param {string} content
 * @returns {Array<{ specs: string[], fields: Map<string, string>, needed: Array<[string, string]> }>}
 */
export function readYarnEntries(content) {
  const entries = [];
  let entry = null;
  let inDependencies = false;
  for (const line of content.split("\n")) {
    const trimmed = withoutLongKey(line.trim());
    if (!trimmed || trimmed[0] === "#") continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const specs = trimmed.replace(/:$/, "").split(/"?, "?/);
      entry = { specs: specs.map(unquote), fields: new Map(), needed: [] };
      entries.push(entry);
      inDependencies = false;
      continue;
    }
    if (!entry) continue;
    // Classic writes `name "value"`, Berry writes `name: value`. Both may quote names.
    const match = /^("[^"]+"|[^\s":]+):?(?:\s+(\S.*))?$/.exec(trimmed);
    if (!match) continue;
    const key = unquote(match[1]);
    const value = unquote(match[2] ?? "");
    if (indent === 2) {
      inDependencies = key === "dependencies" || key === "optionalDependencies";
      if (!inDependencies) entry.fields.set(key, value);
    } else if (inDependencies && indent === 4) {
      entry.needed.push([key, value]);
    }
  }
  return entries;
}

/**
 * Reads the dependency graph of a yarn.lock (Classic or Berry). Berry lists each
 * workspace with its dependencies, without telling development ones apart.
 * @param {string} content
 * @returns {object} dependency graph
 */
export function readYarnLockGraph(content) {
  const isBerry = getYarnMajorVersion(content) === 2;
  const idBySpec = new Map();
  const idsByName = new Map();
  const nameOf = (spec) => spec.slice(0, spec.indexOf("@", 1));

  const entries = readYarnEntries(content).flatMap((entry) => {
    const version = entry.fields.get("version");
    const [firstSpec] = entry.specs;
    if (!version || firstSpec.indexOf("@", 1) === -1) return [];
    const resolution = entry.fields.get("resolution");
    const isWorkspace =
      isBerry &&
      (resolution ? resolution.includes("@workspace:") : entry.fields.get("linkType") !== "hard");
    const name = isBerry
      ? nameOf(resolution ?? firstSpec)
      : resolveAlias(nameOf(firstSpec), firstSpec.slice(firstSpec.indexOf("@", 1) + 1)).name;
    const id = isWorkspace ? null : packageId(name, version);
    for (const spec of entry.specs) {
      idBySpec.set(spec, id);
      // Local patches carry the workspace they belong to, which references leave out.
      const withoutLocator = spec.split("::locator=")[0];
      if (!idBySpec.has(withoutLocator)) idBySpec.set(withoutLocator, id);
      const known = idsByName.get(nameOf(spec)) ?? new Set();
      idsByName.set(nameOf(spec), known.add(id));
    }
    return [{ id, needed: entry.needed }];
  });

  const resolve = ([name, range]) => {
    for (const spec of [`${name}@${range}`, `${name}@npm:${range}`]) {
      if (idBySpec.has(spec)) return idBySpec.get(spec);
    }
    // "resolutions" in package.json replace ranges; a single installed version is unambiguous.
    const known = idsByName.get(name);
    return known?.size === 1 ? [...known][0] : null;
  };

  const { edges, link } = createEdges();
  const direct = new Set();
  for (const { id, needed } of entries) {
    const targets = needed.map(resolve);
    if (id) link(id, targets);
    else for (const target of targets) if (target) direct.add(target);
  }
  return { edges, direct: isBerry && direct.size > 0 ? direct : null, devDirect: new Set() };
}
