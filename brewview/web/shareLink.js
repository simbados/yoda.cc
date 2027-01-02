/**
 * Links that repeat a search, such as `#formula=ripgrep,fd`. Lazy-loaded.
 *
 * Everything is in the part of the address after "#", which browsers do not send to the
 * server. Links come from strangers, so reading one is at least as strict as typing.
 */

import { parseBrewInput } from "./analysis.js";

/** Longest accepted link, counted from the "#". */
export const MAX_LINK_LENGTH = 2000;

/** Most names in one link, the same as for typed input. */
const MAX_NAMES = 50;
const NAME = /^[a-z\d][a-z\d+@._-]{0,99}$/;
const GITHUB_TOKEN = /gh[a-z]_\w{20}|github_pat_\w{20}/i;

/**
 * Reads a link.
 * @param {string} hash - the part of the address from "#" on
 * @returns {{ text: string, includeBuildDeps: boolean }} `text` belongs into the input field
 * @throws {Error} with a message for the page if anything in the link is wrong
 */
export function readLink(hash) {
  const fail = (reason) => {
    throw new Error(`This link cannot be opened: ${reason}`);
  };
  if (hash.length > MAX_LINK_LENGTH) fail("it is too long.");
  const [, rawNames, build] = hash.match(/^#formula=([^&]+)(&build=1)?$/) ?? [];
  if (!rawNames) fail("it is incomplete or has a setting that brewview does not know.");
  let text;
  try {
    text = decodeURIComponent(rawNames);
  } catch {
    fail("it is incomplete or damaged.");
  }
  if (GITHUB_TOKEN.test(text)) fail("it contains a GitHub token. Revoke that token on GitHub.");
  const names = text.toLowerCase().split(",");
  if (names.length > MAX_NAMES) fail(`it has more than ${MAX_NAMES} names.`);
  if (!names.every((name) => NAME.test(name))) fail("it contains something that is not a formula name.");
  return { text: names.join(", "), includeBuildDeps: build !== undefined };
}

/**
 * Creates the link for a search.
 * @param {{ rawInput: string, token: string, includeBuildDeps: boolean }} search
 * @returns {{ hash: string, reason?: undefined }|{ hash: null, reason: string }}
 *   the part of the address from "#" on, or why there is no link
 */
export function createLink({ rawInput, token, includeBuildDeps }) {
  const noLink = (reason) => ({ hash: null, reason: `No link for this search: ${reason}` });
  const names = parseBrewInput(rawInput);
  if (GITHUB_TOKEN.test(names.join()) || (token && names.join().includes(token.toLowerCase()))) {
    return noLink("it contains a GitHub token.");
  }
  if (!names.every((name) => NAME.test(name))) return noLink("it contains something that is not a formula name.");
  const value = encodeURIComponent(names.join(",")).replace(/%(?:2C|40)/g, decodeURIComponent);
  const hash = `#formula=${value}${includeBuildDeps ? "&build=1" : ""}`;
  return hash.length > MAX_LINK_LENGTH ? noLink("it is too long.") : { hash };
}
