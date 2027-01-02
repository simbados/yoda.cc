/**
 * Links that repeat a search, such as `#npm=express,lodash@4`. Lazy-loaded.
 *
 * Everything is in the part of the address after "#", which browsers do not send to the
 * server. Links come from strangers, so reading one is at least as strict as typing.
 */

import { parseGithubUrl } from "./src/github/url.js";
import { parseGoPackageSearch, parseMultiPackageInput } from "./src/multiPackageParser.js";

/** Longest accepted link, counted from the "#". */
export const MAX_LINK_LENGTH = 2000;

/** Most packages in one link. */
export const MAX_LINK_PACKAGES = 50;

const PACKAGE_NAMES = {
  npm: /^(?:@[a-z\d_~-][\w.~-]*\/)?[a-z\d_~-][\w.~-]*$/i,
  python: /^[a-z\d](?:[\w.-]*[a-z\d])?$/i,
  go: /^[a-z\d][\w.~!+-]*(?:\/[\w~!+-][\w.~!+-]*)*$/i,
  rust: /^[a-z][\w-]*$/i,
};
const VERSION = /^[\w.+\-^~<>=!*, ]{1,100}$/;
const EXTRA = /^[\w.-]{1,100}$/;
const MAX_NAME_LENGTH = 214;
const GITHUB_TOKEN = /gh[a-z]_\w{20}|github_pat_\w{20}/i;
const GITHUB = "https://github.com/";

/**
 * Encodes a value for a link, keeping the characters readable that are safe after "#".
 * @param {string} value
 * @returns {string}
 */
function encode(value) {
  return encodeURIComponent(value).replace(/%(?:2C|2F|3A|40)/g, decodeURIComponent);
}

/**
 * Checks package names and writes them in one fixed form.
 * @param {string} rawText
 * @param {'npm'|'python'|'go'|'rust'} ecosystem
 * @returns {string[]}
 * @throws {Error} if anything is not a plain package name with an optional version
 */
function checkedPackages(rawText, ecosystem) {
  const { packages, privatePkgs } =
    ecosystem === "go"
      ? parseGoPackageSearch(rawText)
      : { packages: parseMultiPackageInput(rawText, ecosystem), privatePkgs: [] };
  // Written as "module@version" they would be looked up, so they must not get into a link.
  if (privatePkgs.length > 0) throw new Error("some modules were skipped, because they may be private.");
  if (packages.length === 0) throw new Error("it names no package.");
  if (packages.length > MAX_LINK_PACKAGES) throw new Error(`it has more than ${MAX_LINK_PACKAGES} packages.`);

  return packages.map(({ name, version, extras = [] }) => {
    const hasVersion = version !== null && version !== "latest";
    if (
      name.length > MAX_NAME_LENGTH ||
      !PACKAGE_NAMES[ecosystem].test(name) ||
      (hasVersion && !VERSION.test(version)) ||
      !extras.every((extra) => EXTRA.test(extra))
    ) {
      throw new Error("it contains something that is not a package name or version.");
    }
    if (ecosystem === "python") return `${name}${extras.length ? `[${extras.join(",")}]` : ""}${version ?? ""}`;
    return hasVersion ? `${name}@${version}` : name;
  });
}

/**
 * Checks a repository URL and writes it in one fixed form.
 * @param {string} url
 * @returns {string} "owner/repo", with "/tree/ref/folder" if the URL has one
 * @throws {Error} if it is not a GitHub repository URL
 */
function checkedRepo(url) {
  let parsed;
  try {
    parsed = parseGithubUrl(url);
  } catch {
    throw new Error("it contains something that is not a GitHub repository.");
  }
  const { owner, repo, ref, subpath } = parsed;
  const folder = subpath.split("/").map(encodeURIComponent).join("/");
  // The parser drops one ".git", so a name that really ends in it needs another one.
  const name = /\.git$/i.test(repo) ? `${repo}.git` : repo;
  return `${owner}/${name}${ref !== "HEAD" || folder ? `/tree/${ref}` : ""}${folder && `/${folder}`}`;
}

/**
 * Splits a link into its settings.
 * @param {string} hash
 * @returns {Map<string, string>}
 */
function readSettings(hash) {
  if (hash.length > MAX_LINK_LENGTH) throw new Error("it is too long.");
  const settings = new Map();
  for (const part of hash.replace(/^#/, "").split("&")) {
    const [, key, rawValue] = part.match(/^([a-z]+)=(.+)$/) ?? [];
    if (!key || settings.has(key)) throw new Error("it is incomplete or damaged.");
    let value;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      throw new Error("it is incomplete or damaged.");
    }
    // Control characters and invisible ones that change how text reads.
    if (/\p{C}/u.test(value)) throw new Error("it contains characters that are not allowed.");
    if (GITHUB_TOKEN.test(value)) throw new Error("it contains a GitHub token. Revoke that token on GitHub.");
    settings.set(key, value);
  }
  return settings;
}

/**
 * Reads a link.
 * @param {string} hash - the part of the address from "#" on
 * @returns {{ inputSource: 'github'|'packages', ecosystem: 'all'|'npm'|'python'|'go'|'rust', text: string, includeTests: boolean }}
 *   `text` belongs into the input field
 * @throws {Error} with a message for the page if anything in the link is wrong
 */
export function readLink(hash) {
  try {
    const settings = readSettings(hash);
    const [[kind, value]] = settings;
    const ecosystem = settings.get("ecosystem") ?? "all";
    const allowed = kind === "repo" ? ["repo", "ecosystem", "tests"] : [kind];
    const isKnown = kind === "repo" || Object.hasOwn(PACKAGE_NAMES, kind);
    if (
      !isKnown ||
      [...settings.keys()].some((key) => !allowed.includes(key)) ||
      (settings.has("ecosystem") && !Object.hasOwn(PACKAGE_NAMES, ecosystem)) ||
      (settings.has("tests") && settings.get("tests") !== "1")
    ) {
      throw new Error("it has a setting that depsview does not know.");
    }
    if (kind !== "repo") {
      const packages = checkedPackages(value, kind);
      // Typed input may contain leftovers that are skipped. In a link they mean it is damaged.
      const compact = (text) => text.replace(/\s+/g, "").replace(/@latest(?=,|$)/g, "");
      if (compact(value) !== compact(packages.join(","))) {
        throw new Error("it contains something that is not a package name or version.");
      }
      return { inputSource: "packages", ecosystem: kind, text: packages.join(", "), includeTests: false };
    }
    if (/\s/.test(value)) throw new Error("it contains something that is not a GitHub repository.");
    return {
      inputSource: "github",
      ecosystem,
      text: GITHUB + checkedRepo(GITHUB + value),
      includeTests: settings.has("tests"),
    };
  } catch (err) {
    throw new Error(`This link cannot be opened: ${err.message}`, { cause: err });
  }
}

/**
 * Creates the link for a search.
 * @param {{ inputSource: string, ecosystemFilter: string, urlText: string, pkgText: string, token: string, includeTests: boolean }} search
 * @returns {{ hash: string, reason?: undefined }|{ hash: null, reason: string }}
 *   the part of the address from "#" on, or why there is no link
 */
export function createLink({ inputSource, ecosystemFilter, urlText, pkgText, token, includeTests }) {
  const noLink = (reason) => ({ hash: null, reason: `No link for this search: ${reason}` });
  if (inputSource === "paste") return noLink("pasted files are never put into a link.");

  const text = ecosystemFilter === "all" ? urlText : pkgText;
  const isRepo = ecosystemFilter === "all" || /^https?:\/\//i.test(text);
  if (isRepo && token) return noLink("with a GitHub token entered, the repository may be private.");
  if (GITHUB_TOKEN.test(text) || (token && text.includes(token))) return noLink("it contains a GitHub token.");

  try {
    let hash;
    if (isRepo) {
      hash = `#repo=${encode(checkedRepo(text))}`;
      if (ecosystemFilter !== "all") hash += `&ecosystem=${ecosystemFilter}`;
      if (includeTests) hash += "&tests=1";
    } else {
      hash = `#${ecosystemFilter}=${encode(checkedPackages(text, ecosystemFilter).join(","))}`;
    }
    if (hash.length > MAX_LINK_LENGTH) return noLink("it is too long.");
    // Reading it back makes sure that the link works.
    readLink(hash);
    return { hash };
  } catch (err) {
    return noLink((err.cause ?? err).message);
  }
}
