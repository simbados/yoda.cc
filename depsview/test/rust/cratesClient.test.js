import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import { setResponseStore } from "../../src/util/http.js";
import {
  fetchCrateIndex,
  fetchCrateSpelling,
  fetchRecentDownloads,
  getReleaseDate,
  getFirstReleaseDate,
  getReleaseCount,
} from "../../src/rust/cratesClient.js";

describe("release dates from the index", () => {
  const dates = { "1.1.0": "2021-03-15", "1.0.0": "2019-06-01", "1.2.0": null };

  it("gives the date of one version, or unknown", () => {
    assert.equal(getReleaseDate(dates, "1.1.0"), "2021-03-15");
    for (const version of ["1.2.0", "9.9.9", "constructor"]) {
      assert.equal(getReleaseDate(dates, version), "unknown");
    }
  });

  it("finds the first release regardless of the order", () => {
    assert.equal(getFirstReleaseDate(dates), "2019-06-01");
    assert.equal(getFirstReleaseDate({ "1.0.0": null }), "unknown");
    assert.equal(getFirstReleaseDate({}), "unknown");
  });

  it("counts all versions", () => {
    assert.equal(getReleaseCount(dates), 3);
  });
});

describe("fetchRecentDownloads", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("asks for all crates in one request and keeps only valid counts", async () => {
    const urls = [];
    const counts = { a: 233815725, b: 12.9, c: 0, d: -5, e: null, f: "7" };
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      const crates = Object.entries(counts).map(([name, recent_downloads]) => ({
        name,
        recent_downloads,
      }));
      return { status: 200, ok: true, json: async () => ({ crates }) };
    };
    const found = await fetchRecentDownloads(["a", "b", "c", "d", "e", "f", "gone", "x&y=1"]);
    assert.deepEqual(Object.fromEntries(found), {
      a: 233815725,
      b: 12,
      c: 0,
      d: null,
      e: null,
      f: null,
    });
    assert.deepEqual(urls, [
      "https://crates.io/api/v1/crates?ids[]=a&ids[]=b&ids[]=c&ids[]=d&ids[]=e&ids[]=f&ids[]=gone&per_page=100",
    ]);
  });

  it("keeps the counts from the cache when the request for others fails", async () => {
    globalThis.fetch = async () => ({ status: 500, ok: false });
    setResponseStore({
      read: (url) => (url.includes("=a&") ? { freshUntil: Infinity, value: 7 } : null),
      write: () => {},
    });
    try {
      assert.deepEqual([...(await fetchRecentDownloads(["a", "b"]))], [["a", 7]]);
    } finally {
      setResponseStore(null);
    }
  });

  it("sends nothing when no name is valid", async () => {
    globalThis.fetch = async () => assert.fail("no request expected");
    assert.equal((await fetchRecentDownloads(["../a", ""])).size, 0);
  });
});

describe("fetchCrateIndex", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  /**
   * Answers every request with the same index file and records the URLs.
   * @param {Array<object>} entries
   * @returns {string[]}
   */
  function serveIndex(entries) {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      const text = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
      return { status: 200, ok: true, text: async () => text };
    };
    return urls;
  }

  it("reads features and dependencies, with the real name of renamed ones", async () => {
    serveIndex([
      {
        name: "a",
        vers: "1.0.0",
        pubtime: "2020-01-05T10:00:00Z",
        features: { default: ["std", null], bad: "std" },
        features2: { tls: ["dep:proto"] },
        deps: [
          { name: "proto", package: "a-proto", req: "^1", kind: "build", optional: true, features: ["x", 5], default_features: false },
          { name: "log", req: "^0.4", kind: null },
        ],
      },
    ]);
    assert.deepEqual(await fetchCrateIndex("a"), {
      name: "a",
      releases: [
        {
          version: "1.0.0",
          features: { default: ["std"], bad: [], tls: ["dep:proto"] },
          dependencies: [
            {
              name: "a-proto",
              localName: "proto",
              requirement: "^1",
              kind: "build",
              optional: true,
              features: ["x"],
              defaultFeatures: false,
            },
            {
              name: "log",
              localName: "log",
              requirement: "^0.4",
              kind: "normal",
              optional: false,
              features: [],
              defaultFeatures: true,
            },
          ],
        },
      ],
      dates: { "1.0.0": "2020-01-05" },
    });
  });

  it("leaves out yanked versions and entries in a newer format", async () => {
    serveIndex([
      { name: "a", vers: "1.0.0", deps: [] },
      { name: "a", vers: "1.1.0", deps: [], yanked: true },
      { name: "a", vers: "1.2.0", deps: [], v: 3 },
    ]);
    const { releases, dates } = await fetchCrateIndex("a");
    assert.deepEqual(releases.map((r) => r.version), ["1.0.0"]);
    // They were published all the same.
    assert.deepEqual(Object.keys(dates), ["1.0.0", "1.1.0", "1.2.0"]);
  });

  it("builds the index path from the length of the name", async () => {
    const urls = serveIndex([{ name: "x", vers: "1.0.0", deps: [] }]);
    for (const name of ["a", "cc", "syn", "Serde"]) await fetchCrateIndex(name);
    assert.deepEqual(
      urls.map((url) => new URL(url).pathname),
      ["/1/a", "/2/cc", "/3/s/syn", "/se/rd/serde"],
    );
  });

  it("uses the copy on GitHub and sends no headers from a web page", async () => {
    const requests = [];
    globalThis.fetch = async (url, { headers }) => {
      requests.push({ url: String(url), headers });
      return { status: 404, ok: false };
    };
    globalThis.document = {};
    try {
      await fetchCrateIndex("serde");
    } finally {
      delete globalThis.document;
    }
    assert.deepEqual(requests, [
      {
        url: "https://raw.githubusercontent.com/rust-lang/crates.io-index/master/se/rd/serde",
        headers: {},
      },
      { url: "https://crates.io/api/v1/crates/serde", headers: {} },
    ]);
    await fetchCrateIndex("serde");
    assert.match(requests.at(-1).headers["User-Agent"], /^depsview /);
  });

  it("returns null for an unknown crate and sends nothing for an invalid name", async () => {
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      return { status: 404, ok: false };
    };
    assert.equal(await fetchCrateIndex("../a"), null);
    assert.equal(requests, 0);
    assert.equal(await fetchCrateIndex("unknown"), null);
  });
});

describe("crates.io rate limit", () => {
  const origFetch = globalThis.fetch;
  // The client remembers when a host last answered, so every test starts an hour later.
  let now = 1_800_000_000_000;
  beforeEach(() => {
    now += 3_600_000;
    mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  });
  afterEach(() => {
    mock.timers.reset();
    globalThis.fetch = origFetch;
  });

  /**
   * Runs the clock until a promise settles.
   * @param {Promise<unknown>} promise
   * @returns {Promise<PromiseSettledResult<unknown>>}
   */
  async function runClock(promise) {
    let outcome;
    const settled = Promise.allSettled([promise]).then(([result]) => (outcome = result));
    for (let i = 0; i < 200 && !outcome; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(1000);
    }
    await settled;
    return outcome;
  }

  it("waits out a limit of more than a minute and reports the waits", async () => {
    const liftedAt = Date.now() + 70_000;
    globalThis.fetch = async () => {
      if (Date.now() < liftedAt) throw new TypeError("Failed to fetch");
      return { status: 200, ok: true, json: async () => ({ crate: { name: "a" } }) };
    };
    const waits = [];
    const { value } = await runClock(fetchCrateSpelling("a", { onRetry: (ms) => waits.push(ms) }));
    assert.equal(value, "a");
    assert.deepEqual(waits.slice(0, 4), [1000, 2000, 4000, 8000]);
  });

  it("does not wait long for download counts", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      return { status: 429, ok: false, headers: { get: () => "3600" } };
    };
    const startedAt = Date.now();
    const failures = [];
    const onFailure = (err) => failures.push(err.message);
    const { value } = await runClock(fetchRecentDownloads(["a"], { onFailure }));
    assert.equal(value.size, 0);
    assert.equal(failures.length, 1);
    assert.equal(attempts, 2);
    assert.ok(Date.now() - startedAt < 10_000);
  });

  it("stays patient while other requests get through", async () => {
    const attempts = { a: 0, b: 0 };
    globalThis.fetch = async (url) => {
      const name = String(url).at(-1);
      attempts[name] = (attempts[name] ?? 0) + 1;
      if (name !== "c") throw new TypeError("Failed to fetch");
      return { status: 404, ok: false };
    };
    const starved = fetchCrateSpelling("a");
    setTimeout(() => fetchCrateSpelling("c"), 60_000);
    await runClock(starved);
    await runClock(fetchCrateSpelling("b"));
    assert.deepEqual(attempts, { a: 8, b: 8, c: 1 });
    mock.timers.tick(120_000);
  });

  it("does not take an answer from the cache for a sign that the index can be reached", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new TypeError("Failed to fetch");
    };
    const value = { name: "kept", releases: [], dates: {} };
    setResponseStore({
      read: (url) => (url.endsWith("/kept") ? { freshUntil: Infinity, value } : null),
      write: () => {},
    });
    try {
      const failing = fetchCrateIndex("aaaa");
      setTimeout(() => fetchCrateIndex("kept"), 60_000);
      await runClock(failing);
      assert.equal(attempts, 8);
      await runClock(fetchCrateIndex("bbbb"));
      assert.equal(attempts, 9);
    } finally {
      setResponseStore(null);
    }
  });

  it("stops retrying later requests once crates.io stays unreachable", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new TypeError("Failed to fetch");
    };
    assert.equal((await runClock(fetchCrateSpelling("a"))).status, "rejected");
    assert.equal(attempts, 8);
    assert.equal((await runClock(fetchCrateSpelling("b"))).status, "rejected");
    assert.equal(attempts, 9);
  });
});
