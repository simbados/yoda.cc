/**
 * Python dependency resolver.
 *
 * Python installs one version of each package, so every rule for a package has to hold at the
 * same time. The rules are only known once the versions are chosen, and the versions depend on
 * the rules. Therefore the resolver walks from the direct dependencies again and again, each
 * time with the rules found in the walk before, until nothing changes. All answers from PyPI
 * are remembered, so later walks are fast.
 *
 * When two rules contradict each other, older versions of the package behind one of them are
 * tried, like uv and pip do. After MAX_RETRIES the contradiction is reported and the rule ignored.
 *
 * Packages from a lock file (with a `version`) are only looked up, not resolved.
 */

import {
  fetchPackageInfo,
  fetchVersionInfo,
  getVersionList,
  getYankedVersions,
  getReleaseDate,
  getReleaseCount,
  getFirstReleaseDate,
  normalizePackageName,
} from "./pypiClient.js";
import { fetchDownloadStats } from "./pypiStatsClient.js";
import {
  combineSpecs,
  compareVersions,
  namesPreRelease,
  parseVersion,
  matchesSpec,
  resolveVersion,
} from "./versionResolver.js";
import { parseRequiresDist } from "./parserCore.js";
import { packageId } from "../util/dependencyPaths.js";
import { Semaphore } from "../util/semaphore.js";

const CONCURRENCY = 48;

/** pypistats.org limits how fast one address may ask. */
const STATS_CONCURRENCY = 5;

/** How many older versions are tried to solve contradictions. */
const MAX_RETRIES = 60;

/** Walks after which the result is accepted even when it still changes. */
const MAX_WALKS = 400;

/** Marks rules that come from the project itself. */
const PROJECT = "";

/**
 * Builds a result for a package that could not be looked up.
 * @param {string} name
 * @param {string} version - shown instead of a version, e.g. "not found"
 * @param {string} error
 * @param {number} [releaseCount]
 * @returns {object}
 */
function errorResult(name, version, error, releaseCount = 0) {
  return {
    name,
    version,
    releaseDate: "unknown",
    firstReleaseDate: "unknown",
    releaseCount,
    link: `https://pypi.org/project/${encodeURIComponent(name)}/`,
    error,
  };
}

/**
 * Builds the result of a package that was found.
 * @param {string} name
 * @param {string} version
 * @param {object} data - PyPI JSON of the package
 * @returns {object}
 */
function foundResult(name, version, data) {
  return {
    name,
    version,
    releaseDate: getReleaseDate(data, version),
    firstReleaseDate: getFirstReleaseDate(data),
    releaseCount: getReleaseCount(data),
    link: `https://pypi.org/project/${encodeURIComponent(name)}/`,
  };
}

/**
 * Chooses the version of a package. The project's own rules always count. Rules of other
 * packages are ignored one by one when no version satisfies all of them.
 *
 * Rules whose marker does not apply only count when there are no others.
 *
 * @param {Array<{ by: string, spec: string|null, inactive?: boolean }>} rules
 * @param {(spec: string|null) => string|null} pick - best version for a specifier
 * @returns {{ version: string|null, spec: string|null }}
 */
function chooseVersion(rules, pick) {
  const active = rules.filter((rule) => !rule.inactive);
  if (active.length === 0) {
    const specs = rules.map((rule) => rule.spec);
    const spec = specs.includes(null) ? null : specs.join("||");
    return { version: pick(spec) ?? pick(null), spec };
  }
  const all = combineSpecs(active.map((rule) => rule.spec));
  const best = pick(all);
  if (best !== null) return { version: best, spec: all };

  const own = combineSpecs(active.filter((r) => r.by === PROJECT).map((r) => r.spec));
  let spec = own;
  let version = pick(own);
  if (version === null) return { version, spec };
  for (const rule of active.filter((r) => r.by !== PROJECT)) {
    const stricter = combineSpecs([spec, rule.spec]);
    const next = pick(stricter);
    if (next !== null) [spec, version] = [stricter, next];
  }
  return { version, spec };
}

/**
 * Resolves packages from their version rules.
 * @param {Array<{ name: string, versionSpec: string|null, extras?: string[], inactive?: boolean }>} directDeps
 * @param {Set<string>} heldBack - normalised names that must not be looked up
 * @param {Semaphore} semaphore - limits requests at the same time
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<Map<string, object>>} normalised name → result
 */
async function resolveRules(directDeps, heldBack, semaphore, onProgress) {
  let isDone = false;
  /** Runs a request when there is room for it, unless the result is already complete. */
  const limited = async (request) => {
    await semaphore.acquire();
    try {
      return isDone ? null : await request();
    } finally {
      semaphore.release();
    }
  };

  /** @type {Map<string, Promise<object>>} normalised name → what PyPI says about it */
  const packages = new Map();
  /**
   * Loads a package once. Failures are part of the answer. What its latest version needs is
   * requested as soon as it arrives, so that the walk does not wait for one level after the
   * other. Another version may be chosen later, so a few packages are requested in vain, but
   * not when the rule known so far already forbids the latest version.
   */
  const loadPackage = (key, { name, versionSpec, extras = [] }) => {
    if (!packages.has(key)) {
      const load = async () => {
        try {
          const data = await limited(() => fetchPackageInfo(name));
          if (!data) return { failure: ["not found", "Package not found on PyPI"] };
          if (!versionSpec || matchesSpec(data.info.version, versionSpec)) {
            loadAhead(data.info.requires_dist ?? [], new Set(extras));
          }
          return { data, versions: getVersionList(data), yanked: getYankedVersions(data) };
        } catch (err) {
          return { failure: ["error", err.message] };
        }
      };
      packages.set(key, load());
    }
    return packages.get(key);
  };

  /** Requests the packages that some requirements name, unless they must not be looked up. */
  const loadAhead = (requirements, extras) => {
    if (isDone) return;
    for (const text of requirements) {
      const dep = parseRequiresDist(text, extras);
      const key = dep && normalizePackageName(dep.name);
      if (key && !heldBack.has(key)) loadPackage(key, dep);
    }
  };

  /** @type {Map<string, Promise<string[]>>} package id → its requirements as text */
  const requirementLists = new Map();
  /** Loads the requirements of one version once. */
  const loadRequirements = (key, version, data) => {
    const id = packageId(key, version);
    if (!requirementLists.has(id)) {
      const load = async () => {
        if (version === data.info.version) return data.info.requires_dist ?? [];
        const versionData = await limited(() => fetchVersionInfo(key, version));
        if (!versionData) {
          onProgress?.(
            `  [warn] PyPI does not say what ${key} ${version} needs, so packages may be missing.`,
          );
        }
        return versionData?.info?.requires_dist ?? [];
      };
      requirementLists.set(id, load());
    }
    return requirementLists.get(id);
  };

  /** @type {Map<string, Map<string, string>>} normalised name → versions not to use → the contradiction they led to */
  const excluded = new Map();
  /** @type {Set<string>} contradictions that could not be solved, as "package|by" */
  const accepted = new Set();
  /** @type {Set<string>} packages announced in the progress log */
  const announced = new Set();

  /** Finds the best version of a loaded package for a specifier. */
  const pickFrom = (key, { versions, yanked }, rules) => {
    const known = new Map();
    const allowPre = rules.some((rule) => rule.by === PROJECT && namesPreRelease(rule.spec));
    return (spec) => {
      if (!known.has(spec)) {
        const options = { yanked, excluded: new Set(excluded.get(key)?.keys()), allowPre };
        known.set(spec, resolveVersion(spec, versions, options).version);
      }
      return known.get(spec);
    };
  };

  /**
   * Walks through all packages once.
   * @param {Map<string, object>} previous - packages with their rules from the walk before
   * @returns {Promise<Map<string, object>>} packages with rules, choice and needs
   */
  async function walk(previous) {
    const found = new Map();
    /** Notes a rule, and returns the package when there is something new to follow. */
    const addRule = (by, dep) => {
      const key = normalizePackageName(dep.name);
      const isNew = !found.has(key);
      if (isNew) found.set(key, { key, name: dep.name, rules: new Map(), extras: new Set(), needs: new Set() });
      const entry = found.get(key);
      const rule = { by, spec: dep.versionSpec, ...(dep.inactive && { inactive: true }) };
      entry.rules.set(JSON.stringify(rule), rule);
      const newExtras = (dep.extras ?? []).filter((extra) => !entry.extras.has(extra));
      for (const extra of newExtras) entry.extras.add(extra);
      return isNew || newExtras.length > 0 ? entry : null;
    };

    let layer = new Set(directDeps.map((dep) => addRule(PROJECT, dep)).filter(Boolean));
    while (layer.size > 0) {
      const steps = await Promise.all(
        [...layer].map(async (entry) => {
          const info = await loadPackage(entry.key, {
            name: entry.name,
            versionSpec: combineSpecs([...entry.rules.values()].map((rule) => rule.spec)),
            extras: [...entry.extras],
          });
          if (info.failure) return { entry, info };
          const rules = [...(previous.get(entry.key) ?? entry).rules.values()];
          // What a package for old Pythons needs is only for old Pythons, too.
          entry.isInactive = rules.every((rule) => rule.inactive);
          const counted = rules.filter((rule) => !accepted.has(`${entry.key}|${rule.by}`));
          const choice = chooseVersion(
            counted.length > 0 ? counted : rules,
            pickFrom(entry.key, info, rules),
          );
          if (choice.version === null || choice.version === "unknown") return { entry, info, choice };
          try {
            const texts = await loadRequirements(entry.key, choice.version, info.data);
            return { entry, info, choice, texts };
          } catch (err) {
            return { entry, info: { failure: ["error", err.message] } };
          }
        }),
      );
      layer = new Set();
      for (const { entry, info, choice, texts = [] } of steps) {
        Object.assign(entry, { info, choice });
        if (choice?.version && !announced.has(entry.key)) {
          announced.add(entry.key);
          onProgress?.(`  ${info.data?.info.name ?? entry.name} ${choice.version}`);
        }
        for (const text of texts) {
          const dep = parseRequiresDist(text, entry.extras);
          if (!dep || heldBack.has(normalizePackageName(dep.name))) continue;
          entry.needs.add(normalizePackageName(dep.name));
          const next = addRule(entry.key, entry.isInactive ? { ...dep, inactive: true } : dep);
          if (next) layer.add(next);
        }
      }
    }
    return found;
  }

  /** Writes down all rules of a walk, to tell whether something changed. */
  const describe = (walked) =>
    JSON.stringify([...walked].map(([key, { rules }]) => [key, [...rules.keys()].sort()]).sort());

  /** Tells whether an older version of a package is left that the project's own rules allow. */
  const hasOlder = ({ key, rules, info, choice }) => {
    const ownRules = [...rules.values()].filter((r) => r.by === PROJECT && !r.inactive);
    const options = {
      yanked: info.yanked,
      excluded: new Set([...(excluded.get(key)?.keys() ?? []), choice.version]),
      allowPre: ownRules.some((r) => namesPreRelease(r.spec)),
    };
    const own = combineSpecs(ownRules.map((r) => r.spec));
    return resolveVersion(own, info.versions, options).version !== null;
  };

  /**
   * Finds the rules that the chosen versions do not satisfy.
   * @returns {Array<{ key: string, by: string, spec: string|null }>} those closest to the project first
   */
  const findContradictions = (walked) => {
    const order = new Map([...walked.keys()].map((key, i) => [key, i]));
    return [...walked]
      .filter(([, { choice }]) => choice?.version)
      .flatMap(([key, { rules, choice }]) =>
        [...rules.values()]
          .filter((r) => r.by !== PROJECT && !r.inactive && !accepted.has(`${key}|${r.by}`))
          .filter((r) => r.spec && !matchesSpec(choice.version, r.spec))
          .map((r) => ({ key, by: r.by, spec: r.spec })),
      )
      .sort((a, b) => order.get(a.by) - order.get(b.by));
  };

  /**
   * Tries to solve a contradiction by going back to an older version of the package with the
   * rule, else of a package that needs that one, else of the others with a rule for the same
   * package. When none is left, the contradiction is reported and the rule ignored.
   */
  const solveContradiction = (walked, { key, by, spec }, retries) => {
    const id = `${key}|${by}`;
    const activeSources = (name) =>
      [...(walked.get(name)?.rules.values() ?? [])]
        .filter((r) => !r.inactive && r.by !== PROJECT)
        .map((r) => r.by);
    const candidates = new Set([by]);
    // The set grows while it is read.
    for (const name of candidates) for (const next of activeSources(name)) candidates.add(next);
    for (const start of activeSources(key)) {
      candidates.add(start);
      for (const name of candidates) for (const next of activeSources(name)) candidates.add(next);
    }
    if (retries < MAX_RETRIES) {
      for (const name of candidates) {
        const entry = walked.get(name);
        if (!entry?.choice?.version) continue;
        if (hasOlder(entry)) {
          if (!excluded.has(name)) excluded.set(name, new Map());
          excluded.get(name).set(entry.choice.version, id);
          return;
        }
        // With another version of a package above it, all its versions are worth a try again.
        excluded.delete(name);
      }
    }
    for (const versions of excluded.values()) {
      for (const [version, reason] of versions) if (reason === id) versions.delete(version);
    }
    accepted.add(id);
    onProgress?.(
      `  [warn] ${walked.get(by)?.name ?? by} needs ${key} ${spec}, which contradicts other rules. Using ${key} ${walked.get(key).choice.version}.`,
    );
  };

  let walked = new Map();
  let description = "";
  let retries = 0;
  let isSettled = false;
  /** @type {Set<string>} descriptions seen since the last contradiction */
  let seen = new Set();
  for (let count = 0; count < MAX_WALKS; count++) {
    walked = await walk(walked);
    const nextDescription = describe(walked);
    const isStable = nextDescription === description;
    description = nextDescription;
    // Choices can take turns: A brings in B, whose rule forbids that A. The same state seen
    // again shows it, and then the rule is a contradiction, too.
    const isRepeated = seen.has(description);
    seen.add(description);
    if (!isStable && !isRepeated) continue;
    const [first] = findContradictions(walked);
    if (first) {
      solveContradiction(walked, first, retries);
      retries += 1;
      seen = new Set();
    } else if (isStable) {
      isSettled = true;
      break;
    }
  }
  isDone = true;
  if (!isSettled) {
    onProgress?.("  [warn] The version rules could not be settled. Some versions may be wrong.");
  }

  const directKeys = new Set(directDeps.map((dep) => normalizePackageName(dep.name)));
  const results = new Map();
  for (const [key, { name, info, choice, needs }] of walked) {
    let result;
    if (info.failure) {
      const [version, error] = info.failure;
      onProgress?.(`  [warn] ${error}: ${name}`);
      result = errorResult(name, version, error);
    } else if (choice.version === null) {
      const error = `No version matching "${choice.spec ?? "any version"}" found on PyPI`;
      onProgress?.(`  [warn] ${error}: ${name}`);
      result = errorResult(name, "not found", error, getReleaseCount(info.data));
    } else {
      result = foundResult(info.data.info.name, choice.version, info.data);
    }
    results.set(key, { ...result, direct: directKeys.has(key), needs });
  }
  const idOf = (key) => packageId(results.get(key).name, results.get(key).version);
  return new Map(
    [...results].map(([key, { needs, ...result }]) => [
      key,
      { ...result, dependencies: [...needs].filter((need) => need !== key).map(idOf) },
    ]),
  );
}

/**
 * Looks up one package from a lock file.
 * @param {{ name: string, version: string, direct?: boolean, dependencies?: string[] }} dep
 * @param {Semaphore} semaphore
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<object>} the result, with `direct` and `dependencies` when they are known
 */
async function lookUpLocked(dep, semaphore, onProgress) {
  const { name, version, direct, dependencies } = dep;
  const links = { ...(direct !== undefined && { direct }), ...(dependencies && { dependencies }) };
  await semaphore.acquire();
  try {
    const data = await fetchPackageInfo(name);
    if (!data) return { ...errorResult(name, version, "Package not found on PyPI"), ...links };
    onProgress?.(`  ${name} ${version}`);
    // Old releases can be listed in another spelling, e.g. "1.0-beta" for 1.0b0.
    const parsed = parseVersion(version);
    const published = Array.isArray(data.releases?.[version])
      ? version
      : Object.keys(data.releases ?? {}).find((v) => compareVersions(parseVersion(v), parsed) === 0);
    const result = published
      ? { ...foundResult(name, published, data), version }
      : errorResult(name, version, "Version not found on PyPI", getReleaseCount(data));
    return { ...result, ...links };
  } catch (err) {
    return { ...errorResult(name, version, err.message), ...links };
  } finally {
    semaphore.release();
  }
}

/**
 * Resolves the complete transitive dependency graph of a Python project.
 *
 * @param {Array<{ name: string, versionSpec?: string|null, extras?: string[], inactive?: boolean, version?: string }>} directDeps
 *   packages from a manifest, or locked ones with a `version`
 * @param {{ onProgress?: (msg: string) => void, downloadStats?: boolean, heldBack?: string[] }} [opts]
 * @param {string[]} [opts.heldBack] - names of packages from elsewhere, which are never looked up
 * @param {boolean} [opts.downloadStats=false] - when true, fetches monthly download counts
 *   from pypistats.org after the main resolution pass. Defaults to false to avoid
 *   rate-limit errors when many packages are resolved.
 * @returns {Promise<Map<string, { name: string, version: string, releaseDate: string, releaseCount: number, downloadsLastMonth: number|null, direct?: boolean, dependencies?: string[], error?: string }>>}
 *   `dependencies` holds package ids, see util/dependencyPaths.js
 */
async function resolveDependencies(directDeps, opts = {}) {
  const { onProgress, downloadStats = false, heldBack = [] } = opts;
  const heldBackNames = new Set(heldBack.map(normalizePackageName));
  const semaphore = new Semaphore(CONCURRENCY);
  const locked = directDeps.filter((dep) => dep.version);
  const [resolved, lookedUp] = await Promise.all([
    resolveRules(
      directDeps.filter((dep) => !dep.version),
      heldBackNames,
      semaphore,
      onProgress,
    ),
    Promise.all(locked.map((dep) => lookUpLocked(dep, semaphore, onProgress))),
  ]);

  // Files in different folders can lead to the same version, which is listed once.
  const keyOf = ({ name, version }) => packageId(normalizePackageName(name), version);
  const rows = new Map(resolved);
  const shownIds = new Map([...resolved.values()].map((r) => [keyOf(r), packageId(r.name, r.version)]));
  const twins = new Map();
  for (const result of lookedUp) {
    const key = keyOf(result);
    if (!shownIds.has(key)) {
      rows.set(key, result);
      shownIds.set(key, packageId(result.name, result.version));
    } else twins.set(shownIds.get(key), result);
  }
  // Files can spell a name differently, but links must use the name in the list.
  const lockedIds = new Map(
    lookedUp.map((r) => [packageId(r.name, r.version), shownIds.get(keyOf(r))]),
  );
  const results = new Map(
    [...rows].map(([key, r]) => {
      if (!r.dependencies) return [key, r];
      const twin = twins.get(packageId(r.name, r.version));
      const ids = [...r.dependencies, ...(twin?.dependencies ?? [])].map((id) => lockedIds.get(id) ?? id);
      const isDirect = twin?.direct ? { direct: true } : {};
      return [key, { ...r, ...isDirect, dependencies: [...new Set(ids)] }];
    }),
  );

  if (downloadStats) {
    onProgress?.("\nFetching download statistics...");
  }
  // pypistats.org is only asked when the caller opts in. It runs after resolution, so the
  // requests do not compete with it.
  const statsSemaphore = new Semaphore(STATS_CONCURRENCY);
  const entries = await Promise.all(
    [...results].map(async ([key, result]) => {
      if (!downloadStats || result.error) return [key, { ...result, downloadsLastMonth: null }];
      await statsSemaphore.acquire();
      try {
        const stats = await fetchDownloadStats(result.name);
        return [key, { ...result, downloadsLastMonth: stats?.lastMonth ?? null }];
      } finally {
        statsSemaphore.release();
      }
    }),
  );
  return new Map(entries);
}

export { resolveDependencies };
