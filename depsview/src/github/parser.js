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
import {
  CARGO_FILENAMES,
  GO_FILENAMES,
  MANIFEST_OF_LOCK,
  NPM_FILENAMES,
  PYTHON_FILENAMES,
  PYTHON_LOCK_FILENAMES,
} from "../ecosystems.js";
import { readNpmFile } from "../npm/lockRegistry.js";
import { readPythonFile, readPythonLock } from "../python/lockParser.js";
import {
  guessSources,
  indexSource,
  settleSources,
  readRequirements,
  readRequirementsLines,
  sourcesOf,
  withPrivacyNote,
} from "../python/parserCore.js";
import { isTestDirectory, isTestRequirementsFile } from "../python/testFilter.js";
import { readGoFile } from "../go/moduleFilter.js";
import { parseUsedModules } from "../go/parserCore.js";
import { readCargoFile } from "../rust/crateFilter.js";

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
    if (kind === "index") {
      sources.push(...indexSource(value));
      continue;
    }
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
 * Lists the folder that was asked for.
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @returns {Promise<Array<{ name: string, type: string, path: string }>>}
 * @throws {Error} when it does not exist
 */
async function listRoot({ owner, repo, ref, subpath }) {
  const listing = await listDirectory(owner, repo, subpath, ref);
  if (listing) return listing;
  throw new Error(`Directory not found: ${subpath || "/"} in ${owner}/${repo} at ref "${ref}"`);
}

/**
 * Fetches the first of the wanted files that a folder has. Other folders are not searched.
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @param {string} label - ecosystem name for error messages, e.g. "Rust"
 * @param {string[]} wanted - filenames in order of preference
 * @returns {Promise<{ filename: string, content: string, fileNames: Set<string> }>}
 *   `fileNames` are all files of the folder
 * @throws {Error} when there is none, or when it cannot be fetched
 */
async function fetchFirstFile(githubRef, label, wanted) {
  const { owner, repo, ref, subpath } = githubRef;
  const listing = await listRoot(githubRef);
  const fileNames = new Set(listing.filter((e) => e.type === "file").map((e) => e.name));
  const filename = wanted.find((name) => fileNames.has(name));
  if (!filename) {
    const location = [owner, repo, subpath].filter(Boolean).join("/");
    throw new Error(
      `No ${label} dependency file found in ${location} (ref: ${ref}). Looked for: ${wanted.join(", ")}`,
    );
  }
  const filePath = resolvePath(subpath, filename);
  const content = await fetchFileContent(owner, repo, filePath, ref);
  if (!content) throw new Error(`Failed to fetch ${filePath} from ${owner}/${repo}`);
  return { filename, content, fileNames };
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
    .filter((entry) => entry.type === "file" && PYTHON_FILENAMES.includes(entry.name))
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

  await listRoot({ owner, repo, ref, subpath });
  const found = await findDepFiles(owner, repo, ref, subpath, 0, includeTests);

  if (found.length === 0) {
    const location = subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`;
    throw new Error(
      `No dependency file found in ${location} (ref: ${ref}, searched ${MAX_DEPTH} levels deep). ` +
        `Looked for: ${PYTHON_FILENAMES.join(", ")}`,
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
    note: withPrivacyNote(notes.join(" "), deps),
    privateCount: privatePkgs.length,
    privatePkgs,
    dangerousDeps,
    source: parts.map(({ filePath }) => filePath).join(", "),
  };
}

/**
 * Reads the npm dependencies of a folder in a GitHub repository.
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @param {{ includeTests?: boolean }} [options]
 * @returns {Promise<object>} see readNpmFile
 */
async function parseGithubNpmDependencies(githubRef, { includeTests = false } = {}) {
  const { filename, content } = await fetchFirstFile(githubRef, "npm", NPM_FILENAMES);
  return readNpmFile(filename, content, includeTests);
}

/**
 * Marks which modules of a go.sum are direct and which versions are in use, according to
 * the go.mod next to it.
 * @param {Array<{ name: string, version: string }>} modules - from parseGoSum
 * @param {string} modContent - go.mod content
 * @returns {Array<{ name: string, version: string, indirect: boolean, selected: boolean }>}
 */
function markFromGoMod(modules, modContent) {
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
 * Reads the Go modules of a folder in a GitHub repository. A go.sum does not say which
 * modules are direct, so the go.mod next to it is read as well.
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @returns {Promise<object>} see readGoFile; modules of a go.sum carry `indirect` and
 *   `selected` when the go.mod could be read
 */
async function parseGithubGoDependencies(githubRef) {
  const { filename, content, fileNames } = await fetchFirstFile(githubRef, "Go", GO_FILENAMES);
  if (filename === "go.mod" || !fileNames.has("go.mod")) return readGoFile(filename, content);

  const { owner, repo, ref, subpath } = githubRef;
  const modPath = resolvePath(subpath, "go.mod");
  const modContent = await fetchFileContent(owner, repo, modPath, ref).catch(() => null);
  const result = readGoFile(filename, content, modContent);
  if (modContent) return { ...result, deps: markFromGoMod(result.deps, modContent) };
  const note =
    "The go.mod next to this go.sum could not be read, so direct dependencies are unknown.";
  return { ...result, note: [note, result.note].filter(Boolean).join(" ") };
}

/**
 * Reads the Rust crates of a folder in a GitHub repository. With a Cargo.lock, crates from
 * outside a registry are not reported, because they are only named in Cargo.toml.
 * @param {{ owner: string, repo: string, ref: string, subpath: string }} githubRef
 * @returns {Promise<object>} see readCargoFile
 */
async function parseGithubRustDependencies(githubRef) {
  const { filename, content } = await fetchFirstFile(githubRef, "Rust", CARGO_FILENAMES);
  return readCargoFile(filename, content);
}

export {
  parseGithubDependencies,
  parseGithubNpmDependencies,
  parseGithubGoDependencies,
  parseGithubRustDependencies,
  resolvePath,
};
