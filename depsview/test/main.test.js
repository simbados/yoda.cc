import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const MAIN = fileURLToPath(new URL("../src/main.js", import.meta.url));

/** Replaces the network: every request is printed and answered with 404. */
const FAKE_FETCH =
  "data:text/javascript,globalThis.fetch=async(url)=>{console.error('REQUEST '+url);return new Response('',{status:404})}";

/**
 * Runs the command line tool, without a terminal, on a pnpm-lock.yaml.
 * @param {object} lock - content of the file
 * @param {string[]} flags
 * @param {Record<string, string>} [otherFiles] - file name → content
 * @returns {{ stdout: string, stderr: string, status: number }}
 */
function run(lock, flags, otherFiles = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-"));
  try {
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), JSON.stringify(lock));
    for (const [name, content] of Object.entries(otherFiles)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    return spawnSync(process.execPath, ["--import", FAKE_FETCH, MAIN, dir, ...flags], {
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

describe("command line — a file without packages that can be looked up", () => {
  const lock = { lockfileVersion: "14.0", packages: { "@corp/x@corp:1.0.0": {} } };

  it("shows the note and the skipped packages", () => {
    const { stdout, stderr, status } = run(lock, []);
    assert.match(stderr, /No dependencies resolved/);
    assert.match(stderr, /\[note\] depsview does not know pnpm lock file version 14\.0/);
    assert.match(stdout, /@corp\/x.*other registry \("corp"\)/);
    assert.doesNotMatch(stderr, /REQUEST|WARNING/);
    assert.equal(status, 0);
  });

  it("keeps the JSON output free of notes", () => {
    const { stdout, stderr } = run(lock, ["--json"]);
    assert.equal(stdout, "");
    assert.match(stderr, /\[note\] depsview does not know/);
  });
});

describe("command line — packages that may be private", () => {
  const lock = { lockfileVersion: "13.0", packages: { "@corp/x@1.0.0": {} } };

  it("sends nothing and fails when nobody can be asked", () => {
    const { stderr, status } = run(lock, ["--json"]);
    assert.match(stderr, /private registry/);
    assert.match(stderr, /--yes/);
    assert.doesNotMatch(stderr, /REQUEST/);
    assert.equal(status, 1);
  });

  it("tells a cancelled lookup apart from an empty result", () => {
    const files = { "requirements.txt": "flask==3.0.0" };
    const text = run(lock, [], files);
    assert.match(text.stdout, /=== npm ===\nNot checked: looking up these packages was cancelled/);
    assert.match(text.stderr, /REQUEST https:\/\/pypi\.org/);
    assert.doesNotMatch(text.stderr, /REQUEST https:\/\/registry/);
    assert.equal(text.status, 1);

    const json = JSON.parse(run(lock, ["--json"], files).stdout);
    assert.deepEqual(json.notChecked, ["npm"]);
    assert.ok(!("npm" in json));
    assert.equal(json.python.length, 1);
    assert.deepEqual(JSON.parse(run(lock, ["--json"]).stdout), { notChecked: ["npm"] });
  });

  it("names ecosystems whose file could not be read as not checked", () => {
    const files = { "requirements.txt": "flask==3.0.0", "pnpm-lock.yaml": '{"lockfileVersion": "13.0"' };
    assert.deepEqual(JSON.parse(run({}, ["--json"], files).stdout).notChecked, ["npm"]);
    assert.match(run({}, [], files).stdout, /=== npm ===\nNot checked: /);
  });

  it("says when no report was written", () => {
    assert.match(run(lock, ["--report=unused.html"]).stderr, /No report was written/);
  });

  it("does not ask because of development packages that are not looked up", () => {
    const dev = {
      lockfileVersion: "9.0",
      importers: { ".": { devDependencies: { x: { specifier: "1.0.0", version: "1.0.0" } } } },
      packages: { "x@1.0.0": { resolution: { integrity: "sha512-x" } } },
      snapshots: { "x@1.0.0": {} },
    };
    const toYaml = (value, indent = "") =>
      Object.entries(value)
        .map(([key, v]) =>
          typeof v === "string"
            ? `${indent}${JSON.stringify(key)}: ${JSON.stringify(v)}\n`
            : `${indent}'${key}':\n${toYaml(v, `${indent}  `)}`,
        )
        .join("");
    const files = { "pnpm-lock.yaml": toYaml(dev).replace('"lockfileVersion"', "lockfileVersion") };
    assert.doesNotMatch(run({}, [], files).stderr, /WARNING/);
    assert.match(run({}, ["--include-tests"], files).stderr, /WARNING/);
  });

  for (const flag of ["--yes", "-y"]) {
    it(`continues with ${flag}`, () => {
      const { stderr, status } = run(lock, [flag, "--json"]);
      assert.match(stderr, /REQUEST https:\/\/registry\.npmjs\.org\/@corp/);
      assert.equal(status, 0);
    });
  }
});
