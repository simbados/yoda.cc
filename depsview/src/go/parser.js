/**
 * Reads the Go module files of a local project. Node.js only.
 */

import { parseFirstFile, readLocalFile } from "../localFiles.js";
import { GO_FILENAMES } from "../ecosystems.js";
import { readGoFile } from "./moduleFilter.js";
import { parseGoMod, parseGoModReplaces } from "./parserCore.js";

/**
 * Reads the go.sum or, without one, the go.mod. Replaced modules are always taken from go.mod.
 * @param {string} projectPath - absolute path to the Go project root
 * @returns {object} see readGoFile
 * @throws {Error} when there is no readable dependency file
 */
export function parseDependencyFile(projectPath) {
  const result = parseFirstFile(projectPath, "Go", GO_FILENAMES, readGoFile);
  if (result.source === "go.mod") return result;
  try {
    const { dangerousDeps } = parseGoModReplaces(readLocalFile(projectPath, "go.mod"));
    return { ...result, dangerousDeps };
  } catch {
    return result;
  }
}

/**
 * Reads the names of the direct modules from go.mod.
 * @param {string} dirPath
 * @returns {Set<string>} lowercase module paths, empty when there is no readable go.mod
 */
export function readDirectNamesFromGoMod(dirPath) {
  try {
    const deps = parseGoMod(readLocalFile(dirPath, "go.mod"));
    return new Set(deps.filter((d) => !d.indirect).map((d) => d.name.toLowerCase()));
  } catch {
    return new Set();
  }
}
