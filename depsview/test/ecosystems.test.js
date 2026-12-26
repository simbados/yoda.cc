import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ECOSYSTEM_ORDER, detectEcosystems, downloadsLabel } from "../src/ecosystems.js";

/** Ecosystems found in a folder with the given files. */
const detect = (...files) => [...detectEcosystems((name) => files.includes(name))].sort();

describe("ECOSYSTEM_ORDER", () => {
  it("is npm, python, go, rust", () => {
    assert.deepEqual(ECOSYSTEM_ORDER, ["npm", "python", "go", "rust"]);
  });
});

describe("detectEcosystems", () => {
  const FILES = {
    npm: ["package-lock.json", "pnpm-lock.yaml", "bun.lock", "yarn.lock", "package.json"],
    go: ["go.sum", "go.mod"],
    rust: ["Cargo.lock", "Cargo.toml"],
    python: [
      ...["uv.lock", "poetry.lock", "Pipfile.lock", "pyproject.toml", "requirements.txt"],
      ...["requirements_all.txt", "manifest.json", "setup.cfg", "Pipfile"],
    ],
  };

  for (const [ecosystem, files] of Object.entries(FILES)) {
    it(`detects ${ecosystem} from each of its files`, () => {
      for (const file of files) assert.deepEqual(detect(file), [ecosystem], file);
    });
  }

  it("finds every ecosystem of a mixed folder", () => {
    assert.deepEqual(detect("package.json", "go.mod", "setup.cfg"), ["go", "npm", "python"]);
  });

  // Callers then fall back to Python, whose files are also searched in subfolders, as in
  // Home Assistant repositories (custom_components/<name>/manifest.json).
  it("finds nothing in a folder without dependency files", () => {
    assert.deepEqual(detect("custom_components", "README.md"), []);
  });
});

describe("downloadsLabel", () => {
  it("is shown for npm and Rust, for Python on request, and never for Go", () => {
    assert.equal(downloadsLabel("npm"), "Downloads/mo");
    assert.equal(downloadsLabel("rust"), "Downloads (90d)");
    assert.equal(downloadsLabel("python"), null);
    assert.equal(downloadsLabel("python", true), "Downloads/mo");
    assert.equal(downloadsLabel("go", true), null);
  });
});
