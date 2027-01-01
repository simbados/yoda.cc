/**
 * Multi-ecosystem orchestrator.
 *
 * Given a project (local path or parsed GitHub reference) and a set of
 * requested ecosystems, runs the parse + resolve pipeline for each ecosystem
 * in parallel and returns one "section" object per ecosystem.
 *
 * Each section is fully self-describing — its source filename, parsed deps,
 * resolved results map, direct-name set, and any informational note all live
 * together so the formatter and report generator can render the section in
 * isolation without having to consult global state.
 *
 * Errors are isolated per ecosystem: a malformed go.mod will surface as an
 * `error` field on the Go section but will not prevent the npm or Python
 * sections from resolving and rendering.
 */

import * as npm from "./npm/parser.js";
import { NPM_LOCK_FILENAMES } from "./ecosystems.js";
import { resolveDependencies as resolveNpm } from "./npm/depResolver.js";
import * as python from "./python/parser.js";
import { resolveDependencies as resolvePython } from "./python/depResolver.js";
import * as go from "./go/parser.js";
import { resolveDependencies as resolveGo } from "./go/depResolver.js";
import * as rust from "./rust/parser.js";
import { resolveDependencies as resolveRust } from "./rust/depResolver.js";
import { directCrateNames, parseCargoToml } from "./rust/parserCore.js";
import {
  parseGithubNpmDependencies,
  parseGithubGoDependencies,
  parseGithubRustDependencies,
  parseGithubDependencies,
} from "./github/parser.js";
import { fetchFileContent } from "./github/client.js";
import { comparableName } from "./util/summary.js";

/** How each ecosystem reads a local folder or GitHub repository and looks packages up. */
const PIPELINES = {
  npm: {
    parseLocal: npm.parseDependencyFile,
    parseGithub: parseGithubNpmDependencies,
    resolve: resolveNpm,
  },
  python: {
    parseLocal: python.parseDependencyFile,
    parseGithub: parseGithubDependencies,
    resolve: resolvePython,
  },
  go: {
    parseLocal: go.parseDependencyFile,
    parseGithub: parseGithubGoDependencies,
    resolve: resolveGo,
  },
  rust: {
    parseLocal: rust.parseDependencyFile,
    parseGithub: parseGithubRustDependencies,
    resolve: resolveRust,
  },
};

/**
 * Reads the names of the direct crates from the Cargo.toml of a GitHub repository,
 * because a Cargo.lock does not mark them.
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @returns {Promise<string[]>} empty when there is no readable Cargo.toml
 */
async function readDirectRustNamesFromGithub({ owner, repo, ref, subpath }) {
  const filePath = subpath ? `${subpath}/Cargo.toml` : "Cargo.toml";
  const content = await fetchFileContent(owner, repo, filePath, ref);
  if (!content) return [];
  try {
    return directCrateNames(parseCargoToml(content));
  } catch {
    return [];
  }
}

/**
 * Reads the dependencies of one ecosystem.
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {object} ctx - { isGithub, githubRef, absolutePath }, or { isPackage, packageDep }
 *   for a package search
 * @param {boolean} includeTests
 * @returns {Promise<object>} see parsePastedDependencies in pastedDepsParser.js
 */
async function parseSection(ecosystem, ctx, includeTests) {
  if (ctx.isPackage) {
    const { name, version, extras } = ctx.packageDep;
    const dep =
      ecosystem === "go"
        ? { name, version }
        : { name, versionSpec: version, ...(extras && { extras }) };
    return { deps: [dep], source: "package search" };
  }
  const { parseLocal, parseGithub } = PIPELINES[ecosystem];
  return ctx.isGithub
    ? parseGithub(ctx.githubRef, { includeTests })
    : parseLocal(ctx.absolutePath, { includeTests });
}

/**
 * Returns the names of the direct dependencies. Lock files that do not mark them need a
 * look at the project file next to them.
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {Array<object>} deps - parsed dependencies
 * @param {string} source - dependency file name returned by the parser
 * @param {object} ctx - see parseSection
 * @param {boolean} includeTests
 * @returns {Promise<Iterable<string>>} empty when unknown
 */
async function readDirectNames(ecosystem, deps, source, ctx, includeTests) {
  const { isGithub, githubRef, absolutePath } = ctx;
  if (NPM_LOCK_FILENAMES.has(source)) {
    return isGithub ? [] : npm.readDirectNamesFromPackageJson(absolutePath, includeTests);
  }
  if (source === "Cargo.lock") {
    return isGithub
      ? readDirectRustNamesFromGithub(githubRef)
      : rust.readDirectNamesFromCargoToml(absolutePath, includeTests);
  }
  if (source === "go.sum") {
    if (!isGithub) return go.readDirectNamesFromGoMod(absolutePath);
    // Unmarked when there is no readable go.mod next to it.
    return deps.filter((d) => d.indirect === false).map((d) => d.name);
  }
  if (ecosystem === "go") return deps.filter((d) => !d.indirect).map((d) => d.name);
  // Locked Python packages say themselves whether they are direct, if the file tells.
  if (ecosystem === "python") {
    return deps.filter((d) => !d.version || d.direct).map((d) => d.name);
  }
  return deps.map((d) => d.name);
}

/**
 * Reads and looks up the dependencies of one ecosystem. Errors are returned in the
 * section, so that the other ecosystems can continue.
 *
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {object} ctx - see parseSection
 * @param {object} opts - { includeTests, downloadStats, onProgress, onWarning }
 * @returns {Promise<object>} section
 */
async function buildSection(ecosystem, ctx, opts) {
  const { includeTests, downloadStats, onProgress, onWarning } = opts;
  try {
    const {
      deps,
      source,
      note = null,
      warning = null,
      privateCount = 0,
      privatePkgs = [],
      dangerousDeps = [],
    } = await parseSection(ecosystem, ctx, includeTests);

    // The lookup would reveal package names that may be private, so it needs a yes.
    // Without anyone to ask, the answer is no.
    if (warning && !(await onWarning?.(warning))) {
      return { ecosystem, error: "looking up these packages was cancelled", aborted: true };
    }

    const results = await PIPELINES[ecosystem].resolve(deps, {
      onProgress,
      // Python only
      downloadStats,
      heldBack: [...dangerousDeps, ...privatePkgs].map((dep) => dep.name),
      // Go only: go.mod and go.sum already list all modules
      followTransitive: Boolean(ctx.isPackage),
    });
    const directNames = await readDirectNames(ecosystem, deps, source, ctx, includeTests);
    return {
      ecosystem,
      source,
      results,
      directNames: new Set([...directNames].map(comparableName)),
      note,
      privateCount,
      privatePkgs,
      dangerousDeps,
    };
  } catch (err) {
    return { ecosystem, error: err.message };
  }
}

/**
 * Orchestrates parsing + resolution across a set of ecosystems in parallel.
 * @param {object} ctx
 * @param {boolean}     ctx.isGithub
 * @param {object|null} ctx.githubRef
 * @param {string|null} ctx.absolutePath
 * @param {object} opts
 * @param {Set<'npm'|'python'|'go'|'rust'>} opts.ecosystems
 * @param {boolean}                  opts.includeTests
 * @param {boolean}                  opts.downloadStats
 * @param {function}                 [opts.onProgress]
 * @returns {Promise<Map<'npm'|'python'|'go'|'rust', object>>} sections
 */
async function orchestrate(ctx, opts) {
  const sections = await Promise.all(
    [...opts.ecosystems].map((ecosystem) => buildSection(ecosystem, ctx, opts)),
  );
  return new Map(sections.map((section) => [section.ecosystem, section]));
}

export { orchestrate };
