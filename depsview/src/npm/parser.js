/**
 * Reads the npm dependency file of a local project. Node.js only.
 */

import { parseFirstFile, readLocalFile } from "../localFiles.js";
import { parsePackageJson } from "./parserCore.js";
import { NPM_FILENAMES } from "../ecosystems.js";
import { readNpmFile } from "./lockRegistry.js";

/**
 * Reads a lock file or, without one, the package.json.
 * @param {string} projectPath - absolute path to the npm project root
 * @param {{ includeTests?: boolean }} [options]
 * @returns {object} see readNpmFile
 * @throws {Error} when there is no readable dependency file
 */
function parseDependencyFile(projectPath, { includeTests = false } = {}) {
  return parseFirstFile(projectPath, "npm", NPM_FILENAMES, (filename, content) =>
    readNpmFile(filename, content, includeTests),
  );
}

/**
 * Reads the names of the direct dependencies from package.json.
 * @param {string} dirPath
 * @param {boolean} includeTests
 * @returns {Set<string>} lowercase names, empty when there is no readable package.json
 */
function readDirectNamesFromPackageJson(dirPath, includeTests) {
  try {
    const { deps, dangerousDeps } = parsePackageJson(readLocalFile(dirPath, "package.json"), includeTests);
    return new Set([...deps, ...dangerousDeps].map((d) => d.name.toLowerCase()));
  } catch {
    return new Set();
  }
}

export { parseDependencyFile, readDirectNamesFromPackageJson };
