import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NPM_LOCK_FILES } from "../../src/npm/lockRegistry.js";
import { NPM_LOCK_FILENAMES } from "../../src/ecosystems.js";

describe("NPM_LOCK_FILES", () => {
  it("describes every supported lock file, in order of preference", () => {
    const expected = ["package-lock.json", "pnpm-lock.yaml", "bun.lock", "yarn.lock"];
    assert.deepEqual([...NPM_LOCK_FILENAMES], expected);
    assert.deepEqual(NPM_LOCK_FILES.map((e) => e.filename), expected);
  });
});

describe("NPM_LOCK_FILES — getNote for package-lock.json", () => {
  const entry = NPM_LOCK_FILES.find((e) => e.filename === "package-lock.json");

  it("returns null for any content", () => {
    assert.equal(entry.getNote("{}"), null);
  });

  it("returns null for empty string", () => {
    assert.equal(entry.getNote(""), null);
  });
});

describe("NPM_LOCK_FILES — getNote for bun.lock", () => {
  const entry = NPM_LOCK_FILES.find((e) => e.filename === "bun.lock");

  it("returns null for any content", () => {
    assert.equal(entry.getNote("bun lockfile v0\n"), null);
  });

  it("returns null for empty string", () => {
    assert.equal(entry.getNote(""), null);
  });
});

describe("NPM_LOCK_FILES — getNote for pnpm-lock.yaml", () => {
  const entry = NPM_LOCK_FILES.find((e) => e.filename === "pnpm-lock.yaml");

  it("returns the dev-only warning string for v9 content", () => {
    const v9Content = "lockfileVersion: '9.0'\n\npackages:\n";
    const note = entry.getNote(v9Content);
    assert.equal(typeof note, "string");
    assert.ok(note.length > 0);
    assert.ok(note.includes("dev"));
  });

  it("returns null for v6 content", () => {
    const v6Content = "lockfileVersion: '6.0'\n\npackages:\n";
    assert.equal(entry.getNote(v6Content), null);
  });

  it("returns null for v5 content", () => {
    const v5Content = "lockfileVersion: 5.4\n\npackages:\n";
    assert.equal(entry.getNote(v5Content), null);
  });
});
