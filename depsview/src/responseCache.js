/**
 * Keeps public registry answers in files, so that the next run of the CLI is faster.
 * Node only. What is kept, and for how long, is decided by fetchCached in util/http.js.
 *
 * One file per URL. The cache is a bonus: when a file cannot be read or written, the
 * registry is asked instead.
 */

import { hash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Part of the folder name. Change it when the content of the entries changes. */
const FORMAT = "v1";

/** Files that were not written for this long are deleted. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** How often old files are looked for. */
const CLEAN_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Names the folder of the cache.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|null} inside $XDG_CACHE_HOME, or ~/.cache when that is not set; null
 *   when the user has no home folder, as in some containers
 */
function getCacheDir(env = process.env) {
  try {
    const base = path.isAbsolute(env.XDG_CACHE_HOME ?? "")
      ? env.XDG_CACHE_HOME
      : path.join(os.homedir(), ".cache");
    return path.join(base, "depsview", FORMAT);
  } catch {
    return null;
  }
}

/**
 * Opens the cache.
 * @param {string|null} dir - created when it does not exist
 * @returns {{
 *   read: (url: string) => { etag: string|null, freshUntil: number, value: any }|null,
 *   write: (url: string, entry: { etag: string|null, freshUntil: number, value: any }) => void,
 *   close: () => Promise<void>,
 * }|null} null when the folder cannot be used. `close` waits until everything is written.
 */
function openResponseCache(dir) {
  if (!dir) return null;
  try {
    // Package names can tell what somebody works on, so only the user may read them.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const fileOf = (url) => path.join(dir, `${hash("sha256", url)}.json`);
  const writing = [];

  const read = (url) => {
    try {
      const entry = JSON.parse(fs.readFileSync(fileOf(url), "utf8"));
      return entry.url === url && "value" in entry ? entry : null;
    } catch {
      return null;
    }
  };

  const write = (url, entry) => {
    const file = fileOf(url);
    // Renaming is atomic, so parallel runs never see half a file.
    const draft = `${file}.${process.pid}`;
    writing.push(
      fs.promises
        .writeFile(draft, JSON.stringify({ url, ...entry }), { mode: 0o600 })
        .then(() => fs.promises.rename(draft, file))
        .catch(() => fs.promises.rm(draft, { force: true }).catch(() => {})),
    );
  };

  const close = async () => {
    await Promise.all(writing);
    await deleteOldFiles(dir).catch(() => {});
  };
  return { read, write, close };
}

/**
 * Deletes files that were not written for a long time, at most once a day.
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function deleteOldFiles(dir) {
  const marker = path.join(dir, "last-cleaned");
  const cleanedAt = fs.statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (Date.now() - cleanedAt < CLEAN_EVERY_MS) return;
  fs.writeFileSync(marker, "", { mode: 0o600 });
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const writtenAt = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - writtenAt > MAX_AGE_MS) fs.rmSync(file, { force: true });
  }
}

export { getCacheDir, openResponseCache };
