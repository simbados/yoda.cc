import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePackageJson, isRegistrySpec } from "../../src/npm/parserCore.js";

describe("isRegistrySpec", () => {
  it("returns false for file: prefix", () => assert.ok(!isRegistrySpec("file:../local")));
  it("returns false for link: prefix", () => assert.ok(!isRegistrySpec("link:../pkg")));
  it("returns false for workspace: prefix", () => assert.ok(!isRegistrySpec("workspace:*")));
  it("returns false for git+ prefix", () =>
    assert.ok(!isRegistrySpec("git+https://github.com/x/y")));
  it("returns false for https: prefix", () =>
    assert.ok(!isRegistrySpec("https://example.invalid/pkg.tgz")));
  it("returns false for relative path ./", () => assert.ok(!isRegistrySpec("./local")));
  it("returns false for non-string", () => assert.ok(!isRegistrySpec(null)));
  it("returns true for plain semver range", () => assert.ok(isRegistrySpec("^1.2.3")));
  it("returns true for exact version", () => assert.ok(isRegistrySpec("4.17.21")));
  it("returns true for *", () => assert.ok(isRegistrySpec("*")));

  for (const spec of ["", "^1.2.3 || >=2 <3", "1.0.0 - 2.0.0", "v1.0.0-rc.1+build", "latest", "npm:lodash@^4", "npm:@a/b", "npm:^1"]) {
    it(`takes "${spec}" for the registry`, () => assert.ok(isRegistrySpec(spec)));
  }
  for (const spec of [
    "example-invalid/tool", "example-invalid/tool#main", "gitlab:example-invalid/tool", "gist:abc",
    "git@host.invalid:a/tool.git", "ssh://git@host.invalid/tool.git", "http://host.invalid/tool.tgz",
    "portal:../tool", "patch:x", "catalog:", "jsr:^1", "corp:^1", "~/tool", "..", "tool-1.0.0.tgz",
    "npm:example-invalid/tool@1", "npm:tool@example-invalid/tool",
  ]) {
    it(`takes "${spec}" for something else`, () => assert.ok(!isRegistrySpec(spec)));
  }
});

describe("parsePackageJson — dependencies only", () => {
  const content = JSON.stringify({
    dependencies: { lodash: "^4.17.21", vite: "^5.0.0" },
    devDependencies: { eslint: "^8.0.0" },
  });

  it("returns exactly 2 deps by default", () => {
    assert.equal(parsePackageJson(content).deps.length, 2);
  });

  it("parses lodash spec", () => {
    const dep = parsePackageJson(content).deps.find((d) => d.name === "lodash");
    assert.equal(dep.versionSpec, "^4.17.21");
  });

  it("parses vite spec", () => {
    const dep = parsePackageJson(content).deps.find((d) => d.name === "vite");
    assert.equal(dep.versionSpec, "^5.0.0");
  });

  it("excludes devDependencies by default", () => {
    assert.ok(!parsePackageJson(content).deps.find((d) => d.name === "eslint"));
  });
});

describe("parsePackageJson — includeTests: true", () => {
  const content = JSON.stringify({
    dependencies: { lodash: "^4.17.21" },
    devDependencies: { eslint: "^8.0.0", vite: "^5.0.0" },
  });

  it("returns 3 deps with includeTests", () => {
    assert.equal(parsePackageJson(content, true).deps.length, 3);
  });

  it("includes eslint when includeTests is true", () => {
    assert.ok(parsePackageJson(content, true).deps.find((d) => d.name === "eslint"));
  });
});

describe("parsePackageJson — non-registry specs collected as dangerousDeps", () => {
  const content = JSON.stringify({
    dependencies: {
      local: "file:../local",
      hosted: "git+https://github.com/org/repo",
      ws: "workspace:*",
      valid: "^1.0.0",
    },
  });

  it("only includes the registry-resolvable entry in deps", () => {
    const { deps } = parsePackageJson(content);
    assert.equal(deps.length, 1);
    assert.equal(deps[0].name, "valid");
  });

  it("collects file: spec as dangerousDep", () => {
    const { dangerousDeps } = parsePackageJson(content);
    assert.ok(dangerousDeps.find((d) => d.name === "local"));
  });

  it("collects git+ spec as dangerousDep", () => {
    const { dangerousDeps } = parsePackageJson(content);
    assert.ok(dangerousDeps.find((d) => d.name === "hosted"));
  });

  it("silently skips workspace: spec (not dangerous)", () => {
    const { deps, dangerousDeps } = parsePackageJson(content);
    assert.ok(!deps.find((d) => d.name === "ws"));
    assert.ok(!dangerousDeps.find((d) => d.name === "ws"));
  });
});

describe("parsePackageJson — scoped packages", () => {
  const content = JSON.stringify({
    dependencies: { "@babel/core": "^7.0.0", "@types/node": "^20.0.0" },
  });

  it("preserves scoped package names", () => {
    const { deps } = parsePackageJson(content);
    assert.equal(deps.length, 2);
    assert.ok(deps.find((d) => d.name === "@babel/core"));
    assert.ok(deps.find((d) => d.name === "@types/node"));
  });
});

describe("parsePackageJson — empty sections", () => {
  it("returns empty deps when dependencies is absent", () => {
    assert.deepEqual(parsePackageJson(JSON.stringify({})).deps, []);
  });

  it("returns empty deps when dependencies is empty object", () => {
    assert.deepEqual(parsePackageJson(JSON.stringify({ dependencies: {} })).deps, []);
  });

  it("treats empty string spec as null versionSpec", () => {
    const content = JSON.stringify({ dependencies: { lodash: "" } });
    const { deps } = parsePackageJson(content);
    assert.equal(deps[0].versionSpec, null);
  });
});

describe("parsePackageJson — overrides", () => {
  it("does not list a package that an override takes from elsewhere", () => {
    const { deps, dangerousDeps } = parsePackageJson(
      JSON.stringify({
        dependencies: { a: "^1", "@example-invalid/b": "^1", c: "^1", d: "^1", e: "^1" },
        overrides: { "a@^1": "example-invalid/a", x: { d: "file:../d" }, c: { ".": "file:../c" }, d: "^2", e: "$e" },
        resolutions: { "**/@example-invalid/b": "git@host.invalid:b.git", "x/d": "file:../d" },
      }),
    );
    assert.deepEqual(deps.map((dep) => dep.name), ["d", "e"]);
    assert.deepEqual(dangerousDeps.map((dep) => dep.reason), ["git reference", "git reference", "local path"]);
  });
});
