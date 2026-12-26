/**
 * Reads dependency files from a local project folder. Node.js only.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * Reads a file of the project folder.
 * @param {string} projectPath - absolute path
 * @param {string} filename
 * @returns {string|null} null when there is no such file
 */
export function readLocalFile(projectPath, filename) {
  const filePath = path.join(projectPath, filename);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return null;
  return fs.readFileSync(filePath, "utf8");
}

/**
 * Reads and parses the first dependency file that exists.
 * @template T
 * @param {string} projectPath - absolute path
 * @param {string} label - ecosystem name for error messages, e.g. "Rust"
 * @param {string[]} filenames - in order of preference
 * @param {(filename: string, content: string) => T} parse
 * @returns {T}
 * @throws {Error} when no file exists, or when the first one cannot be parsed
 */
export function parseFirstFile(projectPath, label, filenames, parse) {
  for (const filename of filenames) {
    try {
      const content = readLocalFile(projectPath, filename);
      if (content !== null) return parse(filename, content);
    } catch (err) {
      throw new Error(`Failed to parse ${filename}: ${err.message}`);
    }
  }
  throw new Error(
    `No ${label} dependency file found in ${projectPath}. Looked for: ${filenames.join(", ")}`,
  );
}
