import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAIN = new URL("../src/main.js", import.meta.url).pathname;

describe("command line — a file without packages that can be looked up", () => {
  /**
   * Runs the command line tool on a pnpm-lock.yaml. Nothing in the file can be looked
   * up, so no request is sent.
   * @param {string[]} flags
   * @returns {{ stdout: string, stderr: string }}
   */
  const run = (flags) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-"));
    try {
      const lock = { lockfileVersion: "14.0", packages: { "@corp/x@corp:1.0.0": {} } };
      fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), JSON.stringify(lock));
      return spawnSync(process.execPath, [MAIN, dir, ...flags], { encoding: "utf8" });
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  };

  it("shows the note and the skipped packages", () => {
    const { stdout, stderr } = run([]);
    assert.match(stderr, /No dependencies resolved/);
    assert.match(stderr, /\[note\] depsview does not know pnpm lock file version 14\.0/);
    assert.match(stdout, /@corp\/x.*other registry \("corp"\)/);
  });

  it("keeps the JSON output free of notes", () => {
    const { stdout, stderr } = run(["--json"]);
    assert.equal(stdout, "");
    assert.match(stderr, /\[note\] depsview does not know/);
  });
});
