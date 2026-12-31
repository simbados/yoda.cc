import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resolveDependencies } from "../../src/npm/depResolver.js";
import { parsePackageJson } from "../../src/npm/parserCore.js";
import { countDirect } from "../../src/util/summary.js";
import { _clearCache } from "../../src/npm/npmClient.js";
import { _clearCache as _clearStatsCache } from "../../src/npm/npmStatsClient.js";

afterEach(() => {
  _clearCache();
  _clearStatsCache();
});

/** Creates a minimal npm registry document for mocking. */
function makeDoc(name, version, deps = {}) {
  return {
    name,
    versions: {
      [version]: { name, version, dependencies: deps },
    },
    time: {
      created: "2020-01-01T00:00:00.000Z",
      modified: "2024-01-01T00:00:00.000Z",
      [version]: "2021-06-01T00:00:00.000Z",
    },
  };
}

/** Sets up a globalThis.fetch mock that returns docs by package name. */
function mockFetch(docs) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    for (const [name, doc] of Object.entries(docs)) {
      const encoded = name.startsWith("@") ? name.replace("/", "%2F") : name;
      if (url.includes(encoded)) {
        return { ok: true, status: 200, json: async () => doc };
      }
    }
    return { ok: false, status: 404 };
  };
  return () => {
    globalThis.fetch = orig;
  };
}

describe("resolveDependencies — lock file path (exact versions)", () => {
  it("detects lock file path when input has version property", async () => {
    const restore = mockFetch({ lodash: makeDoc("lodash", "4.17.21") });
    try {
      const results = await resolveDependencies([{ name: "lodash", version: "4.17.21" }]);
      assert.ok(results.has("lodash@4.17.21"));
      assert.equal(results.get("lodash@4.17.21").version, "4.17.21");
    } finally {
      restore();
    }
  });

  it("stores npm link in result", async () => {
    const restore = mockFetch({ lodash: makeDoc("lodash", "4.17.21") });
    try {
      const results = await resolveDependencies([{ name: "lodash", version: "4.17.21" }]);
      assert.equal(results.get("lodash@4.17.21").link, "https://www.npmjs.com/package/lodash");
    } finally {
      restore();
    }
  });

  it("marks package as not-found on 404", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    try {
      const results = await resolveDependencies([{ name: "nonexistent", version: "1.0.0" }]);
      assert.ok(results.get("nonexistent@1.0.0").error);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("resolves multiple packages in parallel", async () => {
    const restore = mockFetch({
      lodash: makeDoc("lodash", "4.17.21"),
      vite: makeDoc("vite", "5.1.0"),
    });
    try {
      const results = await resolveDependencies([
        { name: "lodash", version: "4.17.21" },
        { name: "vite", version: "5.1.0" },
      ]);
      assert.equal(results.size, 2);
    } finally {
      restore();
    }
  });

  it("returns empty Map for empty input", async () => {
    const results = await resolveDependencies([]);
    assert.equal(results.size, 0);
  });
});

describe("resolveDependencies — package.json path (semver ranges)", () => {
  it("detects range path when input has versionSpec property", async () => {
    const restore = mockFetch({ lodash: makeDoc("lodash", "4.17.21") });
    try {
      const results = await resolveDependencies([{ name: "lodash", versionSpec: "^4.0.0" }]);
      assert.ok(results.has("lodash"));
    } finally {
      restore();
    }
  });

  it("resolves transitive dependencies", async () => {
    const restore = mockFetch({
      vite: makeDoc("vite", "5.1.0", { lodash: "^4.0.0" }),
      lodash: makeDoc("lodash", "4.17.21"),
    });
    try {
      const results = await resolveDependencies([{ name: "vite", versionSpec: "^5.0.0" }]);
      assert.ok(results.has("vite"));
      assert.ok(results.has("lodash"));
    } finally {
      restore();
    }
  });

  it("handles cycles without infinite loop", async () => {
    const restore = mockFetch({
      a: makeDoc("a", "1.0.0", { b: "^1.0.0" }),
      b: makeDoc("b", "1.0.0", { a: "^1.0.0" }),
    });
    try {
      const results = await resolveDependencies([{ name: "a", versionSpec: "1.0.0" }]);
      assert.ok(results.has("a"));
      assert.ok(results.has("b"));
    } finally {
      restore();
    }
  });

  it("calls onProgress for each resolved package", async () => {
    const restore = mockFetch({ lodash: makeDoc("lodash", "4.17.21") });
    const msgs = [];
    try {
      await resolveDependencies([{ name: "lodash", versionSpec: "^4.0.0" }], {
        onProgress: (m) => msgs.push(m),
      });
      assert.ok(msgs.some((m) => m.includes("lodash")));
    } finally {
      restore();
    }
  });
});

/**
 * Sets up a fetch mock serving both registry.npmjs.org documents and
 * api.npmjs.org download counts, branching on the URL host.
 */
function mockFetchWithDownloads(docs, downloads = {}) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes("api.npmjs.org")) {
      const names = decodeURIComponent(url.split("/").pop()).split(",");
      if (names.length === 1) {
        const count = downloads[names[0].toLowerCase()];
        return {
          ok: true,
          status: 200,
          json: async () => ({ downloads: count ?? 0, package: names[0] }),
        };
      }
      const body = {};
      for (const n of names) {
        const count = downloads[n.toLowerCase()];
        body[n] = count == null ? null : { downloads: count };
      }
      return { ok: true, status: 200, json: async () => body };
    }
    for (const [name, doc] of Object.entries(docs)) {
      const encoded = name.startsWith("@") ? name.replace("/", "%2F") : name;
      if (url.includes(encoded)) return { ok: true, status: 200, json: async () => doc };
    }
    return { ok: false, status: 404 };
  };
  return () => {
    globalThis.fetch = orig;
  };
}

describe("resolveDependencies — download counts", () => {
  it("populates downloadsLastMonth from api.npmjs.org for resolved packages", async () => {
    const restore = mockFetchWithDownloads(
      { lodash: makeDoc("lodash", "4.17.21") },
      { lodash: 12345 },
    );
    try {
      const results = await resolveDependencies([{ name: "lodash", version: "4.17.21" }]);
      assert.equal(results.get("lodash@4.17.21").downloadsLastMonth, 12345);
    } finally {
      restore();
    }
  });

  it("populates counts for multiple packages via the bulk endpoint", async () => {
    const restore = mockFetchWithDownloads(
      { lodash: makeDoc("lodash", "4.17.21"), vite: makeDoc("vite", "5.1.0") },
      { lodash: 100, vite: 200 },
    );
    try {
      const results = await resolveDependencies([
        { name: "lodash", version: "4.17.21" },
        { name: "vite", version: "5.1.0" },
      ]);
      assert.equal(results.get("lodash@4.17.21").downloadsLastMonth, 100);
      assert.equal(results.get("vite@5.1.0").downloadsLastMonth, 200);
    } finally {
      restore();
    }
  });

  it("finds the count of a package that npm spells differently than the lock file", async () => {
    const restore = mockFetchWithDownloads({ JSONStream: makeDoc("jsonstream", "1.0.0") }, { jsonstream: 7 });
    try {
      const results = await resolveDependencies([{ name: "JSONStream", version: "1.0.0" }]);
      assert.equal(results.get("jsonstream@1.0.0").downloadsLastMonth, 7);
    } finally {
      restore();
    }
  });

  it("leaves downloadsLastMonth null for not-found packages", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (url.includes("api.npmjs.org")) {
        return { ok: true, status: 200, json: async () => ({ downloads: 999, package: "ghost" }) };
      }
      return { ok: false, status: 404 };
    };
    try {
      const results = await resolveDependencies([{ name: "ghost", version: "1.0.0" }]);
      assert.ok(results.get("ghost@1.0.0").error);
      assert.equal(results.get("ghost@1.0.0").downloadsLastMonth, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("skips the network download pass when opts.downloads is false", async () => {
    let downloadCalls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (url.includes("api.npmjs.org")) {
        downloadCalls++;
        return { ok: true, status: 200, json: async () => ({ downloads: 5, package: "lodash" }) };
      }
      return { ok: true, status: 200, json: async () => makeDoc("lodash", "4.17.21") };
    };
    try {
      const results = await resolveDependencies([{ name: "lodash", version: "4.17.21" }], {
        downloads: false,
      });
      assert.equal(downloadCalls, 0);
      assert.equal(results.get("lodash@4.17.21").downloadsLastMonth, null);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

/** Builds a registry document with several versions, each mapped to its dependencies. */
function makeVersions(name, latest, versions) {
  return {
    name,
    "dist-tags": { latest },
    versions: Object.fromEntries(
      Object.entries(versions).map(([v, dependencies]) => [v, { name, version: v, dependencies }]),
    ),
    time: {},
  };
}

/** Resolves ranges against exact-name documents, with optional per-package delays in ms. */
async function resolveWith(docs, deps, delays = {}) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const name = decodeURIComponent(new URL(url).pathname.slice(1));
    if (delays[name]) await new Promise((r) => setTimeout(r, delays[name]));
    return docs[name]
      ? { ok: true, status: 200, json: async () => docs[name] }
      : { ok: false, status: 404 };
  };
  try {
    return await resolveDependencies(deps, { downloads: false });
  } finally {
    globalThis.fetch = orig;
  }
}

describe("resolveDependencies — npm's rules for ranges", () => {
  it("follows the latest tag, so extra packages of a newer version are not listed", async () => {
    const docs = {
      app: makeVersions("app", "1.0.0", { "1.0.0": { lib: "^1.2.5" } }),
      lib: makeVersions("lib", "1.3.0", { "1.3.0": {}, "1.3.1": { extra: "^1.0.0" } }),
      extra: makeVersions("extra", "1.0.0", { "1.0.0": {} }),
    };
    const results = await resolveWith(docs, [{ name: "app", versionSpec: "latest" }]);
    assert.equal(results.get("lib").version, "1.3.0");
    assert.equal(results.has("extra"), false);
  });

  it("looks up direct and transitive aliases under their real name", async () => {
    const docs = {
      app: makeVersions("app", "1.0.0", { "1.0.0": { "@x/lib-1": "npm:@real/lib@^1.0.0" } }),
      "@real/lib": makeVersions("@real/lib", "1.1.0", { "1.1.0": {} }),
    };
    const results = await resolveWith(docs, [{ name: "my-app", versionSpec: "npm:app@^1.0.0" }]);
    assert.deepEqual([...results.keys()], ["app", "@real/lib"]);
    assert.ok([...results.values()].every((r) => !r.error));
  });

  it("lists a second version only when the first does not fit", async () => {
    const docs = {
      a: makeVersions("a", "1.0.0", { "1.0.0": { lib: "^2.0.0" } }),
      b: makeVersions("b", "1.0.0", { "1.0.0": { lib: "^1.0.0" } }),
      c: makeVersions("c", "1.0.0", { "1.0.0": { lib: ">=1.0.0" } }),
      lib: makeVersions("lib", "2.0.0", { "1.5.0": {}, "2.0.0": {} }),
    };
    const deps = ["a", "b", "c"].map((name) => ({ name, versionSpec: "^1.0.0" }));
    const results = await resolveWith(docs, deps);
    assert.deepEqual([...results.keys()].sort(), ["a", "b", "c", "lib", "lib@1.5.0"]);
    assert.equal(results.get("lib").version, "2.0.0");
  });

  it("gives the same result whichever response arrives first", async () => {
    const docs = {
      a: makeVersions("a", "1.0.0", { "1.0.0": { lib: "^2.0.0" } }),
      b: makeVersions("b", "1.0.0", { "1.0.0": { lib: "^1.0.0" } }),
      lib: makeVersions("lib", "2.0.0", { "1.5.0": {}, "2.0.0": {} }),
    };
    const deps = ["a", "b"].map((name) => ({ name, versionSpec: "^1.0.0" }));
    const first = await resolveWith(docs, deps, { a: 20 });
    _clearCache();
    const second = await resolveWith(docs, deps, { b: 20 });
    assert.deepEqual([...first.keys()], [...second.keys()]);
    assert.equal(first.get("lib").version, "2.0.0");
  });

  it("keeps a failed range next to a version that did resolve", async () => {
    const docs = {
      a: makeVersions("a", "1.0.0", { "1.0.0": { lib: "^9.0.0" } }),
      lib: makeVersions("lib", "1.0.0", { "1.0.0": {} }),
    };
    const results = await resolveWith(docs, [
      { name: "a", versionSpec: "^1.0.0" },
      { name: "lib", versionSpec: "^1.0.0" },
    ]);
    assert.equal(results.get("lib").version, "1.0.0");
    assert.match(results.get("lib@^9.0.0").error, /No version matching/);
  });

  it("does not let an alias satisfy ranges for the real package", async () => {
    const docs = {
      ui: makeVersions("ui", "1.0.0", { "1.0.0": { lib: ">=16" } }),
      lib: makeVersions("lib", "18.3.1", { "17.0.2": {}, "18.3.1": {} }),
    };
    const { deps } = parsePackageJson('{"dependencies":{"lib-17":"npm:lib@17.0.2","ui":"1.0.0"}}');
    const results = await resolveWith(docs, deps);
    const libs = [...results.values()].filter((r) => r.name === "lib");
    assert.deepEqual(libs.map((r) => [r.version, r.direct]), [["17.0.2", true], ["18.3.1", false]]);
  });

  it("marks only the direct version of a package as direct", async () => {
    const docs = {
      cx: makeVersions("cx", "1.0.0", { "1.0.0": { lx: "^1.0.0" } }),
      lx: makeVersions("lx", "2.0.0", { "1.0.0": {}, "2.0.0": {} }),
    };
    const results = await resolveWith(docs, [
      { name: "cx", versionSpec: "^1.0.0" },
      { name: "lx", versionSpec: "^2.0.0" },
    ]);
    assert.equal(countDirect(results.values(), new Set(["cx", "lx"])), 2);
    assert.equal(results.size, 3);
  });

  it("does not reuse a pre-release for an ordinary range", async () => {
    const docs = {
      app: makeVersions("app", "1.0.0", { "1.0.0": { lib: ">=1.0.0" } }),
      lib: makeVersions("lib", "1.5.0", { "1.5.0": {}, "2.0.0-rc.1": {} }),
    };
    docs.lib["dist-tags"].next = "2.0.0-rc.1";
    const results = await resolveWith(docs, [
      { name: "app", versionSpec: "^1.0.0" },
      { name: "lib", versionSpec: "next" },
    ]);
    assert.deepEqual([...results.keys()].sort(), ["app", "lib", "lib@1.5.0"]);
  });

  it("records what each package needs, including reused and failed ones", async () => {
    const docs = {
      a: makeVersions("a", "1.0.0", { "1.0.0": { lib: "^1.0.0", gone: "^1.0.0" } }),
      b: makeVersions("b", "1.0.0", { "1.0.0": { lib: "^1.0.0", a: "^9.0.0" } }),
      lib: makeVersions("lib", "1.0.0", { "1.0.0": { b: "^1.0.0" } }),
    };
    const deps = ["a", "b"].map((name) => ({ name, versionSpec: "^1.0.0" }));
    const results = await resolveWith(docs, deps);
    assert.deepEqual(results.get("a").dependencies, ["gone@not found", "lib@1.0.0"]);
    assert.deepEqual(results.get("b").dependencies, ["a@not found", "lib@1.0.0"]);
    assert.deepEqual(results.get("lib").dependencies, ["b@1.0.0"]);
  });

  it("keeps two packages apart that share one alias", async () => {
    const docs = {
      a: makeVersions("a", "1.0.0", { "1.0.0": { x: "npm:one@^1.0.0" } }),
      b: makeVersions("b", "1.0.0", { "1.0.0": { x: "npm:two@^1.0.0" } }),
      one: makeVersions("one", "1.0.0", { "1.0.0": {} }),
      two: makeVersions("two", "1.0.0", { "1.0.0": {} }),
    };
    const deps = ["a", "b"].map((name) => ({ name, versionSpec: "^1.0.0" }));
    assert.deepEqual([...(await resolveWith(docs, deps)).keys()], ["a", "b", "one", "two"]);
  });
});

describe("resolveDependencies — early requests", () => {
  /** Serves npm documents with a delay and returns the names requested so far. */
  function serveSlowly(docs) {
    const requested = [];
    globalThis.fetch = async (url) => {
      const name = url.split("/").pop();
      requested.push(name);
      await new Promise((resolve) => setTimeout(resolve, 3));
      return docs[name]
        ? { ok: true, status: 200, json: async () => docs[name] }
        : { ok: false, status: 404 };
    };
    return requested;
  }

  it("stop once the result is complete", async () => {
    const orig = globalThis.fetch;
    // "b" would like c 1.1.0, which starts a long chain, but the project uses c 1.0.0.
    const c = makeDoc("c", "1.0.0");
    c.versions["1.1.0"] = { name: "c", version: "1.1.0", dependencies: { x0: "*" } };
    const chain = Array.from({ length: 50 }, (_, i) => [
      `x${i}`,
      makeDoc(`x${i}`, "1.0.0", { [`x${i + 1}`]: "*" }),
    ]);
    const docs = { b: makeDoc("b", "1.0.0", { c: "^1.0.0" }), c, ...Object.fromEntries(chain) };
    const requested = serveSlowly({ ...docs, a: makeDoc("a", "1.0.0", { b: "*", c: "1.0.0" }) });
    try {
      const deps = [{ name: "a", versionSpec: "*" }];
      const results = await resolveDependencies(deps, { downloads: false });
      const names = [...results.values()].map((r) => r.name);
      const atTheEnd = requested.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(names.includes("b") && names.includes("c"));
      assert.ok(requested.length <= atTheEnd + 1, requested.join(" "));
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("tell names apart that differ only in capitals", async () => {
    const orig = globalThis.fetch;
    // c 1.1.0 is only looked at ahead, and asks for the other package first.
    const c = makeDoc("c", "1.0.0");
    c.versions["1.1.0"] = { name: "c", version: "1.1.0", dependencies: { jsonstream: "*" } };
    serveSlowly({
      a: makeDoc("a", "1.0.0", { z: "*" }),
      z: makeDoc("z", "1.0.0", { JSONStream: "^1.0.0" }),
      b: makeDoc("b", "1.0.0", { c: "^1.0.0" }),
      c,
      JSONStream: makeDoc("JSONStream", "1.3.5"),
      jsonstream: makeDoc("jsonstream", "0.0.1"),
    });
    try {
      const deps = [
        { name: "a", versionSpec: "*" },
        { name: "b", versionSpec: "*" },
        { name: "c", versionSpec: "1.0.0" },
      ];
      const results = [...(await resolveDependencies(deps, { downloads: false })).values()];
      const found = results.find((r) => r.name === "JSONStream");
      assert.equal(found?.version, "1.3.5");
      assert.ok(results.every((r) => !r.error));
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("requests what a package needs without waiting for slower packages before it", async () => {
    const docs = {
      slow: makeDoc("slow", "1.0.0"),
      top: makeDoc("top", "1.0.0", { middle: "^1.0.0" }),
      middle: makeDoc("middle", "1.0.0", { bottom: "^1.0.0" }),
      bottom: makeDoc("bottom", "1.0.0"),
    };
    const orig = globalThis.fetch;
    let answerSlow;
    const requested = [];
    globalThis.fetch = async (url) => {
      const name = url.split("/").pop();
      requested.push(name);
      // "slow" comes first in npm's order and only answers after the deepest package was requested.
      if (name === "slow") await new Promise((resolve) => (answerSlow = resolve));
      if (name === "bottom") answerSlow();
      return { ok: true, status: 200, json: async () => docs[name] };
    };
    try {
      const deps = ["slow", "top"].map((name) => ({ name, versionSpec: "^1.0.0" }));
      const results = await resolveDependencies(deps, { downloads: false });
      assert.deepEqual([...results.keys()], ["slow", "top", "middle", "bottom"]);
      assert.deepEqual(requested, ["slow", "top", "middle", "bottom"]);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("resolveDependencies — download counts and unknown names", () => {
  it("does not send names that npm does not know to the count service", async () => {
    const orig = globalThis.fetch;
    const counted = [];
    globalThis.fetch = async (url) => {
      if (url.includes("api.npmjs.org")) {
        counted.push(url);
        return { ok: true, status: 200, json: async () => ({ downloads: 1 }) };
      }
      const name = url.split("/").pop();
      if (name === "acme-secret") return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => makeDoc(name, "1.0.0") };
    };
    try {
      await resolveDependencies(
        ["lodash", "acme-secret"].map((name) => ({ name, version: "1.0.0" })),
      );
      assert.deepEqual(counted, ["https://api.npmjs.org/downloads/point/last-month/lodash"]);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("says so when the counts could not be loaded", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async (url) =>
      url.includes("api.npmjs.org")
        ? { ok: false, status: 500 }
        : { ok: true, status: 200, json: async () => makeDoc("lodash", "1.0.0") };
    const messages = [];
    try {
      const results = await resolveDependencies([{ name: "lodash", version: "1.0.0" }], {
        onProgress: (message) => messages.push(message),
      });
      assert.equal(results.get("lodash@1.0.0").downloadsLastMonth, null);
      assert.ok(messages.some((m) => m.includes("download counts are missing")));
    } finally {
      globalThis.fetch = orig;
    }
  });
});
