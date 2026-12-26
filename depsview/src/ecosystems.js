/**
 * Facts about the supported ecosystems that the CLI, the web page and the outputs share.
 *
 * Browser-safe, and loaded with the web page, so this module has no imports.
 */

/** Ecosystems are always shown in this order. */
export const ECOSYSTEM_ORDER = ["npm", "python", "go", "rust"];

/** Ecosystem → package type in package URLs, which deps.dev lookups use. */
export const PURL_TYPE = { npm: "npm", python: "pypi", go: "golang", rust: "cargo" };

/** npm lock files, in order of preference. */
export const NPM_LOCK_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "bun.lock",
  "yarn.lock",
]);

/** npm dependency files, in order of preference. */
export const NPM_FILENAMES = [...NPM_LOCK_FILENAMES, "package.json"];

/** Go module files, in order of preference. */
export const GO_FILENAMES = ["go.sum", "go.mod"];

/** Cargo files, in order of preference. */
export const CARGO_FILENAMES = ["Cargo.lock", "Cargo.toml"];

/** Python lock files, in order of preference. */
export const PYTHON_LOCK_FILENAMES = ["uv.lock", "poetry.lock", "Pipfile.lock"];

/** Python dependency files. Without a lock file, all of them are read. */
export const PYTHON_FILENAMES = [
  ...PYTHON_LOCK_FILENAMES,
  "pyproject.toml",
  "manifest.json",
  "requirements.txt",
  "requirements_all.txt",
  "setup.cfg",
  "Pipfile",
];

/** The file next to a Python lock file that says which packages are direct dependencies. */
export const MANIFEST_OF_LOCK = { "poetry.lock": "pyproject.toml", "Pipfile.lock": "Pipfile" };

/** Ecosystem → files that mark a folder as such a project. */
const PROJECT_FILES = {
  npm: NPM_FILENAMES,
  python: PYTHON_FILENAMES,
  go: GO_FILENAMES,
  rust: CARGO_FILENAMES,
};

/**
 * Finds the ecosystems whose dependency files are present.
 * @param {(filename: string) => boolean} hasFile
 * @returns {Set<'npm'|'python'|'go'|'rust'>}
 */
export function detectEcosystems(hasFile) {
  const found = Object.entries(PROJECT_FILES).filter(([, files]) => files.some(hasFile));
  return new Set(found.map(([ecosystem]) => ecosystem));
}

/**
 * Returns the heading of the downloads column. npm and Rust get the numbers almost for
 * free, Python only on request because pypistats.org limits requests, and Go has none.
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @param {boolean} [downloadStats=false] - true when Python downloads were requested
 * @returns {string|null} null when the column is not shown
 */
export function downloadsLabel(ecosystem, downloadStats = false) {
  if (ecosystem === "rust") return "Downloads (90d)";
  return ecosystem === "npm" || (ecosystem === "python" && downloadStats) ? "Downloads/mo" : null;
}
