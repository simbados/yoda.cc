/**
 * Checks that lock file entries whose public address belongs to another package are reported
 * and not looked up. All names are invented.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readNpmFile } from "../src/npm/lockRegistry.js";
import { packageOfAddress } from "../src/npm/registryFilter.js";
import { readPythonLock } from "../src/python/lockParser.js";

const NPM = "https://registry.npmjs.org";
const OTHER = `${NPM}/other/-/other-1.0.0.tgz`;

const packageLock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } });
const namesOf = (list) => list.map((pkg) => pkg.name);

/** Lock files in which "tool" points to the package "other". */
const SWAPPED = {
  "package-lock.json v3": ["package-lock.json", packageLock({ "node_modules/tool": { version: "1.0.0", resolved: OTHER } })],
  "package-lock.json v1": [
    "package-lock.json",
    JSON.stringify({ lockfileVersion: 1, dependencies: { tool: { version: "1.0.0", resolved: OTHER } } }),
  ],
  "yarn.lock": ["yarn.lock", `# yarn lockfile v1\n\ntool@^1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/other/-/other-1.0.0.tgz#a"\n`],
  "yarn.lock, next to an alias": [
    "yarn.lock",
    `# yarn lockfile v1\n\n"alias@npm:other@^1.0.0", tool@^1.0.0:\n  version "1.0.0"\n  resolved "${OTHER}#a"\n`,
  ],
  "Yarn Berry": [
    "yarn.lock",
    `__metadata:\n  version: 8\n\n"tool@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "tool@npm:1.0.0::__archiveUrl=${encodeURIComponent(OTHER)}"\n  linkType: hard\n`,
  ],
  "bun.lock": ["bun.lock", JSON.stringify({ lockfileVersion: 1, packages: { tool: ["tool@1.0.0", OTHER, {}, "x"] } })],
  "pnpm-lock.yaml": [
    "pnpm-lock.yaml",
    `lockfileVersion: '9.0'\n\npackages:\n\n  tool@1.0.0:\n    resolution: {integrity: x, tarball: ${OTHER}}\n`,
  ],
};

describe("swapped packages", () => {
  for (const [title, [filename, content]] of Object.entries(SWAPPED)) {
    it(`are reported in ${title}`, () => {
      const { deps, dangerousDeps } = readNpmFile(filename, content, true);
      assert.ok(!namesOf(deps).includes("tool"));
      const [swapped, ...rest] = dangerousDeps;
      assert.deepEqual(rest, []);
      assert.equal(swapped.name, "tool");
      assert.equal(swapped.isSwapped, true);
      assert.equal(swapped.reason, "address belongs to another package: other");
      assert.match(swapped.spec, /\/other\/-\/other-1\.0\.0\.tgz$/);
    });
  }

  it("do not make their name public for other entries", () => {
    const content = packageLock({
      "node_modules/tool": { version: "1.0.0", resolved: OTHER },
      "node_modules/a/node_modules/tool": { version: "2.0.0" },
    });
    const { deps, privatePkgs } = readNpmFile("package-lock.json", content, true);
    assert.deepEqual(deps, []);
    assert.deepEqual(namesOf(privatePkgs), ["tool"]);
  });

  it("are told apart from a bundled copy with the same version", () => {
    const content = packageLock({
      "node_modules/other": { version: "1.0.0", resolved: OTHER },
      "node_modules/other/node_modules/tool": { version: "1.0.0", inBundle: true },
      "node_modules/tool": { version: "1.0.0", resolved: OTHER },
    });
    const { deps, dangerousDeps } = readNpmFile("package-lock.json", content, true);
    assert.deepEqual(namesOf(deps), ["other", "tool"]);
    assert.deepEqual(namesOf(dangerousDeps), ["tool"]);
  });

  it("do not include aliases, which are checked under their real name", () => {
    const files = [
      ["package-lock.json", packageLock({ "": { dependencies: { alias: "npm:other@^1.0.0" } }, "node_modules/alias": { name: "other", version: "1.0.0", resolved: OTHER } })],
      ["package-lock.json", JSON.stringify({ lockfileVersion: 1, dependencies: { alias: { version: "npm:other@1.0.0", resolved: OTHER } } })],
      ["yarn.lock", `# yarn lockfile v1\n\n"alias@npm:other@^1.0.0", other@^1.0.0:\n  version "1.0.0"\n  resolved "${OTHER}#a"\n`],
      ["bun.lock", JSON.stringify({ lockfileVersion: 1, workspaces: { "": { dependencies: { alias: "npm:other@^1.0.0" } } }, packages: { alias: ["other@1.0.0", "", {}, "x"] } })],
    ];
    for (const [filename, content] of files) {
      const { deps, dangerousDeps } = readNpmFile(filename, content, true);
      assert.deepEqual(deps, [{ name: "other", version: "1.0.0" }], filename);
      assert.deepEqual(dangerousDeps, [], filename);
    }
  });

  it("are found by the files in a uv.lock", () => {
    const entry = (name, files) =>
      `[[package]]\nname = "${name}"\nversion = "1.0"\nsource = { registry = "https://pypi.org/simple" }\n${files}\n`;
    const url = (file) => `{ url = "https://files.pythonhosted.org/packages/aa/${file}" }`;
    const names = ["my-tool", "wheel-swap", "sdist-swap", "longer"];
    const content = `[[package]]\nname = "app"\nsource = { virtual = "." }\ndependencies = [${names.map((n) => `{ name = "${n}" }`)}]\n${[
      entry("my-tool", `sdist = ${url("My.Tool-1.0.tar.gz")}\nwheels = [${url("my_tool-1.0-py3-none-any.whl")}]`),
      entry("wheel-swap", `sdist = ${url("wheel_swap-1.0.tar.gz")}\nwheels = [${url("other-1.0-py3-none-any.whl")}]`),
      entry("sdist-swap", `sdist = ${url("other-1.0.tar.gz")}`),
      entry("longer", `sdist = ${url("longer-name-1.0.tar.gz")}`),
    ].join("")}`;
    const { deps, dangerousDeps } = readPythonLock("uv.lock", content);
    assert.deepEqual(namesOf(deps), ["my-tool"]);
    assert.deepEqual(
      dangerousDeps.map((dep) => [dep.name, dep.isSwapped, dep.reason.split(": ")[1]]),
      [["wheel-swap", true, "other"], ["sdist-swap", true, "other"], ["longer", true, "longer-name"]],
    );
  });
});

/** Lock files that install "other" as "tool". `spec` is what the project asks for. */
const aliasFiles = (spec) => ({
  "package-lock.json": packageLock({
    "": { dependencies: { tool: spec } },
    "node_modules/tool": { name: "other", version: "1.0.0", resolved: OTHER },
  }),
  "bun.lock": JSON.stringify({
    lockfileVersion: 1,
    workspaces: { "": { dependencies: { tool: spec } } },
    packages: { tool: ["other@1.0.0", "", {}, "x"] },
  }),
  "yarn.lock": `__metadata:\n  version: 8\n\n"tool@${spec.startsWith("npm:") ? spec : `npm:${spec}`}":\n  version: 1.0.0\n  resolution: "other@npm:1.0.0"\n  linkType: hard\n`,
  "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      tool:\n        specifier: ${spec}\n        version: other@1.0.0\n\npackages:\n\n  other@1.0.0:\n    resolution: {integrity: x}\n`,
});
const pnpm6 = (spec) => `lockfileVersion: '6.0'\n\ndependencies:\n  tool:\n    specifier: ${spec}\n    version: /other@1.0.0\n\npackages:\n\n  /other@1.0.0:\n    resolution: {integrity: x}\n`;
const pnpm5 = (spec) => `lockfileVersion: 5.4\n\nspecifiers:\n  tool: ${spec}\n\ndependencies:\n  tool: /other/1.0.0\n\npackages:\n\n  /other/1.0.0:\n    resolution: {integrity: x}\n`;
const pnpm13 = (spec) => JSON.stringify({
  lockfileVersion: "13.0",
  projects: { ".": { dependencies: { tool: { specifier: spec, version: "other@1.0.0" } } } },
  packages: { "other@1.0.0": { resolution: { integrity: "x" } } },
});

describe("aliases that nothing declares", () => {
  const swappedIn = (filename, content) => readNpmFile(filename, content, false).dangerousDeps.filter((dep) => dep.isSwapped);
  const cases = (spec) => [
    ...Object.entries(aliasFiles(spec)),
    ["pnpm-lock.yaml", pnpm6(spec)],
    ["pnpm-lock.yaml", pnpm5(spec)],
    ["pnpm-lock.yaml", pnpm13(spec)],
  ];

  it("are reported, and the real package is still checked", () => {
    for (const [filename, content] of cases("^1.0.0")) {
      const [swapped, ...rest] = swappedIn(filename, content);
      assert.deepEqual(rest, [], content);
      assert.equal(swapped?.name, "tool", content);
      assert.equal(swapped.spec, "other@1.0.0", content);
      assert.match(swapped.reason, /no npm: alias declares it/);
      assert.deepEqual(namesOf(readNpmFile(filename, content, false).deps), ["other"], content);
    }
  });

  it("are fine when declared", () => {
    for (const [filename, content] of cases("npm:other@^1.0.0")) assert.deepEqual(swappedIn(filename, content), [], content);
  });

  it("must be declared for the same package", () => {
    for (const [filename, content] of cases("npm:third@^1.0.0")) assert.equal(swappedIn(filename, content).length, 1, content);
  });

  it("can be declared by a package, an override or a catalog", () => {
    const files = [
      ["package-lock.json", packageLock({
        "node_modules/a": { version: "1.0.0", resolved: `${NPM}/a/-/a-1.0.0.tgz`, dependencies: { tool: "npm:other@^1.0.0" } },
        "node_modules/tool": { name: "other", version: "1.0.0", resolved: OTHER },
      })],
      ["bun.lock", JSON.stringify({ ...JSON.parse(aliasFiles("^1.0.0")["bun.lock"]), overrides: { tool: "npm:other@1" } })],
      ["pnpm-lock.yaml", aliasFiles("^1.0.0")["pnpm-lock.yaml"].replace("importers:", "overrides:\n  a>tool@1: npm:other@1\n\nimporters:")],
      ["pnpm-lock.yaml", aliasFiles("'catalog:'")["pnpm-lock.yaml"].replace("importers:", "catalogs:\n  default:\n    tool:\n      specifier: npm:other@1\n      version: 1.0.0\n\nimporters:")],
      ["yarn.lock", `# yarn lockfile v1\n\ntool@^1.0.0, "tool@npm:other@^1.0.0":\n  version "1.0.0"\n  resolved "${OTHER}#a"\n`],
    ];
    for (const [filename, content] of files) assert.deepEqual(swappedIn(filename, content), [], content);
  });
});

describe("packages that may have another name", () => {
  const reports = (filename, content) => readNpmFile(filename, content, false).dangerousDeps.filter((dep) => dep.isSwapped);
  const lock = (spec, resolved) => packageLock({
    "": { dependencies: { tool: spec } },
    "node_modules/tool": { name: "@acme/tool", version: "1.0.0", resolved },
  });

  it("come from Git, a file or an address the project asked for", () => {
    const git = "git+ssh://git@github.com/acme/tool.git#abc";
    assert.deepEqual(reports("package-lock.json", lock("github:acme/tool", git)), []);
    assert.deepEqual(reports("package-lock.json", lock("acme/tool", git)), []);
    assert.deepEqual(reports("package-lock.json", lock("file:x.tgz", "file:x.tgz")), []);
    assert.deepEqual(reports("package-lock.json", lock("https://h.invalid/x.tgz", "https://h.invalid/x.tgz")), []);
    const chosen = `${NPM}/@acme/tool/-/tool-1.0.0.tgz`;
    assert.deepEqual(reports("package-lock.json", lock(chosen, chosen)), []);
    const yarn = `# yarn lockfile v1\n\n"tool@${OTHER}":\n  version "1.0.0"\n  resolved "${OTHER}#a"\n`;
    assert.deepEqual(reports("yarn.lock", yarn), []);
    assert.deepEqual(namesOf(readNpmFile("yarn.lock", yarn, false).deps), ["other"]);
  });

  it("are reported when the project asked for something else", () => {
    assert.equal(reports("package-lock.json", lock("^1.0.0", "git+ssh://git@github.com/acme/tool.git#abc")).length, 1);
    assert.equal(reports("package-lock.json", lock("github:acme/tool", `${NPM}/@acme/tool/-/tool-1.0.0.tgz`)).length, 1);
  });

  it("come from JSR", () => {
    const pnpm = (name, spec) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      '${name}':\n        specifier: ${spec}\n        version: '@jsr/acme__tool@1.0.0'\n`;
    assert.deepEqual(reports("pnpm-lock.yaml", pnpm("@acme/tool", "jsr:^1.0.0")), []);
    assert.deepEqual(reports("pnpm-lock.yaml", pnpm("x", "jsr:@acme/tool@^1.0.0")), []);
    assert.equal(reports("pnpm-lock.yaml", pnpm("@acme/other", "jsr:^1.0.0")).length, 1);
  });

  it("are declared by overrides with a range", () => {
    const content = aliasFiles("^1.0.0")["pnpm-lock.yaml"];
    for (const rule of ["tool@>=1.0.0 <2", "a@>=1>tool@>1", "tool@<2"]) {
      assert.deepEqual(reports("pnpm-lock.yaml", content.replace("importers:", `overrides:\n  ${rule}: npm:other@1\n\nimporters:`)), [], rule);
    }
  });
});

describe("damaged or unusual package-lock.json files", () => {
  const correct = { version: "1.0.0", resolved: `${NPM}/tool/-/tool-1.0.0.tgz` };

  it("stay readable when only the section for old npm versions is damaged", () => {
    const deep = `${'{"a":{"dependencies":'.repeat(20_000)}{}${"}}".repeat(20_000)}`;
    for (const dependencies of ['{"tool":null}', '{"tool":{"version":1}}', '{"tool":{"dependencies":3}}', deep]) {
      const content = `{"lockfileVersion":2,"packages":{"node_modules/tool":${JSON.stringify(correct)}},"dependencies":${dependencies}}`;
      assert.deepEqual(namesOf(readNpmFile("package-lock.json", content, false).deps), ["tool"], dependencies.slice(0, 40));
    }
  });

  it("are read from the old section when the new one is empty", () => {
    const content = JSON.stringify({ lockfileVersion: 1, packages: {}, dependencies: { tool: correct } });
    assert.deepEqual(namesOf(readNpmFile("package-lock.json", content, false).deps), ["tool"]);
  });
});

describe("hidden swaps", () => {
  const isReported = (filename, content) => readNpmFile(filename, content, false).dangerousDeps.some((dep) => dep.isSwapped && dep.name === "tool");
  const swapped = { version: "1.0.0", resolved: OTHER };
  const correct = { version: "1.0.0", resolved: `${NPM}/tool/-/tool-1.0.0.tgz` };

  it("are found in entries marked as development only", () => {
    assert.ok(isReported("package-lock.json", packageLock({ "node_modules/tool": { ...swapped, dev: true } })));
    const workspaces = { "": { devDependencies: { tool: "^1.0.0" } } };
    assert.ok(isReported("bun.lock", JSON.stringify({ workspaces, packages: { tool: ["tool@1.0.0", OTHER, {}, "x"] } })));
  });

  it("are found in both sections of a package-lock.json", () => {
    const file = (inPackages, inDependencies, lockfileVersion) =>
      JSON.stringify({ lockfileVersion, packages: { "": {}, "node_modules/tool": inPackages }, dependencies: { tool: inDependencies } });
    assert.ok(isReported("package-lock.json", file(swapped, correct, 1)));
    assert.ok(isReported("package-lock.json", file(correct, swapped, 2)));
    assert.ok(!isReported("package-lock.json", file(correct, correct, 2)));
  });

  it("are found behind a second entry for the same version", () => {
    for (const [version, first, second] of [
      ["5.4", "/tool/1.0.0_a@1.0.0", "/tool/1.0.0_b@1.0.0"],
      ["'6.0'", "/tool@1.0.0(a@1.0.0)", "/tool@1.0.0(b@1.0.0)"],
      ["'9.0'", "tool@1.0.0", "tool@1.0.0(b@1.0.0)"],
    ]) {
      const content = `lockfileVersion: ${version}\n\npackages:\n\n  ${first}:\n    resolution: {integrity: x}\n\n  ${second}:\n    resolution: {integrity: x, tarball: ${OTHER}}\n`;
      assert.ok(isReported("pnpm-lock.yaml", content), version);
    }
  });

  it("are not hidden by unusual spelling", () => {
    assert.ok(isReported("yarn.lock", `# yarn lockfile v1\n\ntool@^1.0.0:\n  version "1.0.0"\n  "resolved" "${OTHER}#a"\n`));
    assert.ok(isReported("yarn.lock", `__metadata:\n  version: 8\n\n"tool@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "tool@npm:1.0.0::__archive%55rl=${encodeURIComponent(OTHER)}"\n  linkType: hard\n`));
    const archive = encodeURIComponent(OTHER);
    assert.ok(isReported("yarn.lock", `__metadata:\n  version: 8\n\n"tool@npm:^1.0.0":\n  version: 1.0.0\n  "resolution": "tool@npm:1.0.0::__archiveUrl=${archive}"\n  linkType: hard\n`));
    assert.ok(isReported("yarn.lock", `__metadata:\n  version: 8\n\n? "tool@npm:^1.0.0, tool@npm:^1.0.1"\n:\n  version: 1.0.0\n  resolution: "other@npm:1.0.0"\n  linkType: hard\n`));
    for (const line of [`'resolution': {tarball: ${OTHER}}`, `resolution : {tarball: ${OTHER}}`, `resolution: {integrity: x, tarball : ${OTHER}}`]) {
      assert.ok(isReported("pnpm-lock.yaml", `lockfileVersion: '9.0'\n\npackages:\n\n  tool@1.0.0:\n    ${line}\n`), line);
    }
    const escaped = `lockfileVersion: '9.0'\n\npackages:\n\n  tool@1.0.0:\n    resolution: {integrity: x, "tarb\\x61ll": ${OTHER}}\n`;
    const { deps, dangerousDeps } = readNpmFile("pnpm-lock.yaml", escaped, false);
    assert.deepEqual([deps, namesOf(dangerousDeps)], [[], ["tool"]]);
  });

  it("do not make a name public that also has a private address", () => {
    const content = `lockfileVersion: '6.0'\n\npackages:\n\n  /tool@1.0.0(a@1.0.0):\n    resolution: {integrity: x}\n\n  /tool@1.0.0(b@1.0.0):\n    resolution: {integrity: x, tarball: https://npm.corp.invalid/tool.tgz}\n`;
    const { deps, privateCount } = readNpmFile("pnpm-lock.yaml", content, true);
    assert.deepEqual([deps, privateCount], [[], 1]);
  });
});

describe("files in a uv.lock", () => {
  const swappedBy = (file, { name = "tool", version = "1.0", group = false } = {}) => {
    const ref = `{ name = "${name}" }`;
    const content = `[[package]]\nname = "app"\nsource = { virtual = "." }\n${group ? `[package.dev-dependencies]\ndev = [${ref}]` : `dependencies = [${ref}]`}\n\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = ${JSON.stringify(`https://files.pythonhosted.org/packages/aa/${file}`)} }\n`;
    return readPythonLock("uv.lock", content).dangerousDeps.filter((dep) => dep.isSwapped).length > 0;
  };

  it("fit the package in all usual spellings", () => {
    for (const file of ["tool-1.0.tar.gz", "Tool-2022.06.15.zip", "tool-1.0rc1.tar.gz", "tool-1.0.post2.tar.bz2", "tool-1.0-1.tar.gz", "tool-1.0.dev3.tgz", "tool-v1.0.tar.gz", "tool-1.0%2Bcu118.tar.gz"]) {
      assert.ok(!swappedBy(file), file);
    }
    assert.ok(!swappedBy("tool-1.0.txz"));
    assert.ok(!swappedBy("tool-2fa-1.0.tar.gz", { name: "tool-2fa" }));
    assert.ok(!swappedBy("tool-2-1.tar.gz", { name: "tool-2", version: "1" }));
    assert.ok(!swappedBy("tool-3-20240101.tar.gz", { name: "tool-3", version: "20240101" }));
  });

  it("are reported when they belong to a longer or unreadable name", () => {
    for (const file of ["tool-2fa-1.0.tar.gz", "tool-x-1.0.tar.gz", "tool.tar.gz", `tool-${"1".repeat(400)}.tar.gz`]) assert.ok(swappedBy(file), file);
  });

  it("are checked in groups that are left out", () => assert.ok(swappedBy("other-1.0.tar.gz", { group: true })));

  it("are checked quickly when they are crafted", () => {
    const start = performance.now();
    assert.ok(swappedBy(`x${"-1".repeat(80_000)}\n`));
    assert.ok(swappedBy(`tool-${"1-".repeat(140)}`));
    assert.ok(performance.now() - start < 1000);
  });
});

describe("packageOfAddress", () => {
  for (const [path, expected] of [
    ["/tool/-/tool-1.0.0.tgz", "tool"],
    ["/@scope/tool/-/tool-1.0.0.tgz", "@scope/tool"],
    ["/@scope%2ftool/-/tool-1.0.0.tgz", "@scope/tool"],
    ["/", null],
    ["/tool%2F..%2Fother/-/other-1.0.0.tgz", ""],
    ["//other/-/other-1.0.0.tgz", ""],
    ["/%E0%A4%A", ""],
  ]) {
    it(`${path} → ${JSON.stringify(expected)}`, () => assert.equal(packageOfAddress(NPM + path), expected));
  }
});
