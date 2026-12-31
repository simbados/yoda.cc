/**
 * Tests for src/depResolver.js.
 * Focuses on the downloadStats option — verifying that pypistats.org is never
 * contacted when downloadStats is false, and that all results carry null for
 * downloadsLastMonth in that case.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resolveDependencies } from "../../src/python/depResolver.js";

/**
 * Builds a minimal PyPI JSON response for a leaf package (no transitive deps).
 * @param {string} name - package name as it would appear in PyPI info.name
 * @param {string} version - version string
 * @returns {object} PyPI-shaped JSON body
 */
function makePypiPackage(name, version) {
  return {
    info: { name, version, requires_dist: [], requires_python: null },
    releases: {
      [version]: [{ upload_time: "2023-05-22T10:00:00" }],
    },
    urls: [{ upload_time: "2023-05-22T10:00:00" }],
  };
}

/**
 * Builds a minimal Response-shaped object for fetch mocking.
 * @param {number} status
 * @param {unknown} body
 */
function mockResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
  };
}

// ── downloadStats: false ──────────────────────────────────────────────────────

describe("resolveDependencies — downloadStats: false (default)", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("does not call pypistats.org when downloadStats is false", async () => {
    const pypistatsUrls = [];
    globalThis.fetch = async (url) => {
      if (url.includes("pypistats.org")) {
        pypistatsUrls.push(url);
        return mockResponse(200, { data: { last_month: 999 } });
      }
      // Unique name avoids colliding with pypiClient's in-memory cache
      if (url.includes("pypi.org"))
        return mockResponse(200, makePypiPackage("dep-no-stats-a", "1.0.0"));
      return mockResponse(404, {});
    };

    await resolveDependencies([{ name: "dep-no-stats-a", versionSpec: null }], {
      downloadStats: false,
    });
    assert.equal(
      pypistatsUrls.length,
      0,
      "pypistats.org must not be called when downloadStats is false",
    );
  });

  it("sets downloadsLastMonth to null for all results when downloadStats is false", async () => {
    globalThis.fetch = async (url) => {
      if (url.includes("pypi.org"))
        return mockResponse(200, makePypiPackage("dep-no-stats-b", "1.0.0"));
      return mockResponse(404, {});
    };

    const results = await resolveDependencies([{ name: "dep-no-stats-b", versionSpec: null }], {
      downloadStats: false,
    });

    for (const result of results.values()) {
      assert.equal(
        result.downloadsLastMonth,
        null,
        `downloadsLastMonth should be null without downloadStats, got: ${result.downloadsLastMonth}`,
      );
    }
  });

  it('omits the "Fetching download statistics…" progress message when downloadStats is false', async () => {
    globalThis.fetch = async (url) => {
      if (url.includes("pypi.org"))
        return mockResponse(200, makePypiPackage("dep-no-stats-c", "1.0.0"));
      return mockResponse(404, {});
    };

    const progressMessages = [];
    await resolveDependencies([{ name: "dep-no-stats-c", versionSpec: null }], {
      downloadStats: false,
      onProgress: (msg) => progressMessages.push(msg),
    });

    assert.ok(
      !progressMessages.some((m) => m.includes("download statistics")),
      "No download statistics progress message should appear when downloadStats is false",
    );
  });
});

// ── downloadStats: true ───────────────────────────────────────────────────────

describe("resolveDependencies — downloadStats: true", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("calls pypistats.org and populates downloadsLastMonth when downloadStats is true", async () => {
    globalThis.fetch = async (url) => {
      if (url.includes("pypistats.org"))
        return mockResponse(200, { data: { last_month: 5000000 } });
      if (url.includes("pypi.org"))
        return mockResponse(200, makePypiPackage("dep-with-stats-a", "2.0.0"));
      return mockResponse(404, {});
    };

    const results = await resolveDependencies([{ name: "dep-with-stats-a", versionSpec: null }], {
      downloadStats: true,
    });

    const result = results.get("dep-with-stats-a");
    assert.ok(result, "result for dep-with-stats-a should exist");
    assert.equal(result.downloadsLastMonth, 5000000);
  });

  it('emits the "Fetching download statistics" progress message when downloadStats is true', async () => {
    globalThis.fetch = async (url) => {
      if (url.includes("pypistats.org")) return mockResponse(200, { data: { last_month: 1 } });
      if (url.includes("pypi.org"))
        return mockResponse(200, makePypiPackage("dep-with-stats-b", "1.0.0"));
      return mockResponse(404, {});
    };

    const progressMessages = [];
    await resolveDependencies([{ name: "dep-with-stats-b", versionSpec: null }], {
      downloadStats: true,
      onProgress: (msg) => progressMessages.push(msg),
    });

    assert.ok(
      progressMessages.some((m) => m.includes("download statistics")),
      "Progress message about download statistics should appear when downloadStats is true",
    );
  });
});

// ── dependency links ──────────────────────────────────────────────────────────

describe("resolveDependencies — dependency links", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("marks direct packages and lists what each one needs, across cycles", async () => {
    const requires = {
      "link-app": ["Link_Lib>=1", "link-gone"],
      "link-lib": ["link-app", "link-lib[extra]"],
    };
    globalThis.fetch = async (url) => {
      const name = String(url).split("/pypi/")[1].split("/")[0].toLowerCase().replace(/_/g, "-");
      if (!requires[name]) return mockResponse(404, {});
      const body = makePypiPackage(name === "link-lib" ? "Link.Lib" : name, "1.0.0");
      return mockResponse(200, { ...body, info: { ...body.info, requires_dist: requires[name] } });
    };

    const results = await resolveDependencies([{ name: "link-app", versionSpec: null }]);
    const app = results.get("link-app");
    const lib = results.get("link-lib");
    assert.equal(app.direct, true);
    assert.equal(lib.direct, false);
    assert.deepEqual(app.dependencies, ["Link.Lib@1.0.0", "link-gone@not found"]);
    assert.deepEqual(lib.dependencies, ["link-app@1.0.0"]);
    assert.deepEqual(results.get("link-gone").dependencies, []);
  });
});

// ── Version rules ─────────────────────────────────────────────────────────────

/**
 * Answers PyPI requests from a small made-up index.
 * @param {Record<string, Record<string, string[]>>} index - name → version → requires_dist,
 *   newest version last; a version ending in "!" is withdrawn
 * @returns {string[]} the names that are looked up, filled while the resolver runs
 */
function mockIndex(index) {
  const asked = [];
  globalThis.fetch = async (url) => {
    const [name, version] = String(url).split("/pypi/")[1].replace(/\/?json$/, "").split("/");
    asked.push(name);
    if (!index[name]) return mockResponse(404, {});
    const versions = Object.keys(index[name]);
    const latest = version || versions.at(-1).replace("!", "");
    const releases = Object.fromEntries(
      versions.map((v) => [v.replace("!", ""), [{ upload_time: "2024-01-01T00:00:00", yanked: v.endsWith("!") }]]),
    );
    const requires = index[name][latest] ?? index[name][`${latest}!`];
    return mockResponse(200, { info: { name, version: latest, requires_dist: requires }, releases });
  };
  return asked;
}

/** Lists results as "name@version". */
const idsOf = (results) => [...results.values()].map((r) => `${r.name}@${r.version}`).sort();

describe("resolveDependencies — version rules", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("combines the rules of all packages, whichever is read first", async () => {
    mockIndex({ "r1-lib": { "1.0": [], "2.0": [] }, "r1-app": { "1.0": ["r1-lib<2"] } });
    const results = await resolveDependencies([
      { name: "r1-lib", versionSpec: null },
      { name: "r1-app", versionSpec: null },
    ]);
    assert.deepEqual(idsOf(results), ["r1-app@1.0", "r1-lib@1.0"]);
  });

  it("follows wanted extras, also those of other extras", async () => {
    mockIndex({
      "r2-web": {
        "1.0": ['r2-fast; extra == "speed"', 'r2-web[speed]; extra == "all"', 'r2-test; extra == "test"'],
      },
      "r2-fast": { "1.0": [] },
    });
    const results = await resolveDependencies([{ name: "r2-web", versionSpec: null, extras: ["all"] }]);
    assert.deepEqual(idsOf(results), ["r2-fast@1.0", "r2-web@1.0"]);
    assert.deepEqual(results.get("r2-web").dependencies, ["r2-fast@1.0"]);
  });

  it("tries older versions when rules contradict each other", async () => {
    mockIndex({
      "r3-core": { "1.0": [], "2.0": [], "3.0": [] },
      "r3-app": { "1.0": ["r3-core==1.0"], "2.0": ["r3-core==2.0"], "3.0": ["r3-core==3.0"] },
    });
    const results = await resolveDependencies([
      { name: "r3-core", versionSpec: "<2" },
      { name: "r3-app", versionSpec: null },
    ]);
    assert.deepEqual(idsOf(results), ["r3-app@1.0", "r3-core@1.0"]);
  });

  it("reports a contradiction it cannot solve and keeps the project's rule", async () => {
    mockIndex({ "r4-core": { "1.0": [], "2.0": [] }, "r4-app": { "1.0": ["r4-core>=2"] } });
    const messages = [];
    const results = await resolveDependencies(
      [
        { name: "r4-core", versionSpec: "<2" },
        { name: "r4-app", versionSpec: null },
      ],
      { onProgress: (msg) => messages.push(msg) },
    );
    assert.deepEqual(idsOf(results), ["r4-app@1.0", "r4-core@1.0"]);
    assert.ok(messages.some((m) => /r4-app needs r4-core >=2, which contradicts/.test(m)));
  });

  it("lists packages for old Pythons without letting their rules decide", async () => {
    mockIndex({
      "r5-app": { "1.0": ['r5-lib<2; python_version < "3.9"', "r5-lib>=1", 'r5-old; python_version < "3.9"'] },
      "r5-lib": { "1.0": [], "2.0": [] },
      "r5-old": { "1.0": [] },
    });
    const results = await resolveDependencies([{ name: "r5-app", versionSpec: null }]);
    assert.deepEqual(idsOf(results), ["r5-app@1.0", "r5-lib@2.0", "r5-old@1.0"]);
  });

  it("ends when packages need each other", async () => {
    mockIndex({ "r6-a": { "1.0": ["r6-b"] }, "r6-b": { "1.0": ["r6-a>=1"] } });
    assert.equal((await resolveDependencies([{ name: "r6-a", versionSpec: null }])).size, 2);
  });

  it("does not use a withdrawn version", async () => {
    mockIndex({ "r7-a": { "1.0": [], "1.1!": [] } });
    assert.deepEqual(idsOf(await resolveDependencies([{ name: "r7-a", versionSpec: ">=1" }])), ["r7-a@1.0"]);
  });
});

describe("resolveDependencies — locked packages", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("only looks them up, and keeps several versions apart", async () => {
    const asked = mockIndex({ "l1-a": { "1.0": ["l1-never"], "2.0": [] } });
    const results = await resolveDependencies([
      { name: "l1-a", version: "1.0", direct: true, dependencies: ["x@1"] },
      { name: "l1-a", version: "2.0", direct: false, dependencies: [] },
      { name: "l1-a", version: "9.9" },
    ]);
    assert.deepEqual([...new Set(asked)], ["l1-a"]);
    assert.deepEqual(idsOf(results), ["l1-a@1.0", "l1-a@2.0", "l1-a@9.9"]);
    const [first, , last] = [...results.values()];
    assert.deepEqual([first.direct, first.dependencies, first.releaseDate], [true, ["x@1"], "2024-01-01"]);
    assert.equal(last.error, "Version not found on PyPI");
    assert.ok(!("direct" in last));
  });
});

describe("resolveDependencies — hard cases", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("settles when choices take turns", async () => {
    mockIndex({
      "h1-a": { "1.0": [], "2.0": ["h1-b"] },
      "h1-b": { "1.0": ["h1-a<2"] },
      "h1-p": { "1.0": [], "2.0": ["h1-a<2"] },
      "h1-q": { "1.0": ["h1-p<2"], "2.0": [] },
      "h1-r": { "1.0": ["h1-q<2"] },
    });
    const messages = [];
    const results = await resolveDependencies(
      ["h1-a", "h1-p", "h1-q", "h1-r"].map((name) => ({ name, versionSpec: null })),
      { onProgress: (msg) => messages.push(msg) },
    );
    assert.equal(results.get("h1-a").version, "1.0");
    assert.ok(!messages.some((m) => m.includes("[warn]")), messages.join());
  });

  it("chooses the newest version that ends taking turns", async () => {
    mockIndex({ "h7-a": { "1.0": [], "2.0": [], "3.0": ["h7-b"] }, "h7-b": { "1.0": ["h7-a<2"] } });
    const results = await resolveDependencies([{ name: "h7-a", versionSpec: null }]);
    assert.deepEqual(idsOf(results), ["h7-a@2.0"]);
  });

  it("goes back to an older version of the package that brought the rule in", async () => {
    mockIndex({
      "h8-app": { "1.0": [], "2.0": ["h8-plugin"] },
      "h8-plugin": { "1.0": ["h8-lib<2"] },
      "h8-lib": { "1.0": [], "2.0": [] },
    });
    const messages = [];
    const results = await resolveDependencies(
      [
        { name: "h8-app", versionSpec: null },
        { name: "h8-lib", versionSpec: ">=2" },
      ],
      { onProgress: (msg) => messages.push(msg) },
    );
    assert.deepEqual(idsOf(results), ["h8-app@1.0", "h8-lib@2.0"]);
    assert.ok(!messages.some((m) => m.includes("[warn]")));
  });

  it("keeps a locked package direct when another folder also leads to it", async () => {
    mockIndex({ "h9-req": { "2.0": [] }, "h9-foo": { "1.0": ["h9-req"] } });
    const results = await resolveDependencies([
      { name: "h9-req", version: "2.0", direct: true, dependencies: [] },
      { name: "h9-foo", versionSpec: null },
    ]);
    assert.equal(results.size, 2);
    assert.equal(results.get("h9-req").direct, true);
  });

  it("ignores the rules of packages that only old Pythons need", async () => {
    mockIndex({ "h2-old": { "1.0": ["h2-lib<2"] }, "h2-lib": { "1.0": [], "2.0": [] } });
    const results = await resolveDependencies([
      { name: "h2-old", versionSpec: null, inactive: true },
      { name: "h2-lib", versionSpec: null },
    ]);
    assert.equal(results.get("h2-lib").version, "2.0");
  });

  it("does not switch to a pre-release to solve a contradiction", async () => {
    mockIndex({ "h3-foo": { "1.0": ["h3-bar<2"], "2.0a1": [] }, "h3-bar": { "1.0": [], "2.0": [] } });
    const messages = [];
    const results = await resolveDependencies(
      [
        { name: "h3-foo", versionSpec: null },
        { name: "h3-bar", versionSpec: ">=2" },
      ],
      { onProgress: (msg) => messages.push(msg) },
    );
    assert.equal(results.get("h3-foo").version, "1.0");
    assert.ok(messages.some((m) => m.includes("contradicts")));
  });

  it("uses newer pre-releases when the project names one", async () => {
    mockIndex({ "h4-a": { "2.0": [], "2.1rc1": [] } });
    const results = await resolveDependencies([{ name: "h4-a", versionSpec: ">=2.0b1" }]);
    assert.equal(results.get("h4-a").version, "2.1rc1");
  });

  it("keeps links when files spell a name differently, and finds old spellings", async () => {
    mockIndex({ "h5-yaml": { "6.0": [] }, "h5-top": { "1.0-beta": [] } });
    const results = await resolveDependencies([
      { name: "H5_Yaml", version: "6.0", direct: false, dependencies: [] },
      { name: "h5-top", version: "1.0b0", direct: true, dependencies: ["H5_Yaml@6.0"] },
      { name: "h5-yaml", versionSpec: null },
    ]);
    assert.equal(results.size, 2);
    const top = [...results.values()].find((r) => r.name === "h5-top");
    assert.deepEqual([top.error, top.dependencies], [undefined, ["h5-yaml@6.0"]]);
  });

  it("says when PyPI does not know what a version needs", async () => {
    mockIndex({ "h6-a": { "1.0": [], "2.0": [] } });
    const answer = globalThis.fetch;
    globalThis.fetch = async (url) => (String(url).includes("/1.0/") ? mockResponse(404, {}) : answer(url));
    const messages = [];
    await resolveDependencies([{ name: "h6-a", versionSpec: "<2" }], { onProgress: (m) => messages.push(m) });
    assert.ok(messages.some((m) => /does not say what h6-a 1\.0 needs/.test(m)));
  });
});

describe("resolveDependencies — packages requested ahead", () => {
  it("stops requesting once the result is complete", async () => {
    const orig = globalThis.fetch;
    const file = [{ upload_time: "2020-01-01T00:00:00" }];
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(url);
      await new Promise((resolve) => setTimeout(resolve, 3));
      const [, name, version] = /\/pypi\/([^/]+)\/(?:([^/]+)\/)?json$/.exec(url);
      const link = Number(/^x(\d+)$/.exec(name)?.[1] ?? NaN);
      if (link > 50) return { ok: false, status: 404 };
      // "b" is known first and allows the latest "a", which starts a long chain. "c" does not.
      const needs = { a: version ? [] : ["x0"], b: ["a"], c: ["a==1.0"] };
      if (name === "c") await new Promise((resolve) => setTimeout(resolve, 10));
      const requires_dist = Number.isNaN(link) ? needs[name] : [`x${link + 1}`];
      const body = {
        info: { name, version: "2.0", requires_dist },
        releases: { "1.0": file, "2.0": file },
      };
      return { ok: true, status: 200, json: async () => body };
    };
    try {
      const deps = ["b", "c"].map((name) => ({ name, versionSpec: null }));
      const results = await resolveDependencies(deps);
      const atTheEnd = requested.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(
        [...results.values()].map((r) => `${r.name} ${r.version}`),
        ["b 2.0", "c 2.0", "a 1.0"],
      );
      assert.ok(atTheEnd < 40 && requested.some((url) => url.includes("/x0/")));
      assert.ok(requested.length <= atTheEnd + 1, requested.join(" "));
    } finally {
      globalThis.fetch = orig;
    }
  });
});
