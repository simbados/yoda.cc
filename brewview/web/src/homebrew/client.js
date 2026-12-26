/**
 * Homebrew formula and cask API client.
 * Fetches package metadata from the public formulae.brew.sh JSON API,
 * which is CORS-enabled and requires no authentication.
 * GitHub API calls (update-date lookups) optionally use a personal access
 * token set via setGithubToken() to raise the rate limit from 60 to 5 000/hr.
 */

/** Currently active GitHub personal access token, or null when unauthenticated. */
let githubToken = null;

/**
 * Sets the GitHub personal access token used for update-date API requests.
 * Pass null to clear the token and revert to unauthenticated requests.
 * @param {string|null} token
 */
export function setGithubToken(token) {
  githubToken = token ?? null;
}

/**
 * Encodes a formula or cask name for use in a URL path segment.
 * Preserves @ so that versioned formulae like openssl@3 remain valid.
 * @param {string} name
 * @returns {string}
 */
function apiSafeName(name) {
  return encodeURIComponent(name).replace(/%40/g, "@");
}

/**
 * Fetches metadata from formulae.brew.sh.
 * @param {'formula'|'cask'} type
 * @param {string} name
 * @returns {Promise<object>} raw JSON
 * @throws {Error} with a readable message when it does not exist or the request fails
 */
async function fetchMetadata(type, name) {
  const res = await fetch(`https://formulae.brew.sh/api/${type}/${apiSafeName(name)}.json`);
  if (res.status === 404) {
    throw new Error(`${type === "cask" ? "Cask" : "Formula"} not found: ${name}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${type} "${name}"`);
  return res.json();
}

/**
 * Fetches the metadata of a formula, e.g. "wget" or "openssl@3".
 * @param {string} name
 * @returns {Promise<object>} raw JSON
 */
export const fetchFormula = (name) => fetchMetadata("formula", name);

/**
 * Fetches the metadata of a cask, e.g. "firefox".
 * @param {string} name
 * @returns {Promise<object>} raw JSON
 */
export const fetchCask = (name) => fetchMetadata("cask", name);

/** GitHub login of Homebrew's CI machine account that publishes releases. */
const BREW_TEST_BOT = "BrewTestBot";

/** How many recent commits to scan when locating the latest BrewTestBot commit. */
const COMMIT_PAGE_SIZE = 100;

/**
 * Error raised when the GitHub API responds with a rate-limit status (403/429).
 * A dedicated type lets callers distinguish "rate limited" from ordinary
 * failures and surface a specific message to the user.
 */
export class RateLimitError extends Error {
  constructor(message = "GitHub API rate limit reached") {
    super(message);
    this.name = "RateLimitError";
  }
}

/** Where the Ruby files are kept, and what their paths look like. */
const SOURCES = {
  formula: { repo: "homebrew-core", path: /^Formula\/[A-Za-z0-9][\w@.+-]*\/[\w@.+-]+\.rb$/ },
  cask: { repo: "homebrew-cask", path: /^Casks\/[A-Za-z0-9][\w@.+-]*\/[\w@.+-]+\.rb$/ },
};

/**
 * Fetches the date of the last release: the latest commit by BrewTestBot to the Ruby file.
 * BrewTestBot only commits version bumps and new bottles, never edits by people.
 *
 * It can be the author or only the committer. GitHub cannot search for either, so one
 * page of recent commits is searched here, which still takes a single request.
 *
 * @param {'formula'|'cask'} type
 * @param {string|null} rubySourcePath - e.g. "Formula/w/wget.rb" or "Casks/f/firefox.rb"
 * @returns {Promise<string|null>} YYYY-MM-DD, or null when no date can be found
 * @throws {RateLimitError} when GitHub's rate limit is reached
 */
export async function fetchLastUpdated(type, rubySourcePath) {
  const { repo, path } = SOURCES[type];
  if (!rubySourcePath || !path.test(rubySourcePath)) return null;
  try {
    const res = await fetch(
      `https://api.github.com/repos/Homebrew/${repo}/commits` +
        `?path=${encodeURIComponent(rubySourcePath)}&per_page=${COMMIT_PAGE_SIZE}`,
      {
        headers: {
          Accept: "application/vnd.github.v3+json",
          ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
        },
      },
    );
    if (res.status === 403 || res.status === 429) throw new RateLimitError();
    if (!res.ok) return null;
    const commits = await res.json();
    if (!Array.isArray(commits)) return null;

    // Newest first
    const hit = commits.find(
      (c) => c?.author?.login === BREW_TEST_BOT || c?.committer?.login === BREW_TEST_BOT,
    );
    return hit?.commit?.committer?.date?.slice(0, 10) || null;
  } catch (err) {
    if (err instanceof RateLimitError) throw err;
    return null;
  }
}
