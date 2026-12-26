import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";

import { resolveDependencies } from "../../src/rust/depResolver.js";

/**
 * Builds a minimal Response-shaped object for fetch mocking.
 * @param {number} status
 * @param {object} body
 */
function mockResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

/**
 * Builds an index file.
 * @param {string} name
 * @param {Record<string, object>} releases - version → index fields
 * @returns {{ status: number, ok: boolean, headers: object, text: () => Promise<string> }}
 */
function indexResponse(name, releases) {
  const lines = Object.entries(releases).map(([vers, fields]) =>
    JSON.stringify({ name, vers, deps: [], features: {}, yanked: false, ...fields }),
  );
  return { ...mockResponse(200, {}), text: async () => `${lines.join("\n")}\n` };
}

describe("rust resolveDependencies", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("resolves an empty input array to an empty Map", async () => {
    const results = await resolveDependencies([]);
    assert.ok(results instanceof Map);
    assert.equal(results.size, 0);
  });

  it("returns lockfile-mode metadata for a crate with an exact version", async () => {
    globalThis.fetch = async () =>
      mockResponse(200, {
        crate: { id: "serde", name: "serde" },
        versions: [
          { num: "1.0.197", created_at: "2024-02-01T00:00:00Z", yanked: false },
          { num: "1.0.0", created_at: "2017-04-20T00:00:00Z", yanked: false },
        ],
      });

    const results = await resolveDependencies([{ name: "serde", version: "1.0.197" }]);
    const r = results.get("serde@1.0.197");
    assert.equal(r.name, "serde");
    assert.equal(r.version, "1.0.197");
    assert.equal(r.releaseDate, "2024-02-01");
    assert.equal(r.firstReleaseDate, "2017-04-20");
    assert.equal(r.releaseCount, 2);
    assert.equal(r.downloadsLastMonth, null);
    assert.equal(r.link, "https://crates.io/crates/serde/1.0.197");
    assert.equal(r.error, undefined);
  });

  it("populates downloadsLastMonth from the crate recent_downloads on the success path", async () => {
    globalThis.fetch = async () =>
      mockResponse(200, {
        crate: { id: "serde", name: "serde", recent_downloads: 233815725 },
        versions: [{ num: "1.0.197", created_at: "2024-02-01T00:00:00Z", yanked: false }],
      });

    const results = await resolveDependencies([{ name: "serde", version: "1.0.197" }]);
    const r = results.get("serde@1.0.197");
    assert.equal(r.downloadsLastMonth, 233815725);
    assert.equal(r.error, undefined);
  });

  it("populates downloadsLastMonth on the no-version-match path", async () => {
    globalThis.fetch = async (url) => {
      if (String(url).startsWith("https://index.")) return indexResponse("serde", { "1.0.0": {} });
      return mockResponse(200, {
        crate: { id: "serde", name: "serde", recent_downloads: 42 },
        versions: [{ num: "1.0.0", created_at: "2017-04-20T00:00:00Z", yanked: false }],
      });
    };

    const results = await resolveDependencies([{ name: "serde", versionSpec: "99.0.0" }]);
    const r = results.get("serde");
    assert.equal(r.version, "not found");
    assert.ok(r.error.includes("No version matching"));
    assert.equal(r.downloadsLastMonth, 42);
  });

  it("records an error entry when the crate is not found", async () => {
    globalThis.fetch = async () => mockResponse(404, {});

    const results = await resolveDependencies([{ name: "nonexistent", version: "9.9.9" }]);
    const r = results.get("nonexistent@9.9.9");
    assert.equal(r.error, "Crate not found on crates.io");
    assert.equal(r.releaseDate, "unknown");
    assert.equal(r.releaseCount, 0);
    assert.equal(r.downloadsLastMonth, null);
  });
});

/**
 * Serves a small made-up crates.io.
 * @param {Record<string, Record<string, object>>} registry - crate name → version → index fields
 * @returns {string[]} the URLs requested so far
 */
function serveRegistry(registry) {
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    const name = String(url).split("/").at(-1);
    const releases = Object.hasOwn(registry, name) ? registry[name] : null;
    if (!releases) return mockResponse(404, {});
    if (String(url).startsWith("https://index.crates.io/")) return indexResponse(name, releases);
    return mockResponse(200, {
      crate: { id: name, name },
      versions: Object.keys(releases).map((num) => ({ num, created_at: "2024-01-01T00:00:00Z" })),
    });
  };
  return requested;
}

/**
 * Builds a dependency entry the way the index writes it.
 * @param {string} name - local name; `package` holds the real one when renamed
 * @param {object} [fields]
 * @returns {object}
 */
function dep(name, fields = {}) {
  return { name, req: "^1", kind: "normal", optional: false, default_features: true, ...fields };
}

/**
 * Resolves requirements and lists what was found.
 * @param {Array<object>} roots
 * @returns {Promise<string[]>} sorted `name@version` entries
 */
async function listCrates(roots) {
  const results = await resolveDependencies(roots);
  return [...results.values()].map((r) => `${r.name}@${r.version}`).sort();
}

describe("rust resolveDependencies from requirements", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  const optional = (name, more) => dep(name, { optional: true, ...more });

  it("follows optional dependencies that default features switch on", async () => {
    serveRegistry({
      app: {
        "1.0.0": {
          features: { default: ["color"], color: ["dep:paint"], extra: ["dep:unused"] },
          deps: [optional("paint"), optional("unused"), dep("tests", { kind: "dev" })],
        },
      },
      paint: { "1.0.0": {} },
    });
    assert.deepEqual(await listCrates([{ name: "app", versionSpec: "1" }]), [
      "app@1.0.0",
      "paint@1.0.0",
    ]);
    assert.deepEqual(
      await listCrates([{ name: "app", versionSpec: "1", defaultFeatures: false }]),
      ["app@1.0.0"],
    );
  });

  it("passes features on to a renamed dependency under its local name", async () => {
    serveRegistry({
      app: {
        "1.0.0": {
          features: { net: ["wire/tls", "weak?/tls", "plain"] },
          deps: [
            optional("wire", { package: "wire-core" }),
            optional("weak"),
            optional("plain"),
          ],
        },
      },
      "wire-core": { "1.0.0": { features: { tls: ["dep:keys"] }, deps: [optional("keys")] } },
      weak: { "1.0.0": {} },
      plain: { "1.0.0": {} },
      keys: { "1.0.0": {} },
    });
    assert.deepEqual(await listCrates([{ name: "app", versionSpec: "1", features: ["net"] }]), [
      "app@1.0.0",
      "keys@1.0.0",
      "plain@1.0.0",
      "weak@1.0.0",
      "wire-core@1.0.0",
    ]);
  });

  it("adds up features that different crates ask for, even in a cycle", async () => {
    serveRegistry({
      a: { "1.0.0": { deps: [dep("shared", { features: ["one"] }), dep("b")] } },
      b: { "1.0.0": { deps: [dep("shared", { features: ["two"] })] } },
      shared: {
        "1.0.0": {
          features: { one: ["two"], two: ["dep:extra"] },
          deps: [optional("extra")],
        },
      },
      extra: { "1.0.0": { deps: [dep("a")] } },
    });
    assert.deepEqual(await listCrates([{ name: "a", versionSpec: "1" }]), [
      "a@1.0.0",
      "b@1.0.0",
      "extra@1.0.0",
      "shared@1.0.0",
    ]);
  });

  it("shares one version between compatible requirements and splits incompatible ones", async () => {
    serveRegistry({
      a: { "1.0.0": { deps: [dep("lib", { req: "^1.0" }), dep("old", { req: "^1" })] } },
      old: { "1.0.0": { deps: [dep("lib", { req: "=1.2.0" }), dep("lib", { req: "^0.3" })] } },
      lib: { "1.4.0": {}, "1.2.0": {}, "0.3.7": {} },
    });
    const results = await resolveDependencies([{ name: "a", versionSpec: "1" }]);
    const libs = [...results.values()].filter((r) => r.name === "lib").map((r) => r.version);
    assert.deepEqual(libs.sort(), ["0.3.7", "1.2.0"]);
    assert.ok(results.has("lib"));
    assert.equal(results.get("a").direct, true);
    assert.equal(results.get("lib").direct, false);
  });

  it("asks crates.io for each crate and version only once", async () => {
    const requested = serveRegistry({
      a: { "1.0.0": { deps: [dep("c"), dep("b")] } },
      b: { "1.0.0": { deps: [dep("c")] } },
      c: { "1.0.0": {} },
    });
    await resolveDependencies([
      { name: "a", versionSpec: "1" },
      { name: "b", versionSpec: "1" },
    ]);
    assert.equal(new Set(requested).size, requested.length);
    assert.equal(requested.length, 6);
    assert.equal(requested.filter((url) => url.startsWith("https://index.crates.io/1/")).length, 3);
  });

  it("still lists a crate when only its release dates could not be loaded", async () => {
    serveRegistry({ a: { "1.0.0": { deps: [dep("b")] } }, b: { "1.0.0": {} } });
    const serve = globalThis.fetch;
    globalThis.fetch = async (url) =>
      String(url).endsWith("/crates/a") ? mockResponse(500, {}) : serve(url);
    const results = await resolveDependencies([{ name: "a", versionSpec: "1" }]);
    assert.equal(results.get("a").version, "1.0.0");
    assert.match(results.get("a").error, /HTTP 500/);
    assert.equal(results.get("b").error, undefined);
  });

  it("finds a crate that is spelled with - instead of _", async () => {
    serveRegistry({ my_crate: { "1.0.0": {} } });
    const serve = globalThis.fetch;
    globalThis.fetch = async (url) =>
      serve(String(url).replace("/api/v1/crates/my-crate", "/api/v1/crates/my_crate"));
    assert.deepEqual(await listCrates([{ name: "my-crate", versionSpec: "1" }]), [
      "my_crate@1.0.0",
    ]);
  });

  it("warns about requirements that contradict each other", async () => {
    serveRegistry({ a: { "1.5.0": {}, "1.4.0": {} } });
    const messages = [];
    await resolveDependencies(
      [
        { name: "a", versionSpec: "=1.5.0" },
        { name: "a", versionSpec: "=1.4.0" },
      ],
      { onProgress: (message) => messages.push(message) },
    );
    assert.ok(messages.some((m) => m.includes("contradict each other (1.5.0, 1.4.0)")));
  });

  it("does not report a failed request as a missing crate", async () => {
    globalThis.fetch = async () => mockResponse(500, {});
    const declared = await resolveDependencies([{ name: "a", versionSpec: "1" }]);
    const locked = await resolveDependencies([{ name: "a", version: "1.0.0" }]);
    assert.match(declared.get("a").error, /HTTP 500/);
    assert.match(locked.get("a@1.0.0").error, /HTTP 500/);
  });

  it("warns about a requested feature that does not exist", async () => {
    serveRegistry({ a: { "1.0.0": {} } });
    const messages = [];
    await resolveDependencies([{ name: "a", versionSpec: "1", features: ["dervie"] }], {
      onProgress: (message) => messages.push(message),
    });
    assert.ok(messages.some((m) => m.includes("a 1.0.0 does not have the requested features: dervie")));
  });

  it("copes with feature names that exist on every object", async () => {
    serveRegistry({
      a: {
        "1.0.0": {
          features: { default: ["constructor", "__proto__", "toString/valueOf"] },
          deps: [optional("constructor")],
        },
      },
      constructor: { "1.0.0": {} },
    });
    assert.deepEqual(await listCrates([{ name: "a", versionSpec: "1" }]), [
      "a@1.0.0",
      "constructor@1.0.0",
    ]);
  });

  it("lists the packages each crate needs, including ones that were not found", async () => {
    const dep = (name, req) => ({ name, req, features: [], default_features: true, kind: "normal" });
    const index = {
      app: { "1.0.0": { deps: [dep("rand", "^0.7"), dep("lib", "^1"), dep("gone", "^1")] } },
      lib: { "1.0.0": { deps: [dep("rand", "^0.9")] } },
      rand: { "0.7.3": {}, "0.9.0": {} },
    };
    globalThis.fetch = async (url) => {
      const name = String(url).split("/").pop();
      if (!index[name]) return mockResponse(404, {});
      if (String(url).includes("index")) return indexResponse(name, index[name]);
      const versions = Object.keys(index[name]).map((num) => ({ num, yanked: false }));
      return mockResponse(200, { crate: { id: name, name }, versions });
    };

    const results = [
      ...(await resolveDependencies([{ name: "app", versionSpec: null }])).values(),
    ];
    const needs = Object.fromEntries(
      results.map((r) => [`${r.name}@${r.version}`, r.dependencies]),
    );
    assert.deepEqual(needs["app@1.0.0"], ["rand@0.7.3", "lib@1.0.0", "gone@^1"]);
    assert.deepEqual(needs["lib@1.0.0"], ["rand@0.9.0"]);
    assert.deepEqual(needs["gone@^1"], []);
    assert.deepEqual(
      results.filter((r) => r.direct).map((r) => r.name),
      ["app"],
    );
    assert.ok(results.every((r) => !("needs" in r)));
  });
});
