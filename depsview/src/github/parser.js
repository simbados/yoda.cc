/**
 * GitHub-aware dependency parser.
 * Given a parsed GitHub reference (owner, repo, ref, subpath), traverses the
 * directory tree up to MAX_DEPTH levels deep, collects every recognised
 * dependency file, fetches and parses each one, then merges the results into a
 * single deduplicated dependency list.
 *
 * When the same package is declared in more than one file its version constraints
 * are joined with a comma so the existing resolveVersion logic handles them as a
 * combined constraint (e.g. ">=2.28" + "<3.0" → ">=2.28,<3.0").
 */

import { listDirectory, fetchFileContent } from "./client.js";
import { parsePackageJson } from "../npm/parserCore.js";
import { NPM_LOCK_FILES, NPM_LOCK_FILENAMES, readLockGraph } from "../npm/lockRegistry.js";
import { MANIFEST_OF_LOCK, PYTHON_FILENAMES, PYTHON_LOCK_FILENAMES } from "../python/filenames.js";
import { readPythonFile, readPythonLock } from "../python/lockParser.js";
import {
  guessSources,
  settleSources,
  readRequirements,
  readRequirementsLines,
  sourcesOf,
} from "../python/parserCore.js";
import { isTestDirectory, isTestRequirementsFile } from "../python/testFilter.js";
import {
  parseGoSum,
  parseGoMod,
  parseGoModReplaces,
  parseUsedModules,
  getGoModNote,
} from "../go/parserCore.js";
import { cargoLockGraph } from "../rust/lockGraph.js";
import { parseCargoLock, parseCargoToml } from "../rust/parserCore.js";
import { partitionNpmPackages } from "../npm/registryFilter.js";
import { partitionGoModules } from "../go/moduleFilter.js";
import { partitionCargoPackages } from "../rust/crateFilter.js";

/** Recognised dependency filenames, checked case-sensitively against the repo listing. */
const DEP_FILENAMES = new Set(PYTHON_FILENAMES);

/**
 * How many directory levels below the starting path to search.
 * 0 = only the given directory, 1 = its immediate subdirectories, 2 = one level
 * further. Depth 2 covers the typical Home Assistant layout where manifest.json
 * lives at custom_components/<integration>/ relative to the repo root.
 */
const MAX_DEPTH = 2;

/**
 * Resolves a relative include path against a base directory path.
 * Handles ".." segments so that "-r ../other.txt" works correctly when the
 * including requirements.txt lives in a subdirectory.
 * @param {string} base     - directory path of the including file (empty = repo root)
 * @param {string} relative - relative path from the -r directive
 * @returns {string} resolved path from the repo root
 */
function resolvePath(base, relative) {
  const parts = base ? base.split("/") : [];
  for (const seg of relative.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Parses a requirements.txt file fetched from GitHub, resolving "-r" includes
 * by fetching the referenced files from the same repository.
 * Mirrors the synchronous parseRequirementsTxt in parser.js but uses async
 * GitHub fetches for included files instead of fs.readFileSync.
 *
 * Security: `visited` is a Set of repo-relative paths already parsed for this file.
 * Any path that has already been visited is silently skipped, which prevents infinite
 * recursion from circular includes and files that multiply requests by repeating them.
 * Unlike the local filesystem variant there is no path-traversal risk because
 * all paths are sent to the GitHub Contents API which only serves files within
 * the repository; they cannot escape repo scope regardless of `..` segments.
 *
 * @param {string} content    - raw file content
 * @param {string} owner      - GitHub user or organisation name
 * @param {string} repo       - repository name
 * @param {string} baseDir    - directory of this file within the repo (empty = root)
 * @param {string} ref        - branch, tag, or commit SHA
 * @param {Set<string>} visited - repo-relative paths already parsed; extended while reading
 * @param {boolean} includeTests - when false (default), skip -r includes whose
 *   filename contains a test-related keyword (e.g. requirements-test.txt)
 * @returns {Promise<{ deps: Array<{ name: string, versionSpec: string|null }>, dangerousDeps: Array<{ name: string, spec: string, reason: string }>, sources: object[] }>}
 *   `sources` are packages from elsewhere in files that are not listed
 */
async function parseRequirementsTxtAsync(
  content,
  owner,
  repo,
  baseDir,
  ref,
  visited = new Set(),
  includeTests = false,
) {
  const deps = [];
  const dangerousDeps = [];
  const sources = [];

  for (const { kind, value } of readRequirementsLines(content)) {
    if (kind !== "requirement") {
      const includePath = value;

      // Skip remote URL includes (e.g. `-r https://…`) — only repo-local paths can be fetched via GitHub
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(includePath)) continue;

      // Constraints and test requirements are only read for the sources they name, unless the
      // caller opted in to tests.
      const isListed =
        kind === "include" && (includeTests || !isTestRequirementsFile(includePath.split("/").at(-1)));

      const fullPath = resolvePath(baseDir, includePath);
      if (!fullPath) continue;

      // Security: skip already-visited paths (circular include guard)
      const visitKey = isListed ? fullPath : `sources of ${fullPath}`;
      if (visited.has(visitKey) || visited.has(fullPath)) continue;
      visited.add(visitKey);

      const includeDir = fullPath.includes("/") ? fullPath.slice(0, fullPath.lastIndexOf("/")) : "";
      let includeContent = null;
      try {
        includeContent = await fetchFileContent(owner, repo, fullPath, ref);
      } catch {
        continue;
      }
      if (includeContent) {
        const sub = await parseRequirementsTxtAsync(
          includeContent,
          owner,
          repo,
          includeDir,
          ref,
          visited,
          includeTests,
        );
        if (isListed) {
          deps.push(...sub.deps);
          dangerousDeps.push(...sub.dangerousDeps);
          sources.push(...sub.sources);
        } else sources.push(...sourcesOf(sub));
      }
      continue;
    }

    const entry = readRequirements([value]);
    deps.push(...entry.deps);
    dangerousDeps.push(...entry.dangerousDeps);
  }

  return { deps, dangerousDeps, sources };
}

/**
 * Recursively lists the given directory and all subdirectories up to maxDepth
 * levels below it. Returns an array of { dirPath, depFiles } objects — one entry
 * for each directory that contains at least one recognised dependency filename.
 * Subdirectory listings at the same level are fetched in parallel.
 * @param {string} owner         - GitHub user or organisation name
 * @param {string} repo          - repository name
 * @param {string} ref           - branch, tag, or commit SHA
 * @param {string} dirPath       - current directory path (empty = repo root)
 * @param {number} depth         - current recursion depth (0 = starting directory)
 * @param {boolean} includeTests - when false (default), directories with test-related
 *   names (e.g. "tests", "e2e") are skipped entirely during traversal
 * @returns {Promise<Array<{ dirPath: string, depFiles: string[] }>>}
 */
async function findDepFiles(owner, repo, ref, dirPath, depth, includeTests = false) {
  const listing = await listDirectory(owner, repo, dirPath, ref);
  if (!listing) return [];

  const depFiles = listing
    .filter((entry) => entry.type === "file" && DEP_FILENAMES.has(entry.name))
    .map((entry) => entry.name);

  const localResult = depFiles.length > 0 ? [{ dirPath, depFiles }] : [];

  if (depth >= MAX_DEPTH) return localResult;

  const subdirs = listing
    .filter((entry) => entry.type === "dir")
    .filter((entry) => includeTests || !isTestDirectory(entry.name));

  const childResults = await Promise.all(
    subdirs.map((subdir) => findDepFiles(owner, repo, ref, subdir.path, depth + 1, includeTests)),
  );

  return [...localResult, ...childResults.flat()];
}

/**
 * Picks the dependency files to read. A lock file replaces the other files in its folder,
 * and a uv.lock also those in the workspace folders it covers.
 * @param {Array<{ dirPath: string, depFiles: string[] }>} found
 * @returns {Array<{ dirPath: string, lock: string|null, others: string[] }>}
 */
function pickPythonFiles(found) {
  return found.map(({ dirPath, depFiles }) => ({
    dirPath,
    lock: PYTHON_LOCK_FILENAMES.find((name) => depFiles.includes(name)) ?? null,
    others: depFiles.filter((name) => !PYTHON_LOCK_FILENAMES.includes(name)),
  }));
}

/**
 * Parses all Python dependency files found within MAX_DEPTH levels of the given
 * directory in a GitHub repository and returns a merged, deduplicated dep list.
 *
 * Steps:
 *   1. Traverse the directory tree up to MAX_DEPTH levels looking for dep files.
 *   2. Read the lock files. Folders they cover need no other file.
 *   3. Read the files of all other folders.
 *   4. Merge all results, combining version constraints for duplicate packages.
 *
 * A damaged file is named in the note, unless nothing else could be read. When a download
 * fails, everything fails, because the result would be incomplete.
 *
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @param {{ includeTests?: boolean }} [options] - parsing options
 * @param {boolean} [options.includeTests=false] - when true, test directories and
 *   test requirement files are included in the scan
 * @returns {Promise<{ deps: object[], source: string, note: string|null, privateCount: number, privatePkgs: object[], dangerousDeps: object[] }>}
 * @throws {Error} when no dep files are found anywhere in the traversed tree
 */
async function parseGithubDependencies({ owner, repo, ref, subpath }, options = {}) {
  const { includeTests = false } = options;

  // Check that the starting directory actually exists before traversing, so we
  // can give a clear "Directory not found" error instead of "no dep files found".
  const rootListing = await listDirectory(owner, repo, subpath, ref);
  if (!rootListing) {
    const dir = subpath || "/";
    throw new Error(`Directory not found: ${dir} in ${owner}/${repo} at ref "${ref}"`);
  }

  const found = await findDepFiles(owner, repo, ref, subpath, 0, includeTests);

  if (found.length === 0) {
    const location = subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`;
    throw new Error(
      `No dependency file found in ${location} (ref: ${ref}, searched ${MAX_DEPTH} levels deep). ` +
        `Looked for: ${[...DEP_FILENAMES].join(", ")}`,
    );
  }

  const failures = [];
  /** Fetches and reads one file. Returns null when that fails. */
  const readDepFile = async (dirPath, name, parse) => {
    const filePath = resolvePath(dirPath, name);
    const content = await fetchFileContent(owner, repo, filePath, ref);
    if (content === null) {
      failures.push({ filePath, err: new Error("GitHub returned no content") });
      return null;
    }
    try {
      return { filePath, ...(await parse(content, filePath)) };
    } catch (err) {
      failures.push({ filePath, err, sources: guessSources(content) });
      return null;
    }
  };

  /** Reads one file that is not a lock file. */
  const readManifest = (dirPath, name) =>
    readDepFile(dirPath, name, (content, filePath) => {
      if (!name.startsWith("requirements")) return readPythonFile(name, content, { includeTests });
      const visited = new Set([filePath]);
      return parseRequirementsTxtAsync(content, owner, repo, dirPath, ref, visited, includeTests);
    });

  const folders = pickPythonFiles(found);
  const locks = await Promise.all(
    folders
      .filter(({ lock }) => lock)
      .map(async ({ dirPath, lock, others }) => {
        const manifestName = MANIFEST_OF_LOCK[lock];
        const manifest = others.includes(manifestName)
          ? await fetchFileContent(owner, repo, resolvePath(dirPath, manifestName), ref)
          : null;
        const result = await readDepFile(dirPath, lock, (content) =>
          readPythonLock(lock, content, { includeTests, manifest }),
        );
        return result && { ...result, dirPath };
      }),
  );
  const readLocks = locks.filter(Boolean);
  const covered = new Set(
    readLocks.flatMap(({ dirPath, coveredFolders = [] }) => [
      dirPath,
      ...coveredFolders.map((folder) => resolvePath(dirPath, folder)),
    ]),
  );
  const manifests = await Promise.all(
    folders
      .filter(({ dirPath }) => !covered.has(dirPath))
      .flatMap(({ dirPath, others }) => others.map((name) => readManifest(dirPath, name))),
  );

  const parts = [...readLocks, ...manifests.filter(Boolean)];
  // Files next to a lock file are not listed, but can name sources for other folders.
  const extra =
    folders.length > 1
      ? await Promise.all(
          folders
            .filter(({ dirPath }) => covered.has(dirPath))
            .flatMap(({ dirPath, others }) => others.map((name) => readManifest(dirPath, name))),
        )
      : [];
  const sources = [
    ...extra.filter(Boolean).flatMap(sourcesOf),
    ...failures.flatMap((failure) => failure.sources ?? []),
  ];
  if (parts.length === 0 && failures.length > 0) {
    throw new Error(`Failed to parse ${failures[0].filePath}: ${failures[0].err.message}`);
  }
  const { deps, dangerousDeps, privatePkgs } = settleSources([...parts, { deps: [], sources }]);
  const notes = [
    failures.length > 0 && `Could not read ${failures.map((f) => f.filePath).join(", ")}.`,
    ...parts.map(({ filePath, note }) => note && (parts.length > 1 ? `${filePath}: ${note}` : note)),
  ].filter(Boolean);
  return {
    deps,
    note: notes.length > 0 ? notes.join(" ") : null,
    privateCount: privatePkgs.length,
    privatePkgs,
    dangerousDeps,
    source: parts.map(({ filePath }) => filePath).join(", "),
  };
}

/**
 * Parses npm dependencies from a GitHub repository.
 * Checks the starting directory for each registered lock file in priority order
 * (defined by NPM_LOCK_FILES), then falls back to package.json. No directory
 * traversal is performed; pass a subpath to point at a nested package root.
 *
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @param {{ includeTests?: boolean }} [options]
 * @returns {Promise<{ deps: Array<{ name: string, version?: string, versionSpec?: string|null }>, source: string }>}
 */
async function parseGithubNpmDependencies({ owner, repo, ref, subpath }, options = {}) {
  const { includeTests = false } = options;

  const listing = await listDirectory(owner, repo, subpath, ref);
  if (!listing) {
    const dir = subpath || "/";
    throw new Error(`Directory not found: ${dir} in ${owner}/${repo} at ref "${ref}"`);
  }

  const fileNames = new Set(listing.filter((e) => e.type === "file").map((e) => e.name));

  const lockEntry = NPM_LOCK_FILES.find((e) => fileNames.has(e.filename));
  const preferred = lockEntry
    ? lockEntry.filename
    : fileNames.has("package.json")
      ? "package.json"
      : null;

  if (!preferred) {
    const location = subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`;
    throw new Error(
      `No npm dependency file found in ${location} (ref: ${ref}). Looked for: ${[...NPM_LOCK_FILENAMES].join(", ")}, package.json`,
    );
  }

  const filePath = subpath ? `${subpath}/${preferred}` : preferred;
  const content = await fetchFileContent(owner, repo, filePath, ref);
  if (!content) {
    throw new Error(`Failed to fetch ${filePath} from ${owner}/${repo}`);
  }

  if (lockEntry) {
    const rawDeps = lockEntry.parse(content, includeTests);
    const note = lockEntry.getNote(content);
    const warning = lockEntry.getWarning(content, includeTests);
    const dangerousDeps = lockEntry.getDangerousDeps
      ? lockEntry.getDangerousDeps(content, includeTests)
      : [];
    const { publicPkgs, privateCount, privatePkgs } = partitionNpmPackages(rawDeps);
    return {
      deps: publicPkgs,
      source: preferred,
      note,
      warning,
      privateCount,
      privatePkgs,
      dangerousDeps,
      graph: readLockGraph(preferred, content, includeTests),
    };
  }

  // package.json fallback: returns { deps, dangerousDeps }
  const { deps, dangerousDeps } = parsePackageJson(content, includeTests);
  return {
    deps,
    source: preferred,
    note: null,
    warning: null,
    privateCount: 0,
    privatePkgs: [],
    dangerousDeps,
  };
}

/**
 * Marks which modules of a go.sum are direct and which versions are in use, according to
 * the go.mod next to it.
 * @param {Array<{ name: string, version: string }>} modules - from parseGoSum
 * @param {string|null} modContent - go.mod content, null when there is none
 * @returns {Array<{ name: string, version: string, indirect?: boolean, selected?: boolean }>}
 *   without the marks when there is no go.mod
 */
function markFromGoMod(modules, modContent) {
  if (!modContent) return modules;
  const listed = new Set(modules.map((m) => `${m.name}@${m.version}`));
  const used = new Map();
  for (const { name, version, indirect } of parseUsedModules(modContent)) {
    // Two modules can be replaced by different versions of the same fork.
    if (!used.has(name)) used.set(name, new Map());
    const versions = used.get(name);
    versions.set(version, !indirect || versions.get(version) === true);
  }
  return modules.map((m) => {
    const versions = used.get(m.name) ?? new Map();
    // A version that go.sum does not list says nothing about which listed one is used.
    const unlisted = [...versions].filter(([version]) => !listed.has(`${m.name}@${version}`));
    const selected = versions.has(m.version) || unlisted.length > 0;
    const isDirect = versions.get(m.version) ?? unlisted.some(([, direct]) => direct);
    return { ...m, indirect: !isDirect, selected };
  });
}

/**
 * Parses Go dependencies from a GitHub repository.
 * Checks the starting directory for go.sum first (preferred, full transitive
 * closure), then falls back to go.mod. No directory traversal is performed;
 * pass a subpath to point at a nested module root.
 *
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @returns {Promise<{ deps: Array<{ name: string, version: string, indirect?: boolean }>, source: string, note: string|null, privateCount: number, privatePkgs: Array, dangerousDeps: Array }>}
 */
async function parseGithubGoDependencies({ owner, repo, ref, subpath }) {
  const listing = await listDirectory(owner, repo, subpath, ref);
  if (!listing) {
    const dir = subpath || "/";
    throw new Error(`Directory not found: ${dir} in ${owner}/${repo} at ref "${ref}"`);
  }

  const fileNames = new Set(listing.filter((e) => e.type === "file").map((e) => e.name));

  const preferred = fileNames.has("go.sum") ? "go.sum" : fileNames.has("go.mod") ? "go.mod" : null;

  if (!preferred) {
    const location = subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`;
    throw new Error(
      `No Go dependency file found in ${location} (ref: ${ref}). Looked for: go.sum, go.mod`,
    );
  }

  const filePath = subpath ? `${subpath}/${preferred}` : preferred;
  const content = await fetchFileContent(owner, repo, filePath, ref);
  if (!content) {
    throw new Error(`Failed to fetch ${filePath} from ${owner}/${repo}`);
  }

  // go.sum does not say which modules are direct; the go.mod next to it does.
  const modPath = subpath ? `${subpath}/go.mod` : "go.mod";
  const modContent =
    preferred === "go.sum" && fileNames.has("go.mod")
      ? await fetchFileContent(owner, repo, modPath, ref).catch(() => null)
      : null;
  const rawDeps =
    preferred === "go.sum" ? markFromGoMod(parseGoSum(content), modContent) : parseGoMod(content);
  const unreadNote =
    fileNames.has("go.mod") && !modContent
      ? "The go.mod next to this go.sum could not be read, so direct dependencies are unknown."
      : null;
  const note = preferred === "go.mod" ? getGoModNote(content) : unreadNote;
  const { publicMods, privateCount, privateMods } = partitionGoModules(rawDeps);
  // Replace directives are only reported when go.mod is the primary source.
  const dangerousDeps = preferred === "go.mod" ? parseGoModReplaces(content).dangerousDeps : [];
  return {
    deps: publicMods,
    source: preferred,
    note,
    privateCount,
    privatePkgs: privateMods,
    dangerousDeps,
  };
}

/**
 * Parses Rust dependencies from a GitHub repository.
 * Checks the starting directory for Cargo.lock first (preferred, full transitive
 * closure with exact versions), then falls back to Cargo.toml. No directory
 * traversal is performed; pass a subpath to point at a nested crate root.
 *
 * When Cargo.lock is the source, `dangerousDeps` is empty because detecting
 * non-registry specs would require a second fetch of Cargo.toml; those specs
 * are only surfaced when Cargo.toml is the primary source (mirrors how Go
 * only reports go.mod `replace` directives when go.mod is primary).
 *
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @returns {Promise<{
 *   deps: Array<{ name: string, version?: string, source?: string|null, versionSpec?: string|null }>,
 *   source: string,
 *   privateCount: number,
 *   privatePkgs: Array<{ name: string, url: string }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>,
 *   graph?: object
 * }>} `graph` (Cargo.lock only) is described in util/dependencyPaths.js
 */
async function parseGithubRustDependencies({ owner, repo, ref, subpath }) {
  const listing = await listDirectory(owner, repo, subpath, ref);
  if (!listing) {
    const dir = subpath || "/";
    throw new Error(`Directory not found: ${dir} in ${owner}/${repo} at ref "${ref}"`);
  }

  const fileNames = new Set(listing.filter((e) => e.type === "file").map((e) => e.name));

  const preferred = fileNames.has("Cargo.lock")
    ? "Cargo.lock"
    : fileNames.has("Cargo.toml")
      ? "Cargo.toml"
      : null;

  if (!preferred) {
    const location = subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`;
    throw new Error(
      `No Rust dependency file found in ${location} (ref: ${ref}). Looked for: Cargo.lock, Cargo.toml`,
    );
  }

  const filePath = subpath ? `${subpath}/${preferred}` : preferred;
  const content = await fetchFileContent(owner, repo, filePath, ref);
  if (!content) {
    throw new Error(`Failed to fetch ${filePath} from ${owner}/${repo}`);
  }

  if (preferred === "Cargo.lock") {
    const packages = parseCargoLock(content);
    const { publicPkgs, privateCount, privatePkgs } = partitionCargoPackages(packages);
    return {
      deps: publicPkgs,
      source: "Cargo.lock",
      privateCount,
      privatePkgs,
      dangerousDeps: [],
      graph: cargoLockGraph(packages),
    };
  }

  const { deps, dangerousDeps } = parseCargoToml(content);
  return { deps, source: "Cargo.toml", privateCount: 0, privatePkgs: [], dangerousDeps };
}

export {
  parseGithubDependencies,
  parseGithubNpmDependencies,
  parseGithubGoDependencies,
  parseGithubRustDependencies,
  resolvePath,
};
