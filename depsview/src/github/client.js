/**
 * GitHub Contents API client.
 * Wraps the two endpoints needed to discover and fetch dependency files
 * from a GitHub repository without cloning it locally.
 *
 * Authentication: set the GITHUB_TOKEN environment variable to a personal
 * access token to raise the rate limit from 60 to 5000 requests/hour and to
 * access private repositories.
 *
 * When debug mode is active (src/debugging.js), API errors are logged to stderr.
 */

import { debugLog } from "../util/debugging.js";

const GITHUB_API = "https://api.github.com";

/** Valid characters for GitHub owner and repository segments. */
const GITHUB_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Validates and encodes a GitHub owner or repository name segment.
 * Prevents path traversal or query/fragment injection on authenticated API calls.
 * @param {string} value - owner or repo name
 * @param {string} label - field label for error messages
 * @returns {string} URL-safe encoded segment
 */
function encodeRepoIdentifier(value, label) {
  if (
    typeof value !== "string" ||
    !GITHUB_NAME_RE.test(value) ||
    value === "." ||
    value === ".."
  ) {
    throw new Error(`Invalid GitHub ${label}: ${value}`);
  }
  return encodeURIComponent(value);
}

/**
 * Validates and encodes a repository-relative path segment by segment.
 * Rejects traversal segments (`..`, `.`) so an authenticated request can never
 * escape `/repos/{owner}/{repo}/contents`, while percent-encoding legal Git path
 * characters such as `#`, `?`, or spaces.
 * @param {string} repoPath - slash-separated path inside the repository (may be empty)
 * @returns {string} encoded path without a leading slash (empty string if input is empty)
 */
function encodeRepoPath(repoPath) {
  if (!repoPath) return "";
  if (typeof repoPath !== "string") {
    throw new Error(`Invalid GitHub repository path: ${repoPath}`);
  }
  const segments = repoPath.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) {
    throw new Error(`Invalid GitHub repository path: ${repoPath}`);
  }
  return segments.map((s) => encodeURIComponent(s)).join("/");
}

/**
 * Module-level token override. Set by setGithubToken() in browser contexts
 * where process.env is unavailable. Cleared by passing null/empty string.
 * @type {string|null}
 */
let _tokenOverride = null;

/**
 * Sets a GitHub personal access token to use for all subsequent API requests.
 * Intended for browser callers that cannot access process.env.
 * Pass null or an empty string to clear the override and fall back to the
 * environment variable (Node.js) or unauthenticated requests (browser).
 * @param {string|null} token
 */
function setGithubToken(token) {
  _tokenOverride = token || null;
}

/**
 * Returns the active GitHub token: the module override (set via setGithubToken)
 * takes precedence over the GITHUB_TOKEN environment variable.
 * Returns undefined when neither is set.
 * @returns {string|undefined}
 */
function getGithubToken() {
  if (_tokenOverride) return _tokenOverride;
  return typeof process !== "undefined" ? process.env?.GITHUB_TOKEN : undefined;
}

/**
 * Decodes a base64 string to a UTF-8 string in both Node.js and browsers.
 * Node.js uses Buffer.from; browsers use atob + TextDecoder.
 * @param {string} b64 - base64-encoded string (may contain newlines)
 * @returns {string} decoded UTF-8 string
 */
function decodeBase64(b64) {
  const clean = b64.replace(/\n/g, "");
  if (typeof Buffer !== "undefined") {
    return Buffer.from(clean, "base64").toString("utf8");
  }
  const binary = atob(clean);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Builds the HTTP headers for every GitHub API request.
 * Includes the recommended Accept and API-version headers and, when the
 * GITHUB_TOKEN environment variable is set, a Bearer token for authentication.
 * @returns {Record<string, string>}
 */
function buildHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "depsview",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = getGithubToken();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Requests a path of a repository from the Contents API.
 * @param {string} owner - GitHub user or organisation name
 * @param {string} repo
 * @param {string} safePath - already encoded path, empty for the root
 * @param {string} ref - branch, tag, or commit SHA
 * @returns {Promise<{ url: string, data: any }|null>} null when the path does not exist
 * @throws {Error} on network errors and all other error statuses
 */
async function fetchContents(owner, repo, safePath, ref) {
  const safeOwner = encodeRepoIdentifier(owner, "owner");
  const safeRepo = encodeRepoIdentifier(repo, "repo");
  const apiPath = safePath ? `/${safePath}` : "";
  const url = `${GITHUB_API}/repos/${safeOwner}/${safeRepo}/contents${apiPath}?ref=${encodeURIComponent(ref)}`;

  let response;
  try {
    response = await fetch(url, { headers: buildHeaders() });
  } catch (networkErr) {
    debugLog(`GitHub network error for ${url}: ${networkErr.message}`);
    throw new Error(`Network error reaching GitHub API: ${networkErr.message}`);
  }
  if (response.ok) return { url, data: await response.json() };

  debugLog(`GitHub HTTP ${response.status} for ${url}`);
  if (response.status === 404) return null;
  if (response.status === 401) {
    throw new Error("GitHub API: Unauthorized — set GITHUB_TOKEN for private repos");
  }
  if (response.status === 403) {
    throw new Error(
      "GitHub API: Forbidden — rate limit may be exceeded; set GITHUB_TOKEN to increase it",
    );
  }
  throw new Error(`GitHub API returned HTTP ${response.status} for ${url}`);
}

/** @type {Map<string, Promise<Array<object>|null>>|null} listings by repository, ref and path */
let listings = null;

/**
 * Turns on remembering directory listings, because every ecosystem asks for the same ones.
 * For the CLI, where each run is a new process. A web page stays open while the repository
 * can change.
 * @param {boolean} isOn
 */
function rememberListings(isOn) {
  listings = isOn ? new Map() : null;
}

/**
 * Lists a directory of a repository.
 * @param {string} owner   - GitHub user or organisation name
 * @param {string} repo    - repository name
 * @param {string} dirPath - path within the repository (empty string for root)
 * @param {string} ref     - branch, tag, or commit SHA
 * @returns {Promise<Array<{ name: string, type: string, path: string }>|null>} null when
 *   there is no such directory
 * @throws {Error} see fetchContents
 */
async function listDirectory(owner, repo, dirPath, ref) {
  const safePath = encodeRepoPath(dirPath);
  const request = async () => {
    const found = await fetchContents(owner, repo, safePath, ref);
    // For a file, the API answers with an object.
    return Array.isArray(found?.data) ? found.data : null;
  };
  if (!listings) return request();
  const key = JSON.stringify([owner, repo, ref, safePath]);
  if (!listings.has(key)) listings.set(key, request());
  return listings.get(key);
}

/**
 * Fetches the text of a file.
 * @param {string} owner    - GitHub user or organisation name
 * @param {string} repo     - repository name
 * @param {string} filePath - path to the file within the repository
 * @param {string} ref      - branch, tag, or commit SHA
 * @returns {Promise<string|null>} null when there is no such file
 * @throws {Error} see fetchContents
 */
async function fetchFileContent(owner, repo, filePath, ref) {
  const safePath = encodeRepoPath(filePath);
  if (!safePath) throw new Error(`Invalid GitHub repository path: ${filePath}`);
  const found = await fetchContents(owner, repo, safePath, ref);
  if (!found) return null;
  const { url, data } = found;

  // GitHub leaves the content of files over 1 MB out. The raw format has it.
  if (data.encoding === "none") {
    const raw = await fetch(url, {
      headers: { ...buildHeaders(), Accept: "application/vnd.github.raw+json" },
    });
    if (!raw.ok) throw new Error(`GitHub API returned HTTP ${raw.status} for ${url}`);
    return raw.text();
  }
  if (typeof data.content !== "string" || data.encoding !== "base64") {
    debugLog(`GitHub: unexpected response shape for ${url} (encoding=${data.encoding})`);
    return null;
  }
  return decodeBase64(data.content);
}

export { listDirectory, fetchFileContent, rememberListings, setGithubToken };
