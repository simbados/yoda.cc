/**
 * Tests for the pure utility functions exported from web/app.js.
 * DOM-manipulation functions (renderResults, appendProgress, etc.) require a
 * browser environment and cannot be tested with the Node.js test runner.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatNumber,
  daysSince,
  formatDaysAgo,
  sortResults,
  sortResultsBy,
  collectEnrichmentPackages,
  detectEcosystem,
  detectEcosystems,
  ECOSYSTEM_ORDER,
  ecosystemForFilename,
  getExamplePreset,
  safePackageLink,
  describePaths,
  shortenPath,
  importLocal,
} from "../web/app.js";

// ── formatNumber ───────────────────────────────────────────────────────────────

describe("formatNumber", () => {
  it('returns "–" for null', () => {
    assert.equal(formatNumber(null), "–");
  });

  it('returns "–" for undefined', () => {
    assert.equal(formatNumber(undefined), "–");
  });

  it("formats 0 as a string", () => {
    assert.equal(formatNumber(0), "0");
  });

  it("formats a plain integer without separators", () => {
    assert.equal(formatNumber(42), "42");
  });

  it("formats a four-digit number with a thousand separator", () => {
    // toLocaleString output is locale-dependent, so just check it contains the digits
    const result = formatNumber(1234);
    assert.match(result, /1.234/); // "." matches any separator character (comma or period)
  });

  it("formats a large number with separators", () => {
    const result = formatNumber(1_234_567);
    assert.match(result, /1.234.567/);
  });
});

// ── daysSince ──────────────────────────────────────────────────────────────────

describe("daysSince", () => {
  it('returns Infinity for the sentinel value "unknown"', () => {
    assert.equal(daysSince("unknown"), Infinity);
  });

  it("returns Infinity for null", () => {
    assert.equal(daysSince(null), Infinity);
  });

  it("returns Infinity for undefined", () => {
    assert.equal(daysSince(undefined), Infinity);
  });

  it("returns Infinity for an empty string", () => {
    assert.equal(daysSince(""), Infinity);
  });

  it("returns Infinity for an unparseable string", () => {
    assert.equal(daysSince("not-a-date"), Infinity);
  });

  it("returns 0 for today", () => {
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(daysSince(today), 0);
  });

  it("returns a positive integer for a past date", () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    assert.equal(daysSince(threeDaysAgo), 3);
  });

  it("returns a large number for an old date", () => {
    assert.ok(daysSince("2011-01-01") > 3000);
  });
});

describe("formatDaysAgo", () => {
  const ago = (days) => new Date(Date.now() - days * 86_400_000 - 1000).toISOString();

  it("returns 'today' for a date from the current moment", () => {
    assert.equal(formatDaysAgo(new Date().toISOString(), "x"), "today");
  });

  it("returns 'today' for a future date", () => {
    assert.equal(formatDaysAgo(new Date(Date.now() + 5 * 86_400_000).toISOString(), "x"), "today");
  });

  it("returns '1 day ago' for a date one day in the past", () => {
    assert.equal(formatDaysAgo(ago(1), "x"), "1 day ago");
  });

  it("returns 'N days ago' for a date several days in the past", () => {
    assert.equal(formatDaysAgo(ago(12), "x"), "12 days ago");
  });

  it("returns the fallback for null", () => {
    assert.equal(formatDaysAgo(null, "fb"), "fb");
  });

  it("returns the fallback for undefined", () => {
    assert.equal(formatDaysAgo(undefined, "fb"), "fb");
  });

  it("returns the fallback for an empty string", () => {
    assert.equal(formatDaysAgo("", "fb"), "fb");
  });

  it("returns the fallback for 'unknown'", () => {
    assert.equal(formatDaysAgo("unknown", "fb"), "fb");
  });

  it("returns the fallback for an unparseable date", () => {
    assert.equal(formatDaysAgo("not-a-date", "fb"), "fb");
  });
});

// ── sortResults ────────────────────────────────────────────────────────────────

describe("sortResults", () => {
  it("returns an empty array for an empty Map", () => {
    assert.deepEqual(sortResults(new Map()), []);
  });

  it("returns a single-entry array unchanged", () => {
    const map = new Map([["a", { name: "alpha", releaseDate: "2024-01-01" }]]);
    assert.equal(sortResults(map).length, 1);
    assert.equal(sortResults(map)[0].name, "alpha");
  });

  it("sorts newest release date first", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "2023-01-01" }],
      ["b", { name: "beta", releaseDate: "2024-06-01" }],
      ["c", { name: "gamma", releaseDate: "2022-03-15" }],
    ]);
    const sorted = sortResults(map);
    assert.equal(sorted[0].name, "beta");
    assert.equal(sorted[1].name, "alpha");
    assert.equal(sorted[2].name, "gamma");
  });

  it("breaks ties alphabetically by name", () => {
    const map = new Map([
      ["b", { name: "beta", releaseDate: "2024-01-01" }],
      ["a", { name: "alpha", releaseDate: "2024-01-01" }],
    ]);
    const sorted = sortResults(map);
    assert.equal(sorted[0].name, "alpha");
    assert.equal(sorted[1].name, "beta");
  });

  it('sinks "unknown" release dates to the bottom', () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "unknown" }],
      ["b", { name: "beta", releaseDate: "2024-01-01" }],
      ["c", { name: "gamma", releaseDate: "2023-06-01" }],
    ]);
    const sorted = sortResults(map);
    assert.equal(sorted[2].name, "alpha");
  });

  it('sorts multiple "unknown" entries alphabetically among themselves', () => {
    const map = new Map([
      ["b", { name: "zeta", releaseDate: "unknown" }],
      ["a", { name: "alpha", releaseDate: "unknown" }],
      ["c", { name: "mu", releaseDate: "unknown" }],
    ]);
    const sorted = sortResults(map);
    assert.equal(sorted[0].name, "alpha");
    assert.equal(sorted[1].name, "mu");
    assert.equal(sorted[2].name, "zeta");
  });

  it("does not mutate the input Map", async () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "2023-01-01" }],
      ["b", { name: "beta", releaseDate: "2024-01-01" }],
    ]);
    const originalOrder = [...map.values()].map((v) => v.name);
    sortResults(map);
    const afterOrder = [...map.values()].map((v) => v.name);
    assert.deepEqual(originalOrder, afterOrder);
  });
});

// ── sortResultsBy ──────────────────────────────────────────────────────────────

describe("sortResultsBy — string columns", () => {
  it("sorts name ascending", () => {
    const map = new Map([
      ["z", { name: "zeta", version: "1.0.0", releaseDate: "2024-01-01" }],
      ["a", { name: "alpha", version: "1.0.0", releaseDate: "2024-01-01" }],
      ["m", { name: "mu", version: "1.0.0", releaseDate: "2024-01-01" }],
    ]);
    const sorted = sortResultsBy(map, "name", "asc");
    assert.equal(sorted[0].name, "alpha");
    assert.equal(sorted[1].name, "mu");
    assert.equal(sorted[2].name, "zeta");
  });

  it("sorts name descending", () => {
    const map = new Map([
      ["a", { name: "alpha", version: "1.0.0", releaseDate: "2024-01-01" }],
      ["z", { name: "zeta", version: "1.0.0", releaseDate: "2024-01-01" }],
    ]);
    const sorted = sortResultsBy(map, "name", "desc");
    assert.equal(sorted[0].name, "zeta");
    assert.equal(sorted[1].name, "alpha");
  });
});

describe("sortResultsBy — date columns", () => {
  it("sorts releaseDate descending (newest first)", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "2022-01-01" }],
      ["b", { name: "beta", releaseDate: "2024-06-01" }],
      ["c", { name: "gamma", releaseDate: "2023-03-15" }],
    ]);
    const sorted = sortResultsBy(map, "releaseDate", "desc");
    assert.equal(sorted[0].name, "beta");
    assert.equal(sorted[1].name, "gamma");
    assert.equal(sorted[2].name, "alpha");
  });

  it("sorts releaseDate ascending (oldest first)", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "2022-01-01" }],
      ["b", { name: "beta", releaseDate: "2024-06-01" }],
    ]);
    const sorted = sortResultsBy(map, "releaseDate", "asc");
    assert.equal(sorted[0].name, "alpha");
    assert.equal(sorted[1].name, "beta");
  });

  it("sinks unknown releaseDate to the bottom regardless of direction", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "unknown" }],
      ["b", { name: "beta", releaseDate: "2024-01-01" }],
    ]);
    const descSorted = sortResultsBy(map, "releaseDate", "desc");
    assert.equal(descSorted[1].name, "alpha", "unknown sinks in desc");
    const ascSorted = sortResultsBy(map, "releaseDate", "asc");
    assert.equal(ascSorted[1].name, "alpha", "unknown sinks in asc");
  });

  it("sorts firstReleaseDate column", () => {
    const map = new Map([
      ["a", { name: "alpha", firstReleaseDate: "2015-01-01" }],
      ["b", { name: "beta", firstReleaseDate: "2020-06-01" }],
    ]);
    const sorted = sortResultsBy(map, "firstReleaseDate", "desc");
    assert.equal(sorted[0].name, "beta");
    assert.equal(sorted[1].name, "alpha");
  });
});

describe("sortResultsBy — numeric columns", () => {
  it("sorts releaseCount descending", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseCount: 10 }],
      ["b", { name: "beta", releaseCount: 50 }],
      ["c", { name: "gamma", releaseCount: 5 }],
    ]);
    const sorted = sortResultsBy(map, "releaseCount", "desc");
    assert.equal(sorted[0].name, "beta");
    assert.equal(sorted[2].name, "gamma");
  });

  it("sorts releaseCount ascending", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseCount: 10 }],
      ["b", { name: "beta", releaseCount: 50 }],
    ]);
    const sorted = sortResultsBy(map, "releaseCount", "asc");
    assert.equal(sorted[0].name, "alpha");
    assert.equal(sorted[1].name, "beta");
  });

  it("sinks null downloadsLastMonth to the bottom", () => {
    const map = new Map([
      ["a", { name: "alpha", downloadsLastMonth: null }],
      ["b", { name: "beta", downloadsLastMonth: 1000 }],
    ]);
    const sorted = sortResultsBy(map, "downloadsLastMonth", "desc");
    assert.equal(sorted[1].name, "alpha", "null sinks regardless of direction");
  });
});

describe("sortResultsBy — does not mutate input Map", () => {
  it("returns a new array leaving the Map unchanged", () => {
    const map = new Map([
      ["a", { name: "alpha", releaseDate: "2022-01-01" }],
      ["b", { name: "beta", releaseDate: "2024-01-01" }],
    ]);
    const originalKeys = [...map.keys()];
    sortResultsBy(map, "releaseDate", "desc");
    assert.deepEqual([...map.keys()], originalKeys);
  });
});

// ── detectEcosystem ────────────────────────────────────────────────────────────
//
// IMPORTANT: detectEcosystem returns null when no recognised files exist at the
// root level. Callers MUST fall back to 'python' in that case (using ?? 'python')
// so that parseGithubDependencies can run its depth-2 traversal and find nested
// dep files such as the manifest.json in Home Assistant integrations located at
// custom_components/<name>/manifest.json.
// Removing that fallback causes HA integration repos to fail with "Could not
// detect ecosystem" even though the dep file is reachable via traversal.

describe("detectEcosystem", () => {
  it("detects npm from package-lock.json", () => {
    const listing = [{ name: "package-lock.json", type: "file" }];
    assert.equal(detectEcosystem(listing), "npm");
  });

  it("detects npm from pnpm-lock.yaml", () => {
    const listing = [{ name: "pnpm-lock.yaml", type: "file" }];
    assert.equal(detectEcosystem(listing), "npm");
  });

  it("detects npm from package.json", () => {
    const listing = [{ name: "package.json", type: "file" }];
    assert.equal(detectEcosystem(listing), "npm");
  });

  it("npm takes precedence over python when both present", () => {
    const listing = [
      { name: "package.json", type: "file" },
      { name: "requirements.txt", type: "file" },
    ];
    assert.equal(detectEcosystem(listing), "npm");
  });

  it("detects go from go.sum", () => {
    const listing = [{ name: "go.sum", type: "file" }];
    assert.equal(detectEcosystem(listing), "go");
  });

  it("detects go from go.mod", () => {
    const listing = [{ name: "go.mod", type: "file" }];
    assert.equal(detectEcosystem(listing), "go");
  });

  it("npm takes precedence over go when both present", () => {
    const listing = [
      { name: "package.json", type: "file" },
      { name: "go.mod", type: "file" },
    ];
    assert.equal(detectEcosystem(listing), "npm");
  });

  it("go takes precedence over python when both present", () => {
    const listing = [
      { name: "go.mod", type: "file" },
      { name: "requirements.txt", type: "file" },
    ];
    assert.equal(detectEcosystem(listing), "go");
  });

  it("detects python from pyproject.toml", () => {
    const listing = [{ name: "pyproject.toml", type: "file" }];
    assert.equal(detectEcosystem(listing), "python");
  });

  it("detects python from requirements.txt", () => {
    const listing = [{ name: "requirements.txt", type: "file" }];
    assert.equal(detectEcosystem(listing), "python");
  });

  it("detects python from requirements_all.txt", () => {
    const listing = [{ name: "requirements_all.txt", type: "file" }];
    assert.equal(detectEcosystem(listing), "python");
  });

  it("detects python from manifest.json", () => {
    const listing = [{ name: "manifest.json", type: "file" }];
    assert.equal(detectEcosystem(listing), "python");
  });

  it("detects python from setup.cfg", () => {
    const listing = [{ name: "setup.cfg", type: "file" }];
    assert.equal(detectEcosystem(listing), "python");
  });

  it("detects python from Pipfile", () => {
    const listing = [{ name: "Pipfile", type: "file" }];
    assert.equal(detectEcosystem(listing), "python");
  });

  // ── HA regression guard ──────────────────────────────────────────────────
  // A Home Assistant integration repo has manifest.json at
  // custom_components/<name>/manifest.json — two levels below the repo root.
  // detectEcosystem only sees the root listing, so it must return null here.
  // The CALLER must apply ?? 'python' so that parseGithubDependencies runs
  // its depth-2 traversal and finds the nested manifest.json.
  // If this test starts failing the fallback may have been removed.

  it("returns null for a HA-style root listing (only custom_components dir)", () => {
    const listing = [
      { name: "custom_components", type: "dir" },
      { name: "README.md", type: "file" },
      { name: ".github", type: "dir" },
    ];
    assert.equal(detectEcosystem(listing), null);
  });

  it("returns null for an empty listing", () => {
    assert.equal(detectEcosystem([]), null);
  });

  it("returns null when only unrecognised files and dirs are present", () => {
    const listing = [
      { name: "src", type: "dir" },
      { name: "README.md", type: "file" },
      { name: "LICENSE", type: "file" },
    ];
    assert.equal(detectEcosystem(listing), null);
  });
});

// ── detectEcosystems (multi-valued) ──────────────────────────────────────────

describe("detectEcosystems", () => {
  it("returns every ecosystem present in the listing", () => {
    const listing = [
      { name: "package.json", type: "file" },
      { name: "go.mod", type: "file" },
      { name: "requirements.txt", type: "file" },
    ];
    const set = detectEcosystems(listing);
    assert.equal(set.size, 3);
    assert.ok(set.has("npm"));
    assert.ok(set.has("go"));
    assert.ok(set.has("python"));
  });

  it("returns a single-element set when only one ecosystem is present", () => {
    const listing = [{ name: "go.sum", type: "file" }];
    const set = detectEcosystems(listing);
    assert.deepEqual([...set], ["go"]);
  });

  it("returns an empty set when no recognised files are present", () => {
    assert.equal(detectEcosystems([]).size, 0);
  });
});

describe("ECOSYSTEM_ORDER", () => {
  it("is the fixed npm → python → go → rust sequence", () => {
    assert.deepEqual(ECOSYSTEM_ORDER, ["npm", "python", "go", "rust"]);
  });
});

describe("sortResultsBy — depsDevSeverity", () => {
  const map = new Map([
    ["a", { name: "alpha", depsDevSeverity: 3 }],
    ["b", { name: "beta", depsDevSeverity: null }],
    ["c", { name: "gamma", depsDevSeverity: 7 }],
    ["d", { name: "delta", depsDevSeverity: 0 }],
    ["e", { name: "epsilon" }],
  ]);

  it("sorts depsDevSeverity numerically descending with nulls last", () => {
    const sorted = sortResultsBy(map, "depsDevSeverity", "desc").map((r) => r.name);
    assert.deepEqual(sorted.slice(0, 3), ["gamma", "alpha", "delta"]);
    assert.deepEqual(sorted.slice(3).sort(), ["beta", "epsilon"]);
  });

  it("sorts depsDevSeverity numerically ascending with nulls last", () => {
    const sorted = sortResultsBy(map, "depsDevSeverity", "asc").map((r) => r.name);
    assert.deepEqual(sorted.slice(0, 3), ["delta", "alpha", "gamma"]);
    assert.deepEqual(sorted.slice(3).sort(), ["beta", "epsilon"]);
  });

  it("compares severities as numbers rather than strings", () => {
    const m = new Map([
      ["a", { name: "a", depsDevSeverity: 10 }],
      ["b", { name: "b", depsDevSeverity: 2 }],
    ]);
    assert.deepEqual(
      sortResultsBy(m, "depsDevSeverity", "desc").map((r) => r.name),
      ["a", "b"],
    );
  });

  describe("release date tie-break", () => {
    const tied = new Map([
      ["a", { name: "alpha", depsDevSeverity: 5, releaseDate: "2022-01-01" }],
      ["b", { name: "beta", depsDevSeverity: 5, releaseDate: "2024-06-01" }],
      ["c", { name: "gamma", depsDevSeverity: 5, releaseDate: "2023-03-01" }],
    ]);

    it("orders same-severity rows newest release first when descending", () => {
      assert.deepEqual(
        sortResultsBy(tied, "depsDevSeverity", "desc").map((r) => r.name),
        ["beta", "gamma", "alpha"],
      );
    });

    it("orders same-severity rows newest release first when ascending", () => {
      assert.deepEqual(
        sortResultsBy(tied, "depsDevSeverity", "asc").map((r) => r.name),
        ["beta", "gamma", "alpha"],
      );
    });

    it("places unknown, null and missing dates last within a severity group in desc", () => {
      const m = new Map([
        ["a", { name: "aaa", depsDevSeverity: 5, releaseDate: "unknown" }],
        ["b", { name: "bbb", depsDevSeverity: 5, releaseDate: "2020-01-01" }],
        ["c", { name: "ccc", depsDevSeverity: 5, releaseDate: null }],
        ["d", { name: "ddd", depsDevSeverity: 5 }],
        ["e", { name: "eee", depsDevSeverity: 5, releaseDate: "2021-01-01" }],
      ]);
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "desc").map((r) => r.name),
        ["eee", "bbb", "aaa", "ccc", "ddd"],
      );
    });

    it("places unknown, null and missing dates last within a severity group in asc", () => {
      const m = new Map([
        ["a", { name: "aaa", depsDevSeverity: 5, releaseDate: "unknown" }],
        ["b", { name: "bbb", depsDevSeverity: 5, releaseDate: "2020-01-01" }],
        ["c", { name: "ccc", depsDevSeverity: 5, releaseDate: null }],
        ["d", { name: "ddd", depsDevSeverity: 5 }],
        ["e", { name: "eee", depsDevSeverity: 5, releaseDate: "2021-01-01" }],
      ]);
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "asc").map((r) => r.name),
        ["eee", "bbb", "aaa", "ccc", "ddd"],
      );
    });

    it("falls back to name when severity and release date are both equal", () => {
      const m = new Map([
        ["a", { name: "zeta", depsDevSeverity: 5, releaseDate: "2024-01-01" }],
        ["b", { name: "alpha", depsDevSeverity: 5, releaseDate: "2024-01-01" }],
      ]);
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "desc").map((r) => r.name),
        ["alpha", "zeta"],
      );
    });

    it("does not let release date override a differing severity", () => {
      const m = new Map([
        ["a", { name: "old-high", depsDevSeverity: 9, releaseDate: "2010-01-01" }],
        ["b", { name: "new-low", depsDevSeverity: 1, releaseDate: "2025-01-01" }],
      ]);
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "desc").map((r) => r.name),
        ["old-high", "new-low"],
      );
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "asc").map((r) => r.name),
        ["new-low", "old-high"],
      );
    });

    it("keeps null severity rows last regardless of their release date", () => {
      const m = new Map([
        ["a", { name: "nullsev", depsDevSeverity: null, releaseDate: "2025-01-01" }],
        ["b", { name: "sev", depsDevSeverity: 2, releaseDate: "2000-01-01" }],
      ]);
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "desc").map((r) => r.name),
        ["sev", "nullsev"],
      );
      assert.deepEqual(
        sortResultsBy(m, "depsDevSeverity", "asc").map((r) => r.name),
        ["sev", "nullsev"],
      );
    });

    it("still breaks releaseCount ties by name rather than release date", () => {
      const m = new Map([
        ["a", { name: "zeta", releaseCount: 4, releaseDate: "2025-01-01" }],
        ["b", { name: "alpha", releaseCount: 4, releaseDate: "2020-01-01" }],
      ]);
      assert.deepEqual(
        sortResultsBy(m, "releaseCount", "desc").map((r) => r.name),
        ["alpha", "zeta"],
      );
      assert.deepEqual(
        sortResultsBy(m, "releaseCount", "asc").map((r) => r.name),
        ["alpha", "zeta"],
      );
    });
  });
});

describe("collectEnrichmentPackages", () => {
  it("maps every ecosystem to its purl type", () => {
    const settled = [
      {
        ok: true,
        section: {
          ecosystem: "npm",
          results: new Map([["e", { name: "express", version: "4.19.2" }]]),
        },
      },
      {
        ok: true,
        section: {
          ecosystem: "python",
          results: new Map([["r", { name: "Requests", version: "2.31.0" }]]),
        },
      },
      {
        ok: true,
        section: {
          ecosystem: "go",
          results: new Map([["g", { name: "github.com/a/b", version: "v1.0.0" }]]),
        },
      },
      {
        ok: true,
        section: {
          ecosystem: "rust",
          results: new Map([["s", { name: "serde", version: "1.0.0" }]]),
        },
      },
    ];
    assert.deepEqual(collectEnrichmentPackages(settled), [
      { name: "express", version: "4.19.2", ecosystem: "npm" },
      { name: "Requests", version: "2.31.0", ecosystem: "pypi" },
      { name: "github.com/a/b", version: "v1.0.0", ecosystem: "golang" },
      { name: "serde", version: "1.0.0", ecosystem: "cargo" },
    ]);
  });

  it("skips failed settled entries", () => {
    const settled = [
      { ok: false, ecosystem: "npm", error: "boom" },
      {
        ok: true,
        section: {
          ecosystem: "go",
          results: new Map([["x", { name: "github.com/a/b", version: "v1.0.0" }]]),
        },
      },
    ];
    assert.deepEqual(collectEnrichmentPackages(settled), [
      { name: "github.com/a/b", version: "v1.0.0", ecosystem: "golang" },
    ]);
  });

  it("skips sections with an unknown ecosystem", () => {
    const settled = [
      {
        ok: true,
        section: { ecosystem: "maven", results: new Map([["x", { name: "x", version: "1" }]]) },
      },
    ];
    assert.deepEqual(collectEnrichmentPackages(settled), []);
  });

  it("skips packages with a resolution error", () => {
    const settled = [
      {
        ok: true,
        section: {
          ecosystem: "npm",
          results: new Map([
            ["a", { name: "a", version: "1.0.0" }],
            ["b", { name: "b", version: "error", error: "not found" }],
          ]),
        },
      },
    ];
    assert.deepEqual(collectEnrichmentPackages(settled), [
      { name: "a", version: "1.0.0", ecosystem: "npm" },
    ]);
  });

  it("keeps only name, version and ecosystem", () => {
    const settled = [
      {
        ok: true,
        section: {
          ecosystem: "npm",
          results: new Map([
            ["a", { name: "a", version: "1.0.0", releaseDate: "2024-01-01", link: "x" }],
          ]),
        },
      },
    ];
    assert.deepEqual(Object.keys(collectEnrichmentPackages(settled)[0]), [
      "name",
      "version",
      "ecosystem",
    ]);
  });

  it("returns an empty array for no settled entries", () => {
    assert.deepEqual(collectEnrichmentPackages([]), []);
  });

  it("does not mutate the settled entries or their result Maps", () => {
    const pkg = Object.freeze({ name: "a", version: "1.0.0" });
    const results = new Map([["a", pkg]]);
    const settled = Object.freeze([
      Object.freeze({ ok: true, section: Object.freeze({ ecosystem: "npm", results }) }),
    ]);
    collectEnrichmentPackages(settled);
    assert.equal(results.size, 1);
    assert.equal(results.get("a"), pkg);
  });
});

describe("ecosystemForFilename", () => {
  it("maps known dependency files to their ecosystem", () => {
    assert.equal(ecosystemForFilename("package-lock.json"), "npm");
    assert.equal(ecosystemForFilename("requirements.txt"), "python");
    assert.equal(ecosystemForFilename("go.mod"), "go");
    assert.equal(ecosystemForFilename("Cargo.lock"), "rust");
  });

  it("returns null for other names", () => {
    assert.equal(ecosystemForFilename("notes.txt"), null);
    assert.equal(ecosystemForFilename(""), null);
  });
});

describe("getExamplePreset", () => {
  it("returns preset configuration for known example ids", () => {
    assert.deepEqual(getExamplePreset("express-npm"), {
      mode: "packages",
      ecosystem: "npm",
      value: "express",
      depsDev: false,
    });
    assert.deepEqual(getExamplePreset("minimist-vuln"), {
      mode: "packages",
      ecosystem: "npm",
      value: "minimist@0.0.8",
      depsDev: true,
    });
  });

  it("returns a fresh copy so callers cannot mutate the preset table", () => {
    const first = getExamplePreset("express-npm");
    first.value = "mutated";
    assert.equal(getExamplePreset("express-npm").value, "express");
  });

  it("returns null for unknown or prototype property names", () => {
    assert.equal(getExamplePreset("nonexistent"), null);
    assert.equal(getExamplePreset("toString"), null);
    assert.equal(getExamplePreset("__proto__"), null);
  });
});

describe("safePackageLink", () => {
  it("allows HTTPS links on known public registry hosts", () => {
    assert.equal(
      safePackageLink("https://www.npmjs.com/package/express", "express"),
      "https://www.npmjs.com/package/express",
    );
    assert.equal(
      safePackageLink("https://pypi.org/project/requests/", "requests"),
      "https://pypi.org/project/requests/",
    );
    assert.equal(
      safePackageLink("https://pkg.go.dev/golang.org/x/text@v0.14.0", "golang.org/x/text"),
      "https://pkg.go.dev/golang.org/x/text@v0.14.0",
    );
    assert.equal(
      safePackageLink("https://crates.io/crates/serde", "serde"),
      "https://crates.io/crates/serde",
    );
  });

  it("rejects non-HTTPS schemes and unexpected hosts", () => {
    assert.equal(safePackageLink("javascript:alert(1)", "x"), "#");
    assert.equal(safePackageLink("http://pypi.org/project/requests/", "requests"), "#");
    assert.equal(safePackageLink("https://evil.invalid/phish", "requests"), "#");
  });

  it("builds an encoded PyPI fallback when link is missing", () => {
    assert.equal(safePackageLink(null, "my pkg/1"), "https://pypi.org/project/my%20pkg%2F1/");
    assert.equal(safePackageLink(null), "#");
  });
});

// ── describePaths ──────────────────────────────────────────────────────────────

describe("describePaths", () => {
  const cases = [
    ["direct", ["a"], ["b", "c"], "Needed by 2 packages: b, c. Brought in by 1 direct dependency."],
    ["direct", ["x"], [], "Direct dependency."],
    ["direct", ["x", "a"], ["a"], "Direct dependency. Needed by 1 package: a. Also brought in by 1 direct dependency."],
    ["direct", ["a"], [..."abcdefghij"], "Needed by 10 packages: a, b, c, d, e, f, g, h and 2 more. Brought in by 1 direct dependency."],
    ["dev", ["a", "b"], ["a"], "Needed by 1 package: a. Brought in by 2 development dependencies."],
    ["top", [], ["a"], "Needed by 1 package: a. These packages only need each other, so there is no path to show."],
    ["top", ["x"], [], "No other listed package needs it, so it is probably a direct dependency."],
  ];
  for (const [kind, starts, dependents, expected] of cases) {
    it(expected, () => assert.equal(describePaths("x", { kind, starts, dependents }), expected));
  }
});

describe("shortenPath", () => {
  it("replaces only the middle of a long path", () => {
    assert.deepEqual(shortenPath([..."abcde"], 2), ["a", "b", "… 1 more …", "d", "e"]);
    assert.deepEqual(shortenPath([..."abcd"], 2), [..."abcd"]);
  });
});

describe("importLocal", () => {
  it("returns the loaded module on success", async () => {
    const mod = await importLocal(async () => ({ ok: true }));
    assert.deepEqual(mod, { ok: true });
  });

  it("turns browser TypeError module-fetch failures into a reload message", async () => {
    await assert.rejects(
      importLocal(async () => {
        throw new TypeError("Failed to fetch dynamically imported module");
      }),
      /Reload the page and try again/,
    );
  });

  it("rethrows non-TypeError errors unchanged", async () => {
    await assert.rejects(
      importLocal(async () => {
        throw new SyntaxError("bad module");
      }),
      SyntaxError,
    );
  });
});
