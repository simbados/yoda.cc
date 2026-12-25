import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePackageJson, resolveAlias } from "../../src/npm/parserCore.js";
import { parsePackageLock } from "../../src/npm/lockParser.js";
import { parseYarnLock } from "../../src/npm/yarnLockParser.js";
import { parseBunLock } from "../../src/npm/bunLockParser.js";
import { parsePnpmLock } from "../../src/npm/pnpmLockParser.js";

const REAL = ["react-is@19.2.5"];
const list = (deps) => deps.map((d) => `${d.name}@${d.version}`);

describe("resolveAlias", () => {
  const cases = [
    ["npm:react-is@^19.2.5", "react-is", "^19.2.5"],
    ["npm:@scope/b@1.0.0", "@scope/b", "1.0.0"],
    ["npm:@scope/b", "@scope/b", null],
    ["npm:react-is", "react-is", null],
    ["npm:^1.2.3", "alias", "^1.2.3"],
    ["npm:4.17.21", "alias", "4.17.21"],
    ["npm:1.x", "alias", "1.x"],
    ["npm:>=1 <2", "alias", ">=1 <2"],
    ["npm:7zip-bin@^5.0.0", "7zip-bin", "^5.0.0"],
    ["^4.0.0", "alias", "^4.0.0"],
    [null, "alias", null],
  ];
  for (const [spec, name, versionSpec] of cases) {
    it(`handles ${spec}`, () => {
      assert.deepEqual(resolveAlias("alias", spec), { name, versionSpec });
    });
  }
});

describe("npm aliases are listed under the real package name", () => {
  it("package.json", () => {
    const { deps } = parsePackageJson('{"dependencies":{"ri19":"npm:react-is@^19.0.0"}}');
    assert.deepEqual(deps, [{ name: "react-is", versionSpec: "^19.0.0", alias: "ri19" }]);
  });

  it("package-lock.json v3", () => {
    const packages = {
      "": { name: "root" },
      "node_modules/@jest/react-is-19": { name: "react-is", version: "19.2.5" },
    };
    assert.deepEqual(list(parsePackageLock(JSON.stringify({ lockfileVersion: 3, packages }))), REAL);
  });

  it("package-lock.json v1", () => {
    const dependencies = { ri19: { version: "npm:react-is@19.2.5" } };
    assert.deepEqual(
      list(parsePackageLock(JSON.stringify({ lockfileVersion: 1, dependencies }))),
      REAL,
    );
  });

  it("yarn.lock classic", () => {
    const lock = '# yarn lockfile v1\n\n"ri19@npm:react-is@^19.0.0":\n  version "19.2.5"\n';
    assert.deepEqual(list(parseYarnLock(lock)), REAL);
  });

  it("yarn.lock berry", () => {
    const lock =
      '__metadata:\n  version: 8\n\n"ri19@npm:react-is@^19.0.0":\n  version: 19.2.5\n' +
      '  resolution: "react-is@npm:19.2.5"\n  languageName: node\n  linkType: hard\n';
    assert.deepEqual(list(parseYarnLock(lock)), REAL);
  });

  it("yarn.lock berry stays fast on a crafted resolution line", () => {
    const lock = `__metadata:\n  version: 8\n\n"a@npm:1":\n  version: 1.0.0\n  resolution:${" ".repeat(200_000)}x\n`;
    const start = performance.now();
    parseYarnLock(lock);
    assert.ok(performance.now() - start < 500);
  });

  it("bun.lock", () => {
    const packages = { ri19: ["ri19@npm:react-is@19.2.5", "", {}, "sha512-a"] };
    assert.deepEqual(list(parseBunLock(JSON.stringify({ workspaces: {}, packages }))), REAL);
  });

  it("pnpm-lock.yaml v9", () => {
    const lock =
      "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      ri19:\n" +
      "        specifier: npm:react-is@^19.0.0\n        version: react-is@19.2.5\n\n" +
      "packages:\n\n  react-is@19.2.5:\n    resolution: {integrity: sha512-a}\n";
    assert.deepEqual(list(parsePnpmLock(lock)), REAL);
  });
});
