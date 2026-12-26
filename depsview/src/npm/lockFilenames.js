/**
 * Recognised npm lock file names in priority order.
 * Kept in a leaf module with no imports so browser entry points can detect
 * ecosystems and lock files without eagerly loading every lock file parser.
 */

export const NPM_LOCK_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "bun.lock",
  "yarn.lock",
]);
