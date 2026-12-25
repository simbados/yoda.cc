/**
 * Tests for src/orchestrator.js.
 *
 * Covers the small pure helpers and how Go sections choose between listing
 * and following go.mod requirements. Other parse + resolve behaviour is left
 * to the per-ecosystem tests.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { orchestrate, packagesForDepsDev } from "../src/orchestrator.js";

// ── packagesForDepsDev ────────────────────────────────────────────────────────

describe("packagesForDepsDev", () => {
  it("flattens results across ecosystems with the PURL ecosystem tag", () => {
    const sections = new Map([
      ["npm", { results: new Map([["express", { name: "express", version: "4.19.2" }]]) }],
      ["python", { results: new Map([["requests", { name: "requests", version: "2.31.0" }]]) }],
      [
        "go",
        {
          results: new Map([
            ["github.com/gin-gonic/gin", { name: "github.com/gin-gonic/gin", version: "v1.9.1" }],
          ]),
        },
      ],
    ]);

    const out = packagesForDepsDev(sections);
    assert.deepEqual(out, [
      { name: "express", version: "4.19.2", ecosystem: "npm" },
      { name: "requests", version: "2.31.0", ecosystem: "pypi" },
      { name: "github.com/gin-gonic/gin", version: "v1.9.1", ecosystem: "golang" },
    ]);
  });

  it("skips sections that failed entirely", () => {
    const sections = new Map([
      ["npm", { error: "parse failed" }],
      [
        "go",
        {
          results: new Map([
            ["github.com/gin-gonic/gin", { name: "github.com/gin-gonic/gin", version: "v1.9.1" }],
          ]),
        },
      ],
    ]);
    const out = packagesForDepsDev(sections);
    assert.equal(out.length, 1);
    assert.equal(out[0].ecosystem, "golang");
  });

  it("skips individual packages flagged with an error", () => {
    const sections = new Map([
      [
        "npm",
        {
          results: new Map([
            ["express", { name: "express", version: "4.19.2" }],
            ["broken", { name: "broken", version: "unknown", error: "not found" }],
          ]),
        },
      ],
    ]);
    const out = packagesForDepsDev(sections);
    assert.equal(out.length, 1);
    assert.equal(out[0].name, "express");
  });

  it("returns an empty array when every section failed", () => {
    const sections = new Map([
      ["npm", { error: "a" }],
      ["go", { error: "b" }],
    ]);
    assert.deepEqual(packagesForDepsDev(sections), []);
  });
});

// ── orchestrate ───────────────────────────────────────────────────────────────

describe("orchestrate — go transitive resolution", () => {
  const ROOT_MOD =
    "module example.com/root\n\ngo 1.21\n\nrequire github.com/acme/child v1.0.0\n";
  const OPTS = { ecosystems: new Set(["go"]), includeTests: false, downloadStats: false };
  let origFetch;
  let urls;
  let dir;

  beforeEach(() => {
    origFetch = globalThis.fetch;
    urls = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-orch-"));
    globalThis.fetch = async (url) => {
      urls.push(url);
      let body = JSON.stringify({ Version: "v1.0.0", Time: "2024-01-01T00:00:00Z" });
      if (url.endsWith("/@v/list")) body = "v1.0.0\n";
      if (url.endsWith(".mod")) body = ROOT_MOD;
      return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const [file, content] of [
    ["go.mod", "module example.com/app\n\ngo 1.21\n\nrequire github.com/acme/root v1.0.0\n"],
    ["go.sum", "github.com/acme/root v1.0.0 h1:hash=\n"],
  ]) {
    it(`does not fetch .mod files for a local ${file} project`, async () => {
      fs.writeFileSync(path.join(dir, file), content);
      const sections = await orchestrate(
        { isGithub: false, githubRef: null, absolutePath: dir },
        OPTS,
      );
      const section = sections.get("go");
      assert.equal(section.error, undefined);
      assert.equal(section.source, file);
      assert.deepEqual([...section.results.keys()], ["github.com/acme/root@v1.0.0"]);
      assert.ok(urls.length > 0);
      assert.deepEqual(
        urls.filter((url) => url.endsWith(".mod")),
        [],
      );
    });
  }

  it("fetches the .mod file and records its requires in package mode", async () => {
    const sections = await orchestrate(
      { isPackage: true, packageDep: { name: "github.com/acme/root", version: "v1.0.0" } },
      OPTS,
    );
    const section = sections.get("go");
    assert.equal(section.error, undefined);
    assert.deepEqual([...section.results.keys()].sort(), [
      "github.com/acme/child@v1.0.0",
      "github.com/acme/root@v1.0.0",
    ]);
    assert.deepEqual(
      urls.filter((url) => url.endsWith(".mod")),
      ["https://proxy.golang.org/github.com/acme/root/@v/v1.0.0.mod"],
    );
  });
});
