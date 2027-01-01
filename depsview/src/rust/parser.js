/**
 * Reads the Cargo files of a local project. Node.js only.
 */

import { parseFirstFile, readLocalFile } from "../localFiles.js";
import { CARGO_FILENAMES } from "../ecosystems.js";
import { readCargoFile } from "./crateFilter.js";
import { directCrateNames, normalizeCrateName, parseCargoToml } from "./parserCore.js";

/**
 * Reads the Cargo.lock or, without one, the Cargo.toml. Dependencies from outside a
 * registry are always taken from Cargo.toml.
 * @param {string} projectPath - absolute path to the Rust project root
 * @param {{ includeTests?: boolean }} [options] - includeTests adds `[dev-dependencies]`;
 *   a Cargo.lock always lists everything
 * @returns {object} see readCargoFile
 * @throws {Error} when there is no readable dependency file
 */
export function parseDependencyFile(projectPath, { includeTests = false } = {}) {
  const result = parseFirstFile(projectPath, "Rust", CARGO_FILENAMES, (filename, content) =>
    readCargoFile(filename, content, includeTests),
  );
  const { dangerousDeps } = readCargoToml(projectPath, includeTests);
  if (result.source === "Cargo.toml") return { ...result, dangerousDeps };
  // The Cargo.lock says itself whether a patch is in use.
  const locked = new Set([...result.deps, ...result.privatePkgs].map((dep) => normalizeCrateName(dep.name)));
  const isLocked = (dep) => dep.isPatched && locked.has(normalizeCrateName(dep.name));
  return { ...result, dangerousDeps: dangerousDeps.filter((dep) => !isLocked(dep)) };
}

/**
 * Reads the names of the direct crates from Cargo.toml.
 * @param {string} dirPath
 * @param {boolean} [includeTests=false] - include `[dev-dependencies]`
 * @returns {Set<string>} normalised names, empty when there is no readable Cargo.toml
 */
export function readDirectNamesFromCargoToml(dirPath, includeTests = false) {
  return new Set(directCrateNames(readCargoToml(dirPath, includeTests)).map(normalizeCrateName));
}

/**
 * Parses the Cargo.toml of a folder.
 * @param {string} dirPath
 * @param {boolean} includeTests
 * @returns {{ deps: object[], dangerousDeps: object[] }} empty lists when it cannot be read
 */
function readCargoToml(dirPath, includeTests) {
  try {
    return parseCargoToml(readLocalFile(dirPath, "Cargo.toml"), includeTests);
  } catch {
    return { deps: [], dangerousDeps: [] };
  }
}
