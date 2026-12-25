import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import {
  fetchCrateInfo,
  fetchCrateIndex,
  getReleaseDate,
  getFirstReleaseDate,
  getReleaseCount,
  getRecentDownloads,
} from "../../src/rust/cratesClient.js";

// ── getReleaseDate ────────────────────────────────────────────────────────────

describe("getReleaseDate", () => {
  const versions = [
    { num: "1.0.0", created_at: "2020-01-05T10:00:00Z" },
    { num: "1.1.0", created_at: "2021-03-15T12:00:00Z" },
  ];

  it("returns the YYYY-MM-DD date for a matching version", () => {
    assert.equal(getReleaseDate(versions, "1.1.0"), "2021-03-15");
  });

  it("returns unknown when the version is not present", () => {
    assert.equal(getReleaseDate(versions, "9.9.9"), "unknown");
  });

  it("returns unknown when created_at is missing", () => {
    assert.equal(getReleaseDate([{ num: "1.0.0" }], "1.0.0"), "unknown");
  });

  it("returns unknown when versions is not an array", () => {
    assert.equal(getReleaseDate(null, "1.0.0"), "unknown");
  });
});

// ── getFirstReleaseDate ───────────────────────────────────────────────────────

describe("getFirstReleaseDate", () => {
  it("returns the earliest created_at regardless of array order", () => {
    const versions = [
      { created_at: "2021-03-15T12:00:00Z" },
      { created_at: "2019-06-01T00:00:00Z" },
      { created_at: "2020-01-05T10:00:00Z" },
    ];
    assert.equal(getFirstReleaseDate(versions), "2019-06-01");
  });

  it("returns unknown for an empty array", () => {
    assert.equal(getFirstReleaseDate([]), "unknown");
  });

  it("returns unknown when no entry has a created_at", () => {
    assert.equal(getFirstReleaseDate([{ num: "1.0.0" }]), "unknown");
  });

  it("returns unknown when versions is not an array", () => {
    assert.equal(getFirstReleaseDate(undefined), "unknown");
  });
});

// ── getReleaseCount ───────────────────────────────────────────────────────────

describe("getReleaseCount", () => {
  it("counts only non-yanked versions", () => {
    const versions = [
      { num: "1.0.0", yanked: false },
      { num: "1.1.0", yanked: true },
      { num: "1.2.0" },
    ];
    assert.equal(getReleaseCount(versions), 2);
  });

  it("returns 0 for an empty array", () => {
    assert.equal(getReleaseCount([]), 0);
  });

  it("returns 0 when versions is not an array", () => {
    assert.equal(getReleaseCount(null), 0);
  });
});

// ── getRecentDownloads ────────────────────────────────────────────────────────

describe("getRecentDownloads", () => {
  it("returns the recent_downloads count as-is for a non-negative integer", () => {
    assert.equal(getRecentDownloads({ recent_downloads: 233815725 }), 233815725);
  });

  it("returns null when recent_downloads is missing", () => {
    assert.equal(getRecentDownloads({}), null);
  });

  it("returns null when recent_downloads is null", () => {
    assert.equal(getRecentDownloads({ recent_downloads: null }), null);
  });

  it("returns null when recent_downloads is negative", () => {
    assert.equal(getRecentDownloads({ recent_downloads: -5 }), null);
  });

  it("floors a floating-point recent_downloads value", () => {
    assert.equal(getRecentDownloads({ recent_downloads: 12.9 }), 12);
  });

  it("returns null when crate is null", () => {
    assert.equal(getRecentDownloads(null), null);
  });

  it("returns null when crate is a non-object", () => {
    assert.equal(getRecentDownloads("serde"), null);
    assert.equal(getRecentDownloads(42), null);
    assert.equal(getRecentDownloads(undefined), null);
  });

  it("returns null when recent_downloads is NaN", () => {
    assert.equal(getRecentDownloads({ recent_downloads: NaN }), null);
  });

  it("returns null when recent_downloads is Infinity", () => {
    assert.equal(getRecentDownloads({ recent_downloads: Infinity }), null);
  });

  it("returns 0 when recent_downloads is exactly 0", () => {
    assert.equal(getRecentDownloads({ recent_downloads: 0 }), 0);
  });
});

// ── fetchCrateInfo — crate-name validation ────────────────────────────────────

describe("fetchCrateInfo", () => {
  let origFetch;
  beforeEach(() => {
    origFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("returns null without fetching for a name with illegal characters", async () => {
    let fetched = false;
    globalThis.fetch = async () => {
      fetched = true;
      return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) };
    };
    const result = await fetchCrateInfo("bad/name");
    assert.equal(result, null);
    assert.equal(fetched, false);
  });

  it("returns null without fetching for a name with a slash or dot", async () => {
    let fetched = false;
    globalThis.fetch = async () => {
      fetched = true;
      return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) };
    };
    assert.equal(await fetchCrateInfo("foo.bar"), null);
    assert.equal(await fetchCrateInfo("../etc/passwd"), null);
    assert.equal(fetched, false);
  });

  it("returns null for an empty crate name", async () => {
    let fetched = false;
    globalThis.fetch = async () => {
      fetched = true;
      return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({}) };
    };
    assert.equal(await fetchCrateInfo(""), null);
    assert.equal(fetched, false);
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
    });
  });

  it("leaves out yanked versions and entries in a newer format", async () => {
    serveIndex([
      { name: "a", vers: "1.0.0", deps: [] },
      { name: "a", vers: "1.1.0", deps: [], yanked: true },
      { name: "a", vers: "1.2.0", deps: [], v: 3 },
    ]);
    const { releases } = await fetchCrateIndex("a");
    assert.deepEqual(releases.map((r) => r.version), ["1.0.0"]);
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
      return { status: 200, ok: true, json: async () => ({ crate: { name: "a" }, versions: [] }) };
    };
    const waits = [];
    const { value } = await runClock(fetchCrateInfo("a", { onRetry: (ms) => waits.push(ms) }));
    assert.equal(value.crate.name, "a");
    assert.deepEqual(waits.slice(0, 4), [1000, 2000, 4000, 8000]);
  });

  it("stays patient while other requests get through", async () => {
    const attempts = { a: 0, b: 0 };
    globalThis.fetch = async (url) => {
      const name = String(url).at(-1);
      attempts[name] = (attempts[name] ?? 0) + 1;
      if (name !== "c") throw new TypeError("Failed to fetch");
      return { status: 404, ok: false };
    };
    const starved = fetchCrateInfo("a");
    setTimeout(() => fetchCrateInfo("c"), 60_000);
    await runClock(starved);
    await runClock(fetchCrateInfo("b"));
    assert.deepEqual(attempts, { a: 8, b: 8, c: 1 });
    mock.timers.tick(120_000);
  });

  it("stops retrying later requests once crates.io stays unreachable", async () => {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new TypeError("Failed to fetch");
    };
    assert.equal((await runClock(fetchCrateInfo("a"))).status, "rejected");
    assert.equal(attempts, 8);
    assert.equal((await runClock(fetchCrateInfo("b"))).status, "rejected");
    assert.equal(attempts, 9);
  });
});
