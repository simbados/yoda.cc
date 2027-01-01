/**
 * Node.js-specific wrapper for Python project dependency parsing.
 * Pure string-parsing functions live in parserCore.js (browser-compatible).
 * This module adds file-system operations: reading local files, resolving -r
 * includes in requirements.txt, and discovering which dep file to parse.
 * File-system imports must not be added to parserCore.js.
 */

import fs from "node:fs";
import path from "node:path";
import { isTestRequirementsFile } from "./testFilter.js";
import { MANIFEST_OF_LOCK, PYTHON_FILENAMES, PYTHON_LOCK_FILENAMES } from "../ecosystems.js";
import { readPythonFile, readPythonLock } from "./lockParser.js";
import {
  mergePythonDeps,
  guessSources,
  settleSources,
  sourcesOf,
  readManifestJson,
  readPipfile,
  readPyprojectToml,
  indexSource,
  readRequirements,
  withPrivacyNote,
  readRequirementsLines,
  readSetupCfg,
} from "./parserCore.js";

/**
 * Recognised plain-text requirements filenames, in parse priority order.
 * `requirements_all.txt` is parsed before `requirements.txt` so that, if it
 * pulls `requirements.txt` in via a `-r` include, the shared `visited` set
 * stops the latter from being parsed a second time as a standalone file.
 */
const REQUIREMENTS_FILES = ["requirements_all.txt", "requirements.txt"];

/**
 * Parses a requirements.txt file into a list of dependencies.
 * Handles inline comments, blank lines, `-r` file includes (recursively),
 * and common flags that should be ignored (`-i`, `--index-url`, `-c`, `-e`, etc.).
 *
 * Security guards on `-r` includes:
 *   - Path traversal: the resolved include path must start with `projectRoot`.
 *     Includes that escape the project directory (e.g. `-r ../../../etc/shadow`)
 *     are silently skipped.
 *   - Circular includes: `visited` tracks every absolute path already parsed in
 *     this chain. A file that has already been visited is silently skipped,
 *     preventing infinite recursion from self-referencing or A→B→A cycles.
 *
 * @param {string} content      - file content string
 * @param {string} filePath     - absolute path to this file (used to resolve `-r` includes)
 * @param {string} projectRoot  - absolute path to the project root; includes that resolve
 *                                outside this directory are skipped
 * @param {Set<string>} visited - absolute paths already parsed in this include chain
 * @param {boolean} includeTests - when false (default), -r includes whose filename contains
 *                                 a test-related keyword are silently skipped
 * @returns {{ deps: Array<{ name: string, versionSpec: string|null }>, dangerousDeps: Array<{ name: string, spec: string, reason: string }> }}
 */
function parseRequirementsTxt(
  content,
  filePath,
  projectRoot,
  visited = new Set(),
  includeTests = false,
) {
  const realRoot = projectRoot
    ? (() => {
        try {
          return fs.realpathSync(projectRoot);
        } catch {
          return path.resolve(projectRoot);
        }
      })()
    : null;
  const realFilePath = (() => {
    try {
      return fs.realpathSync(filePath);
    } catch {
      return path.resolve(filePath);
    }
  })();

  visited.add(realFilePath);
  const deps = [];
  const dangerousDeps = [];
  const sources = [];
  const dir = path.dirname(filePath);

  for (const { kind, value } of readRequirementsLines(content)) {
    if (kind === "index") {
      sources.push(...indexSource(value));
      continue;
    }
    if (kind !== "requirement") {
      const includePath = value;

      // Constraints only matter for the sources they name (see readSourcesOnly).
      if (kind === "constraint" && !includeTests) continue;
      // Skip test requirement includes unless the caller opted in
      if (!includeTests && isTestRequirementsFile(path.basename(includePath))) continue;

      const fullPath = path.resolve(dir, includePath);

      // Security: resolve symlinks so an in-repo symlink cannot escape projectRoot
      let realIncludePath;
      try {
        realIncludePath = fs.realpathSync(fullPath);
      } catch {
        /* missing or unreadable include — skip silently */
        continue;
      }

      // Security: skip includes that escape the project root (path traversal + symlink guard)
      if (
        realRoot &&
        !realIncludePath.startsWith(realRoot + path.sep) &&
        realIncludePath !== realRoot
      )
        continue;

      // Security: skip already-visited files (circular include guard)
      if (visited.has(realIncludePath)) continue;

      try {
        const includeContent = fs.readFileSync(realIncludePath, "utf8");
        const sub = parseRequirementsTxt(
          includeContent,
          fullPath,
          realRoot,
          visited,
          includeTests,
        );
        if (kind === "include") deps.push(...sub.deps);
        dangerousDeps.push(...sub.dangerousDeps);
        sources.push(...sub.sources);
      } catch {
        /* unreadable include — skip silently */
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
 * Parses every plain-text requirements file present in a project directory
 * (`requirements_all.txt` and `requirements.txt`) and merges the results.
 *
 * The two parses share one `visited` set: if `requirements_all.txt` pulls in
 * `requirements.txt` via a `-r` include, the standalone parse of
 * `requirements.txt` is skipped so its packages are not counted twice. Any
 * remaining overlap (the same package listed independently in both files) is
 * collapsed by mergePythonDeps.
 *
 * @param {string} projectPath - absolute path to the Python project root
 * @param {boolean} includeTests - forwarded to parseRequirementsTxt
 * @returns {{ deps: Array<{ name: string, versionSpec: string|null }>, dangerousDeps: Array<{ name: string, spec: string, reason: string }>, source: string }|null}
 *   null when no requirements file is present in the directory
 */
function parseRequirementsFiles(projectPath, includeTests) {
  const visited = new Set();
  const allDeps = [];
  const allDangerousDeps = [];
  const packageSources = [];
  const sources = [];

  for (const file of REQUIREMENTS_FILES) {
    const fullPath = path.join(projectPath, file);
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) continue;
    let realFullPath;
    try {
      realFullPath = fs.realpathSync(fullPath);
    } catch {
      realFullPath = path.resolve(fullPath);
    }
    // Already pulled in via a `-r` include from an earlier requirements file —
    // don't parse it again as a standalone source.
    if (visited.has(realFullPath)) continue;
    try {
      const content = fs.readFileSync(fullPath, "utf8");
      const result = parseRequirementsTxt(
        content,
        fullPath,
        projectPath,
        visited,
        includeTests,
      );
      allDeps.push(...result.deps);
      allDangerousDeps.push(...result.dangerousDeps);
      packageSources.push(...result.sources);
      sources.push(file);
    } catch (err) {
      throw new Error(`Failed to parse ${file}: ${err.message}`);
    }
  }

  if (sources.length === 0) return null;
  return {
    deps: mergePythonDeps(allDeps),
    dangerousDeps: allDangerousDeps,
    sources: packageSources,
    source: sources.join(", "),
  };
}

/**
 * Reads only which packages a file takes from elsewhere. Test files count, too.
 * @param {string} projectPath
 * @param {string} file - one of PYTHON_FILENAMES
 * @returns {Array<{ dangerous: object }|{ privatePkg: object }>} what a damaged file still shows
 */
function readSourcesOnly(projectPath, file) {
  const fullPath = path.join(projectPath, file);
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) return [];
  let content = "";
  try {
    content = fs.readFileSync(fullPath, "utf8");
    if (REQUIREMENTS_FILES.includes(file)) {
      return sourcesOf(parseRequirementsTxt(content, fullPath, projectPath, new Set(), true));
    }
    return sourcesOf(readPythonFile(file, content, { includeTests: true }));
  } catch {
    return guessSources(content);
  }
}

/**
 * Detects and parses the Python dependency file(s) in a given project directory.
 * Priority order: uv.lock → poetry.lock → Pipfile.lock → pyproject.toml → manifest.json →
 * requirements*.txt → setup.cfg → Pipfile.
 * When both `requirements.txt` and `requirements_all.txt` are present, both are
 * parsed and merged into a single dependency list.
 * Returns the parsed dependencies and a label indicating which file(s) were used.
 * @param {string} projectPath - absolute path to the Python project root
 * @param {{ includeTests?: boolean }} [options] - parsing options
 * @param {boolean} [options.includeTests=false] - when true, test/dev dependencies are
 *   included alongside regular production dependencies
 * @returns {{ deps: object[], source: string, note: string|null, privateCount: number, privatePkgs: object[], dangerousDeps: object[] }}
 */
function parseDependencyFile(projectPath, options = {}) {
  const { includeTests = false } = options;

  /**
   * Reads a file of the project.
   * @param {string} file - filename relative to projectPath
   * @returns {string|null} null when it does not exist
   */
  const readFile = (file) => {
    const fullPath = path.join(projectPath, file);
    // Guard against a directory entry matching the filename (e.g. case-insensitive fs)
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) return null;
    return fs.readFileSync(fullPath, "utf8");
  };

  /**
   * Reads and parses a single dependency file if it exists.
   * @param {string} file - filename relative to projectPath
   * @param {(content: string) => object} parse
   * @returns {object|null} null when the file is absent
   */
  const tryFile = (file, parse) => {
    try {
      const content = readFile(file);
      return content === null ? null : { ...parse(content), source: file };
    } catch (err) {
      throw new Error(`Failed to parse ${file}: ${err.message}`);
    }
  };

  const tryLock = (file) =>
    tryFile(file, (content) => {
      const manifest = MANIFEST_OF_LOCK[file] ? readFile(MANIFEST_OF_LOCK[file]) : null;
      return readPythonLock(file, content, { includeTests, manifest });
    });
  const lock = PYTHON_LOCK_FILENAMES.reduce((found, file) => found ?? tryLock(file), null);

  const result =
    lock ??
    tryFile("pyproject.toml", (c) => readPyprojectToml(c, includeTests)) ??
    tryFile("manifest.json", readManifestJson) ??
    parseRequirementsFiles(projectPath, includeTests) ??
    tryFile("setup.cfg", readSetupCfg) ??
    tryFile("Pipfile", (c) => readPipfile(c, includeTests));

  if (result) {
    const { source, note = null } = result;
    // The other files can say that a package does not come from PyPI.
    const sources = PYTHON_FILENAMES.flatMap((file) => readSourcesOnly(projectPath, file));
    const { deps, privatePkgs, dangerousDeps } = settleSources([result, { deps: [], sources }]);
    return { deps, source, note: withPrivacyNote(note, deps), privateCount: privatePkgs.length, privatePkgs, dangerousDeps };
  }

  throw new Error(
    `No dependency file found in ${projectPath}. ` +
      `Looked for: ${PYTHON_FILENAMES.join(", ")}`,
  );
}

export { parseDependencyFile, parseRequirementsFiles };
