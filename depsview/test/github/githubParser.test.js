import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  parseGithubDependencies,
  parseGithubGoDependencies,
  resolvePath,
} from "../../src/github/parser.js";
import { mergePythonDeps } from "../../src/python/parserCore.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Encodes a plain string as base64, as the GitHub Contents API does for file bodies.
 * @param {string} str
 * @returns {string}
 */
function b64(str) {
  return Buffer.from(str).toString("base64");
}

/**
 * Builds a GitHub Contents API file response object.
 * @param {string} content - raw file text to encode
 * @returns {{ content: string, encoding: string }}
 */
function fileBody(content) {
  return { content: b64(content), encoding: "base64" };
}

/**
 * Builds a directory listing entry.
 * @param {string} name
 * @param {'file'|'dir'} type
 * @param {string} path
 */
function entry(name, type, path) {
  return { name, type, path };
}

/**
 * Creates a fetch mock that routes requests by exact URL.
 * Any URL not found in the routes map returns a 404.
 * @param {Record<string, unknown>} routes - URL → response body
 * @returns {(url: string) => Promise<object>}
 */
function makeRouter(routes) {
  return async (url) => {
    const body = routes[url];
    if (body !== undefined) {
      return { status: 200, ok: true, headers: { get: () => null }, json: async () => body };
    }
    return {
      status: 404,
      ok: false,
      headers: { get: () => null },
      json: async () => ({ message: "Not Found" }),
    };
  };
}

const API = "https://api.github.com/repos/owner/repo/contents";

// ── resolvePath ───────────────────────────────────────────────────────────────

describe("resolvePath", () => {
  it("joins a simple filename onto a base directory", () => {
    assert.equal(resolvePath("src", "other.txt"), "src/other.txt");
  });

  it("resolves a parent-directory segment", () => {
    assert.equal(resolvePath("src", "../requirements.txt"), "requirements.txt");
  });

  it("resolves multiple parent-directory segments", () => {
    assert.equal(resolvePath("a/b/c", "../../file.txt"), "a/file.txt");
  });

  it("treats a leading ./ as current directory", () => {
    assert.equal(resolvePath("src", "./file.txt"), "src/file.txt");
  });

  it("works when the base is empty (repo root)", () => {
    assert.equal(resolvePath("", "requirements.txt"), "requirements.txt");
  });

  it("handles a multi-segment include path", () => {
    assert.equal(resolvePath("src", "deps/base.txt"), "src/deps/base.txt");
  });
});

// ── mergePythonDeps ─────────────────────────────────────────────────────────────────

describe("mergePythonDeps", () => {
  it("passes through a single package unchanged", () => {
    const result = mergePythonDeps([{ name: "requests", versionSpec: ">=2.28.0" }]);
    assert.deepEqual(result, [{ name: "requests", versionSpec: ">=2.28.0" }]);
  });

  it("deduplicates the same package by normalised name", () => {
    const result = mergePythonDeps([
      { name: "requests", versionSpec: ">=2.28.0" },
      { name: "requests", versionSpec: ">=2.28.0" },
    ]);
    assert.equal(result.length, 1);
  });

  it("combines version specs from duplicate entries with a comma", () => {
    const result = mergePythonDeps([
      { name: "requests", versionSpec: ">=2.28.0" },
      { name: "requests", versionSpec: "<3.0.0" },
    ]);
    assert.equal(result[0].versionSpec, ">=2.28.0,<3.0.0");
  });

  it("preserves the first occurrence name casing", () => {
    const result = mergePythonDeps([
      { name: "Requests", versionSpec: null },
      { name: "requests", versionSpec: ">=2.0" },
    ]);
    assert.equal(result[0].name, "Requests");
  });

  it("treats hyphen, underscore and dot as equivalent when deduplicating", () => {
    const result = mergePythonDeps([
      { name: "my-package", versionSpec: ">=1.0" },
      { name: "my_package", versionSpec: "<2.0" },
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0].versionSpec, ">=1.0,<2.0");
  });

  it("adopts a new versionSpec when the existing one is null", () => {
    const result = mergePythonDeps([
      { name: "requests", versionSpec: null },
      { name: "requests", versionSpec: ">=2.28.0" },
    ]);
    assert.equal(result[0].versionSpec, ">=2.28.0");
  });

  it("keeps null when both entries have no spec", () => {
    const result = mergePythonDeps([
      { name: "requests", versionSpec: null },
      { name: "requests", versionSpec: null },
    ]);
    assert.equal(result[0].versionSpec, null);
  });

  it("preserves package order (first appearance wins the slot)", () => {
    const result = mergePythonDeps([
      { name: "click", versionSpec: null },
      { name: "requests", versionSpec: null },
    ]);
    assert.equal(result[0].name, "click");
    assert.equal(result[1].name, "requests");
  });
});

// ── parseGithubDependencies ───────────────────────────────────────────────────

describe("parseGithubDependencies — dep file at root level", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("finds and parses requirements.txt at the repo root", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests==2.31.0\nclick==8.1.7\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.equal(deps.length, 2);
    assert.ok(deps.some((d) => d.name === "requests"));
    assert.ok(deps.some((d) => d.name === "click"));
  });

  it("returns the source as the dep filename", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests\n"),
    });
    const { source } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(source.includes("requirements.txt"));
  });

  it("parses pyproject.toml at the root", async () => {
    const content = '[project]\ndependencies = [\n  "requests>=2.28.0",\n  "click==8.1.7",\n]\n';
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("pyproject.toml", "file", "pyproject.toml")],
      [`${API}/pyproject.toml?ref=HEAD`]: fileBody(content),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "requests"));
    assert.ok(deps.some((d) => d.name === "click"));
  });

  it("uses the specified ref in all API requests", async () => {
    const capturedUrls = [];
    globalThis.fetch = async (url) => {
      capturedUrls.push(url);
      if (url.includes("?ref=v2.0")) {
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          json: async () =>
            url.includes("/requirements.txt")
              ? fileBody("requests\n")
              : [entry("requirements.txt", "file", "requirements.txt")],
        };
      }
      return { status: 404, ok: false, headers: { get: () => null }, json: async () => ({}) };
    };
    await parseGithubDependencies({ owner: "owner", repo: "repo", ref: "v2.0", subpath: "" });
    assert.ok(capturedUrls.every((u) => u.includes("ref=v2.0")));
  });
});

describe("parseGithubDependencies — two-level-deep traversal", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("finds a manifest.json two directory levels below the starting path", async () => {
    const manifest = JSON.stringify({ requirements: ["requests==2.31.0"] });
    globalThis.fetch = makeRouter({
      // root has no dep files, only a subdirectory
      [`${API}?ref=HEAD`]: [entry("custom_components", "dir", "custom_components")],
      // level-1 dir has no dep files, only a subdirectory
      [`${API}/custom_components?ref=HEAD`]: [
        entry("myintegration", "dir", "custom_components/myintegration"),
      ],
      // level-2 dir has manifest.json
      [`${API}/custom_components/myintegration?ref=HEAD`]: [
        entry("manifest.json", "file", "custom_components/myintegration/manifest.json"),
      ],
      [`${API}/custom_components/myintegration/manifest.json?ref=HEAD`]: fileBody(manifest),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.equal(deps.length, 1);
    assert.equal(deps[0].name, "requests");
  });

  it("does not traverse beyond two levels deep", async () => {
    // A dep file exists at level 3 — it must not appear in results
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("a", "dir", "a")],
      [`${API}/a?ref=HEAD`]: [entry("b", "dir", "a/b")],
      [`${API}/a/b?ref=HEAD`]: [entry("c", "dir", "a/b/c")],
      // level-3 dir — should never be listed
      [`${API}/a/b/c?ref=HEAD`]: [entry("requirements.txt", "file", "a/b/c/requirements.txt")],
      [`${API}/a/b/c/requirements.txt?ref=HEAD`]: fileBody("requests\n"),
    });
    await assert.rejects(
      () => parseGithubDependencies({ owner: "owner", repo: "repo", ref: "HEAD", subpath: "" }),
      /No dependency file found/,
    );
  });

  it("collects dep files from both the root and a subdirectory", async () => {
    const manifest = JSON.stringify({ requirements: ["click==8.1.7"] });
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("requirements.txt", "file", "requirements.txt"),
        entry("custom_components", "dir", "custom_components"),
      ],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests==2.31.0\n"),
      [`${API}/custom_components?ref=HEAD`]: [
        entry("myintegration", "dir", "custom_components/myintegration"),
      ],
      [`${API}/custom_components/myintegration?ref=HEAD`]: [
        entry("manifest.json", "file", "custom_components/myintegration/manifest.json"),
      ],
      [`${API}/custom_components/myintegration/manifest.json?ref=HEAD`]: fileBody(manifest),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "requests"));
    assert.ok(deps.some((d) => d.name === "click"));
  });
});

describe("parseGithubDependencies — multi-file merge", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("parses all dep files found in the same directory", async () => {
    const pyproject = '[project]\ndependencies = ["requests>=2.28.0"]\n';
    const setup = "[options]\ninstall_requires =\n    click==8.1.7\n";
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("pyproject.toml", "file", "pyproject.toml"),
        entry("setup.cfg", "file", "setup.cfg"),
      ],
      [`${API}/pyproject.toml?ref=HEAD`]: fileBody(pyproject),
      [`${API}/setup.cfg?ref=HEAD`]: fileBody(setup),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "requests"));
    assert.ok(deps.some((d) => d.name === "click"));
  });

  it("merges version specs when the same package appears in multiple files", async () => {
    const pyproject = '[project]\ndependencies = ["requests>=2.28.0"]\n';
    const reqs = "requests<3.0.0\n";
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("pyproject.toml", "file", "pyproject.toml"),
        entry("requirements.txt", "file", "requirements.txt"),
      ],
      [`${API}/pyproject.toml?ref=HEAD`]: fileBody(pyproject),
      [`${API}/requirements.txt?ref=HEAD`]: fileBody(reqs),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req, "requests should be in deps");
    assert.ok(req.versionSpec.includes(">=2.28.0"), `got: ${req.versionSpec}`);
    assert.ok(req.versionSpec.includes("<3.0.0"), `got: ${req.versionSpec}`);
  });

  it("source lists all parsed file paths", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("requirements.txt", "file", "requirements.txt"),
        entry("setup.cfg", "file", "setup.cfg"),
      ],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests\n"),
      [`${API}/setup.cfg?ref=HEAD`]: fileBody("[options]\ninstall_requires =\n    click\n"),
    });
    const { source } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(source.includes("requirements.txt"));
    assert.ok(source.includes("setup.cfg"));
  });
});

describe("parseGithubDependencies — requirements.txt -r includes", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("resolves a -r include relative to the requirements file", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("-r base.txt\n"),
      [`${API}/base.txt?ref=HEAD`]: fileBody("requests==2.31.0\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "requests"));
  });

  it("silently skips a -r include that does not exist", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("-r missing.txt\nclick\n"),
      // missing.txt returns 404 (not in routes)
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "click"));
    assert.equal(
      deps.find((d) => d.name === "missing"),
      undefined,
    );
  });
});

describe("parseGithubDependencies — security: circular -r includes", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("does not loop on a self-referencing -r include", async () => {
    // requirements.txt includes itself — without a visited guard this recurses forever
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("-r requirements.txt\nrequests\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "requests"));
  });

  it("does not loop on a two-file circular include chain (A includes B includes A)", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("-r b.txt\nrequests\n"),
      [`${API}/b.txt?ref=HEAD`]: fileBody("-r requirements.txt\nclick\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(deps.some((d) => d.name === "requests"));
    assert.ok(deps.some((d) => d.name === "click"));
  });
});

describe("parseGithubDependencies — test directory filtering", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it('skips a "tests" subdirectory by default', async () => {
    const manifest = JSON.stringify({ requirements: ["pytest==8.0.0"] });
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("requirements.txt", "file", "requirements.txt"),
        entry("tests", "dir", "tests"),
      ],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests==2.31.0\n"),
      // If tests/ were traversed it would expose pytest
      [`${API}/tests?ref=HEAD`]: [entry("manifest.json", "file", "tests/manifest.json")],
      [`${API}/tests/manifest.json?ref=HEAD`]: fileBody(manifest),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "prod dep should be present",
    );
    assert.ok(
      !deps.some((d) => d.name === "pytest"),
      "test dep from tests/ must be absent by default",
    );
  });

  it('includes a "tests" subdirectory when includeTests is true', async () => {
    const manifest = JSON.stringify({ requirements: ["pytest==8.0.0"] });
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("requirements.txt", "file", "requirements.txt"),
        entry("tests", "dir", "tests"),
      ],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests==2.31.0\n"),
      [`${API}/tests?ref=HEAD`]: [entry("manifest.json", "file", "tests/manifest.json")],
      [`${API}/tests/manifest.json?ref=HEAD`]: fileBody(manifest),
    });
    const { deps } = await parseGithubDependencies(
      { owner: "owner", repo: "repo", ref: "HEAD", subpath: "" },
      { includeTests: true },
    );
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "prod dep should be present",
    );
    assert.ok(
      deps.some((d) => d.name === "pytest"),
      "test dep from tests/ should be present with includeTests",
    );
  });

  it('skips an "e2e" subdirectory by default', async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [
        entry("requirements.txt", "file", "requirements.txt"),
        entry("e2e", "dir", "e2e"),
      ],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("requests==2.31.0\n"),
      [`${API}/e2e?ref=HEAD`]: [entry("requirements.txt", "file", "e2e/requirements.txt")],
      [`${API}/e2e/requirements.txt?ref=HEAD`]: fileBody("selenium\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(!deps.some((d) => d.name === "selenium"), "e2e dep must be absent by default");
  });
});

describe("parseGithubDependencies — test requirements file filtering", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("skips a -r requirements-test.txt include by default", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody(
        "-r requirements-test.txt\nrequests==2.31.0\n",
      ),
      [`${API}/requirements-test.txt?ref=HEAD`]: fileBody("pytest\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "prod dep should be present",
    );
    assert.ok(
      !deps.some((d) => d.name === "pytest"),
      "pytest from test include must be absent by default",
    );
  });

  it("includes a -r requirements-test.txt when includeTests is true", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody(
        "-r requirements-test.txt\nrequests==2.31.0\n",
      ),
      [`${API}/requirements-test.txt?ref=HEAD`]: fileBody("pytest\n"),
    });
    const { deps } = await parseGithubDependencies(
      { owner: "owner", repo: "repo", ref: "HEAD", subpath: "" },
      { includeTests: true },
    );
    assert.ok(
      deps.some((d) => d.name === "pytest"),
      "pytest should be present with includeTests",
    );
  });

  it("skips a -r dev-requirements.txt include by default", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("requirements.txt", "file", "requirements.txt")],
      [`${API}/requirements.txt?ref=HEAD`]: fileBody("-r dev-requirements.txt\nrequests\n"),
      [`${API}/dev-requirements.txt?ref=HEAD`]: fileBody("black\n"),
    });
    const { deps } = await parseGithubDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.ok(!deps.some((d) => d.name === "black"), "dev dep must be absent by default");
  });
});

describe("parseGithubDependencies — error handling", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("throws when the target directory does not exist", async () => {
    globalThis.fetch = async () => ({
      status: 404,
      ok: false,
      headers: { get: () => null },
      json: async () => ({}),
    });
    await assert.rejects(
      () =>
        parseGithubDependencies({
          owner: "owner",
          repo: "repo",
          ref: "HEAD",
          subpath: "nonexistent",
        }),
      /Directory not found/,
    );
  });

  it("throws when no dependency files are found anywhere in the traversed tree", async () => {
    globalThis.fetch = makeRouter({
      // root has only a non-dep file and no subdirs
      [`${API}?ref=HEAD`]: [entry("README.md", "file", "README.md")],
    });
    await assert.rejects(
      () => parseGithubDependencies({ owner: "owner", repo: "repo", ref: "HEAD", subpath: "" }),
      /No dependency file found/,
    );
  });
});

// ── parseGithubGoDependencies ─────────────────────────────────────────────────

describe("parseGithubGoDependencies", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  const GO_SUM =
    "github.com/gin-gonic/gin v1.9.1 h1:hash=\n" +
    "github.com/gin-gonic/gin v1.9.1/go.mod h1:hash=\n" +
    "golang.org/x/crypto v0.21.0 h1:hash=\n" +
    "golang.org/x/crypto v0.21.0/go.mod h1:hash=\n";

  const GO_MOD =
    "module example.com/myapp\n\n" +
    "go 1.21\n\n" +
    "require github.com/gin-gonic/gin v1.9.1\n" +
    "require golang.org/x/crypto v0.21.0 // indirect\n";

  it("prefers go.sum over go.mod when both are present", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("go.sum", "file", "go.sum"), entry("go.mod", "file", "go.mod")],
      [`${API}/go.sum?ref=HEAD`]: fileBody(GO_SUM),
    });

    const { deps, source, note } = await parseGithubGoDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.match(note, /go\.mod next to this go\.sum could not be read/);
    assert.equal(source, "go.sum");
    assert.equal(deps.length, 2);
    assert.ok(deps.every((d) => d.indirect === undefined), "unknown when go.mod cannot be read");
  });

  it("reads from the go.mod which modules of a go.sum are direct", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("go.sum", "file", "go.sum"), entry("go.mod", "file", "go.mod")],
      [`${API}/go.sum?ref=HEAD`]: fileBody(`github.com/gin-gonic/gin v1.8.0 h1:hash=\n${GO_SUM}`),
      [`${API}/go.mod?ref=HEAD`]: fileBody(GO_MOD),
    });
    const githubRef = { owner: "owner", repo: "repo", ref: "HEAD", subpath: "" };
    const { deps } = await parseGithubGoDependencies(githubRef);
    assert.deepEqual(
      deps.filter((d) => !d.indirect),
      [{ name: "github.com/gin-gonic/gin", version: "v1.9.1", indirect: false, selected: true }],
    );
  });

  it("treats a replaced version or fork in a go.sum as direct", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("go.sum", "file", "go.sum"), entry("go.mod", "file", "go.mod")],
      [`${API}/go.sum?ref=HEAD`]: fileBody(
        ["d v1.0.0", "d v1.0.1", "fork v1.0.0", "fork v2.0.0", "u v1.0.0"]
          .map((m) => `github.com/x/${m} h1:hash=\n`)
          .join(""),
      ),
      [`${API}/go.mod?ref=HEAD`]: fileBody(
        "require github.com/x/d v1.0.0\nrequire github.com/x/e v1.0.0\n" +
          "require github.com/x/u v1.0.0 // indirect\n" +
          "replace github.com/x/d => github.com/x/d v1.0.1\n" +
          "replace github.com/x/e => github.com/x/fork v2.0.0\n" +
          "require github.com/x/f v1.0.0\nreplace github.com/x/f => github.com/x/fork v1.0.0\n",
      ),
    });
    const githubRef = { owner: "owner", repo: "repo", ref: "HEAD", subpath: "" };
    const { deps, note } = await parseGithubGoDependencies(githubRef);
    assert.deepEqual(
      deps.filter((d) => !d.indirect).map((d) => `${d.name}@${d.version}`),
      ["github.com/x/d@v1.0.1", "github.com/x/fork@v1.0.0", "github.com/x/fork@v2.0.0"],
    );
    assert.match(note, /^Go files do not say which modules are private/);
  });

  it("falls back to go.mod when go.sum is absent", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("go.mod", "file", "go.mod")],
      [`${API}/go.mod?ref=HEAD`]: fileBody(GO_MOD),
    });

    const { deps, source } = await parseGithubGoDependencies({
      owner: "owner",
      repo: "repo",
      ref: "HEAD",
      subpath: "",
    });
    assert.equal(source, "go.mod");
    assert.equal(deps.length, 2);
    const crypto = deps.find((d) => d.name === "golang.org/x/crypto");
    assert.equal(crypto.indirect, true);
  });

  it("throws when no Go file is found", async () => {
    globalThis.fetch = makeRouter({
      [`${API}?ref=HEAD`]: [entry("README.md", "file", "README.md")],
    });
    await assert.rejects(
      () => parseGithubGoDependencies({ owner: "owner", repo: "repo", ref: "HEAD", subpath: "" }),
      /No Go dependency file found/,
    );
  });

  it("throws when the directory cannot be listed", async () => {
    globalThis.fetch = async () => ({
      status: 404,
      ok: false,
      headers: { get: () => null },
      json: async () => ({}),
    });
    await assert.rejects(
      () =>
        parseGithubGoDependencies({
          owner: "owner",
          repo: "repo",
          ref: "HEAD",
          subpath: "missing",
        }),
      /Directory not found/,
    );
  });

  describe("note", () => {
    /**
     * Parses a mocked repo root holding a single Go dependency file.
     * @param {string} filename
     * @param {string} content
     * @returns {Promise<object>}
     */
    function parseSingleFile(filename, content) {
      globalThis.fetch = makeRouter({
        [`${API}?ref=HEAD`]: [entry(filename, "file", filename)],
        [`${API}/${filename}?ref=HEAD`]: fileBody(content),
      });
      return parseGithubGoDependencies({ owner: "owner", repo: "repo", ref: "HEAD", subpath: "" });
    }

    it("only tells about private modules for a Go 1.17+ go.mod", async () => {
      assert.match((await parseSingleFile("go.mod", GO_MOD)).note, /^Go files do not say which modules are private/);
    });

    it("names the Go version for a pre-1.17 go.mod", async () => {
      const { note } = await parseSingleFile("go.mod", GO_MOD.replace("go 1.21", "go 1.16"));
      assert.match(note, /targets Go 1\.16\./);
    });

    it("only tells about private modules for go.sum", async () => {
      assert.match((await parseSingleFile("go.sum", GO_SUM)).note, /^Go files do not say which modules are private/);
    });
  });
});

describe("parseGithubDependencies — lock files and private packages", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });
  const REF = { owner: "owner", repo: "repo", ref: "HEAD", subpath: "" };

  /** Serves a repository made of the given files. */
  const serve = (files) => {
    const routes = {};
    const list = (dir) => (routes[`${API}${dir ? `/${dir}` : ""}?ref=HEAD`] ??= []);
    list("");
    for (const [path, content] of Object.entries(files)) {
      routes[`${API}/${path}?ref=HEAD`] = fileBody(content);
      const parts = path.split("/");
      parts.forEach((name, i) => {
        const here = parts.slice(0, i + 1).join("/");
        const folder = list(parts.slice(0, i).join("/"));
        if (!folder.some((e) => e.path === here))
          folder.push(entry(name, i === parts.length - 1 ? "file" : "dir", here));
      });
    }
    globalThis.fetch = makeRouter(routes);
  };
  const uvLock = (members) =>
    `version = 1\n[manifest]\nmembers = ["m-1", "m-9"]\n${members
      .map((dir) => `[[package]]\nname = "m-${dir.length}"\nsource = { virtual = "${dir}" }\ndependencies = [{ name = "idna" }]\n`)
      .join("")}[[package]]\nname = "idna"\nversion = "3.4"\nsource = { registry = "https://pypi.org/simple" }\n`;

  it("uses a lock file instead of the other files it covers", async () => {
    serve({
      "uv.lock": uvLock([".", "libs/core"]),
      "pyproject.toml": '[project]\ndependencies = ["not-read-1"]',
      "libs/core/pyproject.toml": '[project]\ndependencies = ["not-read-2"]',
      "other/requirements.txt": "flask",
    });
    const { deps, source } = await parseGithubDependencies(REF);
    assert.deepEqual(deps, [
      { name: "idna", version: "3.4", direct: true, dependencies: [] },
      { name: "flask", versionSpec: null },
    ]);
    assert.equal(source, "uv.lock, other/requirements.txt");
  });

  it("reads the other files, with a note, when a lock file is damaged", async () => {
    serve({ "uv.lock": "[[package]", "requirements.txt": "flask" });
    const { deps, note } = await parseGithubDependencies(REF);
    assert.deepEqual(deps, [{ name: "flask", versionSpec: null }]);
    assert.match(note, /Could not read uv\.lock/);
  });

  it("fails when nothing could be read", async () => {
    serve({ "uv.lock": "[[package]" });
    await assert.rejects(parseGithubDependencies(REF), /Failed to parse uv\.lock: Invalid TOML/);
  });

  it("returns private packages apart from the others", async () => {
    serve({
      "pyproject.toml":
        '[project]\ndependencies = ["corp-lib", "flask"]\n[tool.uv.sources]\ncorp-lib = { index = "corp" }\n[[tool.uv.index]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\nexplicit = true',
    });
    const { deps, privateCount, privatePkgs } = await parseGithubDependencies(REF);
    assert.deepEqual(deps.map((d) => d.name), ["flask"]);
    assert.equal(privateCount, 1);
    assert.equal(privatePkgs[0].name, "corp-lib");
  });
});
