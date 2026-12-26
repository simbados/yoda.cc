/**
 * Works out which crates, versions and features a set of requirements leads to,
 * following the rules Cargo uses to write a Cargo.lock:
 *
 *   - default features are on unless every request for a crate turns them off
 *   - optional dependencies are followed once a feature switches them on
 *   - features asked for in different places add up
 *   - compatible requirements share one version, incompatible ones get their own
 *   - dependencies for all platforms are included
 *
 * Pure and synchronous: it reads what has been loaded so far and reports what is
 * still missing, so the result does not depend on which response arrives first.
 * Browser-safe.
 *
 * Reference: https://doc.rust-lang.org/cargo/reference/resolver.html
 */

import { normalizeCrateName } from "./parserCore.js";
import { matchVersions } from "./versionResolver.js";
import { compareSemver, isPreRelease, parseSemver } from "../util/semver.js";

/** Marks an entry in a requirement set that stands for "must have this feature". */
const FEATURE_PREFIX = "feature:";

/**
 * @typedef {object} CrateRelease
 * @property {string} version
 * @property {Record<string, string[]>} features - what each feature switches on
 * @property {Array<object>} dependencies - see fetchCrateIndex
 */

/**
 * @typedef {object} CrateRecord
 * @property {string} name - name as published
 * @property {string[]} versions - selectable versions, newest first
 * @property {Map<string, CrateRelease>} releases - by version
 * @property {Map<string, Set<string>>} accepted - remembered answers of acceptedVersions
 */

/**
 * Prepares the releases of a crate for walkCrates.
 * @param {string} name
 * @param {CrateRelease[]} releases - without yanked ones
 * @returns {CrateRecord}
 */
export function createCrateRecord(name, releases) {
  const versions = releases
    .map(({ version }) => ({ version, parsed: parseSemver(version) }))
    .sort((a, b) => compareSemver(b.parsed, a.parsed))
    .map(({ version }) => version);
  return {
    name,
    versions,
    releases: new Map(releases.map((release) => [release.version, release])),
    accepted: new Map(),
  };
}

/**
 * Names the range of versions Cargo treats as compatible with this one.
 * @param {string} version
 * @returns {string} e.g. "1" for 1.4.2, "0.3" for 0.3.9, "0.0.5" for 0.0.5
 */
export function compatibilityRange(version) {
  const { major, minor, patch } = parseSemver(version);
  if (major > 0) return String(major);
  return minor > 0 ? `0.${minor}` : `0.0.${patch}`;
}

/** Remembered answers of implicitFeatures, because most releases are never asked about. */
const implicitFeaturesByRelease = new WeakMap();

/**
 * Lists the optional dependencies of a release that also count as features. Naming one
 * as `dep:name` in any feature takes that role away.
 * @param {CrateRelease} release
 * @returns {Set<string>} local names
 */
function implicitFeatures(release) {
  const known = implicitFeaturesByRelease.get(release);
  if (known) return known;
  const hidden = new Set(
    Object.values(release.features)
      .flat()
      .filter((value) => value.startsWith("dep:"))
      .map((value) => value.slice(4)),
  );
  const names = new Set(
    release.dependencies
      .filter(({ optional, localName }) => optional && !hidden.has(localName))
      .map(({ localName }) => localName),
  );
  implicitFeaturesByRelease.set(release, names);
  return names;
}

/**
 * Tells whether a release knows a feature.
 * @param {CrateRelease} release
 * @param {string} feature
 * @returns {boolean}
 */
function hasFeature(release, feature) {
  return Object.hasOwn(release.features, feature) || implicitFeatures(release).has(feature);
}

/**
 * Lists the versions that meet one requirement, remembering the answer on the record.
 * @param {CrateRecord} crate
 * @param {string} requirement - version requirement, or a feature marked with FEATURE_PREFIX
 * @returns {Set<string>}
 */
function acceptedVersions(crate, requirement) {
  if (!crate.accepted.has(requirement)) {
    const feature = requirement.startsWith(FEATURE_PREFIX)
      ? requirement.slice(FEATURE_PREFIX.length)
      : null;
    const stable = () => crate.versions.filter((version) => !isPreRelease(version));
    let versions;
    if (feature !== null) {
      versions = crate.versions.filter((v) => hasFeature(crate.releases.get(v), feature));
    } else if (requirement === "*" || requirement === "latest") {
      versions = stable().length > 0 ? stable() : crate.versions;
    } else {
      versions = matchVersions(requirement, crate.versions);
    }
    crate.accepted.set(requirement, new Set(versions));
  }
  return crate.accepted.get(requirement);
}

/**
 * Finds the newest version that meets all requirements.
 * @param {CrateRecord} crate
 * @param {Iterable<string>} requirements
 * @param {Iterable<string>} [candidates] - newest first; all versions when left out
 * @returns {string|undefined}
 */
function newestAccepted(crate, requirements, candidates = crate.versions) {
  const sets = [...requirements].map((requirement) => acceptedVersions(crate, requirement));
  for (const version of candidates) {
    if (sets.every((set) => set.has(version))) return version;
  }
  return undefined;
}

/**
 * Switches on a feature of one crate version, with everything it implies.
 * Unknown names are collected in `node.unknownFeatures`.
 *
 * `crate?/feature` normally does not switch the dependency on, but Cargo still
 * writes it to Cargo.lock, so it is followed here too.
 *
 * @param {object} node
 * @param {string} feature
 * @returns {boolean} true when anything new was switched on
 */
function enableFeature(node, feature) {
  const open = [feature];
  let changed = false;
  while (open.length > 0) {
    const name = open.pop();
    if (node.features.has(name)) continue;
    node.features.add(name);
    changed = true;
    if (!Object.hasOwn(node.release.features, name)) {
      if (implicitFeatures(node.release).has(name)) node.activeDependencies.add(name);
      else if (name !== "default") node.unknownFeatures.add(name);
      continue;
    }
    for (const value of node.release.features[name]) {
      const slash = value.indexOf("/");
      if (value.startsWith("dep:")) {
        node.activeDependencies.add(value.slice(4));
      } else if (slash === -1) {
        open.push(value);
      } else {
        const isWeak = value[slash - 1] === "?";
        const dependency = value.slice(0, isWeak ? slash - 1 : slash);
        node.activeDependencies.add(dependency);
        const isOptional = node.release.dependencies.some(
          (dep) => dep.optional && dep.localName === dependency,
        );
        if (!isWeak && isOptional && Object.hasOwn(node.release.features, dependency)) {
          open.push(dependency);
        }
        if (!node.dependencyFeatures.has(dependency)) {
          node.dependencyFeatures.set(dependency, new Set());
        }
        node.dependencyFeatures.get(dependency).add(value.slice(slash + 1));
      }
    }
  }
  return changed;
}

/**
 * Follows all requirements as far as the loaded data allows.
 *
 * Whether two requirements can share a version is only known once both have been
 * seen, so each walk uses the requirements collected by the previous one. The
 * result is final when nothing is missing and `requirements` no longer changes.
 *
 * @param {Array<{ name: string, versionSpec?: string|null, features?: string[], defaultFeatures?: boolean }>} roots
 * @param {Map<string, CrateRecord|null>} crates - loaded crates by normalised name; null when not found
 * @param {Map<string, Set<string>>} previousRequirements - `requirements` of the previous walk
 * @returns {{
 *   nodes: Map<string, { key: string, version: string, direct: boolean, unknownFeatures: Set<string>, needs: Set<string> }>,
 *   problems: Map<string, { key: string, name: string, requirement: string, kind: 'missing'|'no-match', direct: boolean }>,
 *   missingCrates: Map<string, string>,
 *   requirements: Map<string, Set<string>>
 * }}
 */
export function walkCrates(roots, crates, previousRequirements) {
  const nodes = new Map();
  const problems = new Map();
  const missingCrates = new Map();
  const requirements = new Map();
  const sharedVersions = new Map();
  const queue = [];

  /** Records a requirement that leads nowhere. */
  const addProblem = (id, problem) => {
    const known = problems.get(id);
    problems.set(id, { ...problem, direct: problem.direct || Boolean(known?.direct) });
  };

  /** Lists the versions that suit everything the previous walk asked of a range. */
  const versionsSharedBy = (crate, rangeKey) => {
    if (!sharedVersions.has(rangeKey)) {
      const sets = [...(previousRequirements.get(rangeKey) ?? [])].map((requirement) =>
        acceptedVersions(crate, requirement),
      );
      const versions = crate.versions.filter((version) => sets.every((set) => set.has(version)));
      sharedVersions.set(rangeKey, versions);
    }
    return sharedVersions.get(rangeKey);
  };

  /**
   * Follows one requirement to a crate version and switches on what it asks for.
   * Returns the id of the node or problem it leads to, null while the crate is missing.
   */
  const follow = (name, versionSpec, features, defaultFeatures, direct) => {
    const key = normalizeCrateName(name);
    const crate = crates.get(key);
    if (crate === undefined) {
      missingCrates.set(key, name);
      return null;
    }
    const requirement = (versionSpec ?? "").trim() || "*";
    if (crate === null) {
      addProblem(key, { key, name, requirement, kind: "missing", direct });
      return key;
    }

    let best = newestAccepted(crate, [requirement]);
    if (best === undefined) {
      const problem = { key, name: crate.name, requirement, kind: "no-match", direct };
      const problemId = `${key}@${requirement}`;
      addProblem(problemId, problem);
      return problemId;
    }

    // Like Cargo, step back to an older version when the newest dropped a feature.
    const needs = [requirement];
    const release = crate.releases.get(best);
    const absent = features.filter((feature) => !hasFeature(release, feature));
    if (absent.length > 0) {
      const wanted = [requirement, ...absent.map((feature) => FEATURE_PREFIX + feature)];
      const older = newestAccepted(crate, wanted);
      if (older !== undefined) {
        best = older;
        needs.push(...wanted.slice(1));
      }
    }

    const rangeKey = `${key}@${compatibilityRange(best)}`;
    if (!requirements.has(rangeKey)) requirements.set(rangeKey, new Set());
    for (const need of needs) requirements.get(rangeKey).add(need);
    const version = newestAccepted(crate, needs, versionsSharedBy(crate, rangeKey)) ?? best;

    const id = `${key}@${version}`;
    let node = nodes.get(id);
    let changed = false;
    if (!node) {
      node = {
        key,
        version,
        direct: false,
        queued: false,
        release: crate.releases.get(version),
        features: new Set(),
        unknownFeatures: new Set(),
        activeDependencies: new Set(),
        dependencyFeatures: new Map(),
        needs: new Set(),
      };
      nodes.set(id, node);
      changed = true;
    }
    node.direct ||= direct;
    if (defaultFeatures) changed = enableFeature(node, "default") || changed;
    for (const feature of features) changed = enableFeature(node, feature) || changed;
    if (changed && !node.queued) {
      node.queued = true;
      queue.push(node);
    }
    return id;
  };

  for (const root of roots) {
    follow(root.name, root.versionSpec, root.features ?? [], root.defaultFeatures !== false, true);
  }

  for (let next = 0; next < queue.length; next++) {
    const node = queue[next];
    node.queued = false;
    for (const dependency of node.release.dependencies) {
      const { name, localName, requirement, optional, features, defaultFeatures } = dependency;
      if (dependency.kind === "dev") continue;
      if (optional && !node.activeDependencies.has(localName)) continue;
      const extra = node.dependencyFeatures.get(localName) ?? [];
      const id = follow(name, requirement, [...features, ...extra], defaultFeatures, false);
      if (id !== null) node.needs.add(id);
    }
  }

  return { nodes, problems, missingCrates, requirements };
}

/**
 * Finds crates listed in two versions that Cargo would have to merge into one, which
 * means their requirements contradict each other.
 * @param {Map<string, { key: string, version: string }>} nodes
 * @returns {Array<{ key: string, versions: string[] }>}
 */
export function findConflicts(nodes) {
  const ranges = new Map();
  for (const { key, version } of nodes.values()) {
    const rangeKey = `${key}@${compatibilityRange(version)}`;
    if (!ranges.has(rangeKey)) ranges.set(rangeKey, { key, versions: [] });
    ranges.get(rangeKey).versions.push(version);
  }
  return [...ranges.values()].filter(({ versions }) => versions.length > 1);
}

/**
 * Tells whether two walks collected the same requirements.
 * @param {Map<string, Set<string>>} a
 * @param {Map<string, Set<string>>} b
 * @returns {boolean}
 */
export function sameRequirements(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, values] of a) {
    const others = b.get(key);
    if (!others || others.size !== values.size) return false;
    for (const value of values) if (!others.has(value)) return false;
  }
  return true;
}
