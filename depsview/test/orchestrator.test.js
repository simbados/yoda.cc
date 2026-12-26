/**
 * Tests for src/orchestrator.js.
 *
 * Covers how Go sections choose between listing and following go.mod requirements.
 * Other parse + resolve behaviour is left to the per-ecosystem tests.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { orchestrate } from "../src/orchestrator.js";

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

  it("looks nothing up when a warning is not confirmed", async () => {
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n\npackages:\n\n  '@corp/secret@1.0.0':\n    resolution: {integrity: sha512-x}\n",
    );
    for (const onWarning of [undefined, async () => false]) {
      await orchestrate(
        { isGithub: false, githubRef: null, absolutePath: dir },
        { ...OPTS, ecosystems: new Set(["npm"]), onWarning },
      );
    }
    assert.deepEqual(urls, []);
    await orchestrate(
      { isGithub: false, githubRef: null, absolutePath: dir },
      { ...OPTS, ecosystems: new Set(["npm"]), onWarning: async () => true },
    );
    assert.ok(urls.some((url) => url.includes("secret")));
  });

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
