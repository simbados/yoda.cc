/**
 * Checks that no request contains the name of a package that is not clearly public, and that
 * the package is listed as not checked instead. Each case runs on a
 * folder, a GitHub repository and, with one file, pasted text. Python has more cases in
 * python/privateNames.test.js. All names are invented and nothing is sent.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readNpmFile } from "../src/npm/lockRegistry.js";
import { readDirectNamesFromPackageJson } from "../src/npm/parser.js";
import { formatTable } from "../src/output/formatter.js";
import { readCargoFile } from "../src/rust/crateFilter.js";
import { parseDependencyFile as parseRustProject, readDirectNamesFromCargoToml } from "../src/rust/parser.js";
import { parsePackageInput } from "../src/packageInput.js";
import { readPyprojectToml } from "../src/python/parserCore.js";
import { orchestrate } from "../src/orchestrator.js";
import { parsePastedDependencies } from "../src/pastedDepsParser.js";
import { fetchDepsDevFindings, packagesForDepsDev } from "../src/depsdev/client.js";

const SCOPED = "@example-invalid/private-package";
const PLAIN = "example-invalid-private-package";
const GO_MODULE = "github.com/example-invalid/private-package";

const npmLock = (entry, lockfileVersion = 3) => ({
  "package-lock.json": JSON.stringify({
    lockfileVersion,
    packages: {
      "": {},
      "node_modules/NAME": entry,
      "node_modules/known": { version: "1.0.0", resolved: "https://registry.npmjs.org/known/-/known-1.0.0.tgz" },
    },
  }),
});
const oldNpmLock = (version) => ({
  "package-lock.json": JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      NAME: { version },
      known: { version: "1.0.0", resolved: "https://registry.npmjs.org/known/-/known-1.0.0.tgz" },
    },
  }),
});
const yarn = (range, resolved) => ({
  "yarn.lock": `# yarn lockfile v1


"NAME@${range}":
  version "1.0.0"
${resolved ? `  resolved "${resolved}"\n` : ""}
known@^1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/known/-/known-1.0.0.tgz#abc"
`,
});
const berry = (resolution) => ({
  "yarn.lock": `__metadata:
  version: 8

"NAME@npm:^1.0.0":
  version: 1.0.0
  resolution: "${resolution}"
  linkType: hard

"known@npm:^1.0.0":
  version: 1.0.0
  resolution: "known@npm:1.0.0"
  linkType: hard
`,
});
const bun = (...entry) => ({
  "bun.lock": JSON.stringify({
    lockfileVersion: 1,
    workspaces: { "": {} },
    packages: { NAME: entry, known: ["known@1.0.0", "", {}, "sha512-x"] },
  }),
});
const pnpm = (key, resolution) => ({
  "pnpm-lock.yaml": `lockfileVersion: '9.0'

packages:

  '${key}':
    resolution: ${resolution}

  known@1.0.0:
    resolution: {integrity: x}
`,
});
const manifest = (fields) => ({
  "package.json": JSON.stringify({ ...fields, dependencies: { known: "^1", ...fields.dependencies } }),
});
const cargo = (text) => ({ "Cargo.toml": `[dependencies]\nknown = "1"\n${text}` });
const requirements = (text) => ({ "requirements.txt": text });

/** Ecosystem → title → files. NAME stands for the private name, "known" for a public one. */
const CASES = {
  npm: {
    "package-lock.json, http address": npmLock({ version: "1.0.0", resolved: "http://npm.corp.invalid/p.tgz" }),
    "package-lock.json, Git over SSH": npmLock({ version: "1.0.0", resolved: "git+ssh://git@corp.invalid/p.git#a" }),
    "package-lock.json, folder": npmLock({ version: "1.0.0", resolved: "file:../p" }),
    "package-lock.json, no address": npmLock({ version: "1.0.0" }),
    "package-lock.json v1, Git": oldNpmLock("git+ssh://git@corp.invalid/p.git#a"),
    "package-lock.json v1, short form": oldNpmLock("github:example-invalid/p#a"),
    "package-lock.json v1, folder": oldNpmLock("file:../p"),
    "yarn.lock, private registry": yarn("^1.0.0", "https://npm.corp.invalid/p.tgz#a"),
    "yarn.lock, http address": yarn("^1.0.0", "http://npm.corp.invalid/p.tgz#a"),
    "yarn.lock, Git": yarn("git+ssh://git@corp.invalid/p.git", "git+ssh://git@corp.invalid/p.git#a"),
    "yarn.lock, SSH": yarn("ssh://git@corp.invalid/p.git", "ssh://git@corp.invalid/p.git#a"),
    "yarn.lock, folder": yarn("file:../p"),
    "yarn.lock, short form without an address": yarn("example-invalid/p"),
    "yarn.lock, offline copy": yarn("^1.0.0", "p-1.0.0.tgz#a"),
    "Yarn Berry, private address": berry("NAME@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.corp.invalid%2Fp.tgz"),
    "Yarn Berry, Git": berry("NAME@https://corp.invalid/p.git#commit=a"),
    "bun.lock, private registry": bun("NAME@1.0.0", "http://npm.corp.invalid/p.tgz", {}, "sha512-x"),
    "bun.lock, file": bun("NAME@./p-1.0.0.tgz", {}, "sha512-x"),
    "bun.lock, SSH": bun("NAME@ssh://git@corp.invalid/p.git", {}, "a"),
    "pnpm-lock.yaml, http address": pnpm("NAME@1.0.0", "{integrity: x, tarball: http://npm.corp.invalid/p.tgz}"),
    "pnpm-lock.yaml, folder": pnpm("NAME@file:../p", "{directory: ../p, type: directory}"),
    "package.json, owner/repo": manifest({ dependencies: { NAME: "example-invalid/p" } }),
    "package.json, other Git host": manifest({ dependencies: { NAME: "gitlab:example-invalid/p" } }),
    "package.json, SSH": manifest({ dependencies: { NAME: "git@corp.invalid:a/p.git" } }),
    "package.json, other registry": manifest({ dependencies: { NAME: "corp:^1" } }),
    "package.json, override of the package itself": manifest({
      dependencies: { NAME: "^1" },
      overrides: { NAME: { ".": "file:../p" } },
    }),
    "package.json, override": manifest({ dependencies: { NAME: "^1" }, overrides: { NAME: "file:../p" } }),
  },
  python: {
    "requirements.txt, --index-url": requirements("--index-url https://pypi.corp.invalid/simple\nNAME==1.0\n"),
    "requirements.txt, --extra-index-url": requirements("--extra-index-url=http://pypi.corp.invalid/simple\nNAME\n"),
    "requirements.txt, two indexes in one line": requirements(
      "--index-url https://pypi.org/simple --extra-index-url https://pypi.corp.invalid/simple\nNAME\n",
    ),
    "requirements.txt, index after another option": requirements(
      "--trusted-host pypi.corp.invalid --pypi-url=https://pypi.corp.invalid/simple\nNAME\n",
    ),
    "requirements.txt and a damaged pyproject.toml": {
      ...requirements("NAME\n"),
      "pyproject.toml": '[[tool.uv.index]]\nurl = "https://pypi.corp.invalid/simple"\n[broken',
    },
    "requirements.txt and a damaged Pipfile": {
      ...requirements("NAME\n"),
      Pipfile: '[[source]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\n[broken',
    },
    "pyproject.toml, PDM source": {
      "pyproject.toml": '[project]\ndependencies = ["NAME"]\n[[tool.pdm.source]]\nurl = "https://pypi.corp.invalid/simple"\n',
    },
    "requirements.txt, shortened option": requirements("--extra-index=https://pypi.corp.invalid/simple\nNAME\n"),
    "requirements.txt, folder and index in one line": requirements("-e libs/NAME -i https://pypi.org/simple\nNAME\nknown\n"),
    "pyproject.toml, uv override": {
      "pyproject.toml":
        '[project]\ndependencies = ["NAME", "known"]\n[tool.uv]\noverride-dependencies = ["NAME @ git+https://corp.invalid/p.git"]\n',
    },
    "pyproject.toml, Rye source": {
      "pyproject.toml": '[project]\ndependencies = ["NAME"]\n[[tool.rye.sources]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\n',
    },
    "setup.cfg, index": {
      "setup.cfg": "[easy_install]\nindex_url = https://pypi.corp.invalid/simple\n[options]\ninstall_requires =\n    NAME\n",
    },
    "pyproject.toml, uv pip settings": {
      "pyproject.toml": '[project]\ndependencies = ["NAME"]\n[tool.uv.pip]\nindex-url = "https://pypi.corp.invalid/simple"\n',
    },
    "pyproject.toml, one package from PyPI": {
      "pyproject.toml":
        '[project]\ndependencies = ["NAME", "known"]\n[tool.uv.sources]\nknown = { index = "pypi" }\n[[tool.uv.index]]\nurl = "https://pypi.corp.invalid/simple"\n',
    },
    "pyproject.toml, uv index": {
      "pyproject.toml": '[project]\ndependencies = ["NAME"]\n[[tool.uv.index]]\nurl = "https://pypi.corp.invalid/simple"\n',
    },
    "pyproject.toml, Poetry source": {
      "pyproject.toml":
        '[tool.poetry.dependencies]\nNAME = "^1"\n[[tool.poetry.source]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\npriority = "supplemental"\n',
    },
    "Pipfile.lock, second index": {
      "Pipfile.lock": JSON.stringify({
        _meta: {
          sources: [
            { name: "pypi", url: "https://pypi.org/simple" },
            { name: "corp", url: "https://pypi.corp.invalid/simple" },
          ],
        },
        default: { NAME: { version: "==1.0" }, known: { version: "==1.0", index: "pypi" } },
      }),
    },
  },
  go: {
    "go.mod, local folder": {
      "go.mod": "module m.invalid/m\ngo 1.22\nrequire github.com/known/known v1.0.0\nrequire NAME v1.0.0\nreplace NAME => ../p\n",
    },
    "go.mod, folder above": {
      "go.mod": "module m.invalid/m\ngo 1.22\nrequire github.com/known/known v1.0.0\nrequire NAME v1.0.0\nreplace NAME => ..\n",
    },
    "go.mod, quoted path": {
      "go.mod": 'module m.invalid/m\ngo 1.22\nrequire github.com/known/known v1.0.0\nrequire NAME v1.0.0\nreplace NAME v1.0.0 => "../my p"\n',
    },
    "go.sum with a go.mod that replaces the module": {
      "go.sum": "github.com/known/known v1.0.0 h1:a=\nNAME v1.0.0 h1:b=\n",
      "go.mod": "module m.invalid/m\ngo 1.22\nrequire github.com/known/known v1.0.0\nrequire NAME v1.0.0\nreplace NAME => ../p\n",
    },
    "go.mod, absolute path": {
      "go.mod": "module m.invalid/m\ngo 1.22\nrequire github.com/known/known v1.0.0\nrequire NAME v1.0.0\nreplace NAME => /srv/p\n",
    },
  },
  rust: {
    "Cargo.toml, other registry": cargo('NAME = { version = "1", registry-index = "https://corp.invalid/i" }\n'),
    "Cargo.toml, patch": cargo('NAME = "1"\n[patch.crates-io]\nNAME = { git = "https://corp.invalid/p" }\n'),
    "Cargo.toml, patch table": cargo('NAME = "1"\n[patch.crates-io.NAME]\npath = "../p"\n'),
    "Cargo.toml, dotted patch": cargo('NAME = "1"\n[patch]\ncrates-io.NAME = { path = "../p" }\n'),
    "Cargo.toml, patch in one line": cargo('NAME = "1"\n[patch]\ncrates-io = { NAME = { path = "../p" } }\n'),
    "Cargo.toml, replace": cargo(
      'NAME = "1"\n[replace]\n"https://github.com/rust-lang/crates.io-index#NAME:1.0.0" = { path = "../p" }\n',
    ),
    "Cargo.toml, replace in single quotes": cargo(
      "NAME = \"1\"\n[replace]\n'https://github.com/rust-lang/crates.io-index#NAME:1.0.0' = { path = '../p' }\n",
    ),
    "Cargo.toml, patch over several lines": cargo(
      'NAME = "1"\n[patch.crates-io]\np2 = {\n  package = "NAME",\n  path = "../p"\n}\n',
    ),
    "Cargo.toml, replace table": cargo('NAME = "1"\n[replace."NAME:1.0.0"]\npath = "../p"\n'),
    "Cargo.toml, quoted keys": cargo('NAME = { "git" = "https://corp.invalid/p" }\n'),
    "Cargo.toml, renamed patch": cargo('NAME = "1"\n[patch.crates-io]\np2 = { package = "NAME", path = "../p" }\n'),
    "Cargo.lock, http registry": {
      "Cargo.lock": '[[package]]\nname = "NAME"\nversion = "1.0.0"\nsource = "registry+http://corp.invalid/i"\n',
    },
  },
};

describe("no request contains a private package name", () => {
  const originalFetch = globalThis.fetch;
  const folders = [];
  let count = 0;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true });
  });

  /** Records all requests. GitHub answers with the given files, everything else with 404. */
  const serve = (files) => {
    const sent = [];
    globalThis.fetch = async (url, options = {}) => {
      const address = new URL(url);
      if (address.hostname !== "api.github.com") {
        sent.push(`${decodeURIComponent(url)} ${options.body ?? ""}`);
        return new Response("{}", { status: 404 });
      }
      const file = address.pathname.replace("/repos/o/r/contents", "").slice(1);
      if (!file) return Response.json(Object.keys(files).map((name) => ({ name, path: name, type: "file" })));
      if (!(file in files)) return new Response("{}", { status: 404 });
      return Response.json({ encoding: "base64", content: Buffer.from(files[file]).toString("base64") });
    };
    return sent;
  };

  /** Ways to read a project. Each returns the context for orchestrate(). */
  const ROUTES = {
    folder(files) {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-names-"));
      folders.push(folder);
      for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), text);
      return { absolutePath: folder };
    },
    GitHub: () => ({ isGithub: true, githubRef: { owner: "o", repo: "r", ref: "HEAD", subpath: "" } }),
  };

  for (const [ecosystem, cases] of Object.entries(CASES)) {
    const names = { npm: [SCOPED, PLAIN], go: [GO_MODULE] }[ecosystem] ?? [PLAIN];
    for (const [title, templates] of Object.entries(cases)) {
      for (const name of names) {
        /** Fills in the names. Answers are remembered by name, so each test needs its own. */
        const fill = () => {
          const known = `known${(count += 1)}x`;
          const files = Object.fromEntries(
            Object.entries(templates).map(([file, text]) => [
              file,
              text.replaceAll("known", known).replaceAll("NAME", name),
            ]),
          );
          return { known, files };
        };
        const isPrivate = (text) => /private-package/.test(text);

        for (const [route, open] of Object.entries(ROUTES)) {
          it(`${route}, ${title}: ${name}`, async () => {
            const { known, files } = fill();
            const sent = serve(files);
            const sections = await orchestrate(open(files), {
              ecosystems: new Set([ecosystem]),
              onWarning: async () => true,
            });
            const section = sections.get(ecosystem);
            if (route === "folder" && title.endsWith("a damaged pyproject.toml")) {
              // A folder is not read any further then. The Pipfile comes after requirements.txt.
              assert.match(section.error, /^Failed to parse pyproject\.toml/);
              assert.deepEqual(sent, []);
              return;
            }
            assert.equal(section.error, undefined);
            await fetchDepsDevFindings(packagesForDepsDev(sections.values()));

            assert.deepEqual(sent.filter(isPrivate), []);
            if (JSON.stringify(files).includes(known)) {
              assert.ok(sent.some((request) => request.includes(known)), "public packages are still looked up");
            }
            const notChecked = [...section.dangerousDeps, ...section.privatePkgs].map((pkg) => pkg.name);
            assert.deepEqual(notChecked, [name]);
          });
        }

        if (Object.keys(templates).length > 1) continue;
        it(`pasted, ${title}: ${name}`, async () => {
          const [text] = Object.values(fill().files);
          const { deps, dangerousDeps, privatePkgs } = await parsePastedDependencies(text, ecosystem);
          assert.ok(!deps.some((dep) => isPrivate(dep.name)));
          assert.deepEqual([...dangerousDeps, ...privatePkgs].map((pkg) => pkg.name), [name]);
        });
      }
    }
  }

  it("asks first when a package-lock.json has no addresses at all", async () => {
    const sent = [];
    globalThis.fetch = async (url) => (sent.push(url), new Response("{}", { status: 404 }));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-names-"));
    folders.push(folder);
    const packages = { "": {}, [`node_modules/${SCOPED}`]: { version: "1.0.0" } };
    fs.writeFileSync(path.join(folder, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
    const questions = [];
    const sections = await orchestrate(
      { absolutePath: folder },
      { ecosystems: new Set(["npm"]), onWarning: async (text) => (questions.push(text), false) },
    );
    assert.match(questions[0], /^This package-lock\.json does not say where its packages come from/);
    assert.equal(sections.get("npm").aborted, true);
    assert.deepEqual(sent, []);
  });
});

describe("packages that are not looked up", () => {
  const folders = [];
  afterEach(() => folders.splice(0).forEach((folder) => fs.rmSync(folder, { recursive: true })));
  const write = (files) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-names-"));
    folders.push(folder);
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), text);
    return folder;
  };

  it("still count as direct when the lock file takes them from npm", () => {
    const folder = write({
      "package.json": JSON.stringify({
        dependencies: { a: "catalog:", b: "^1", c: "^1" },
        resolutions: { "b@^1": "patch:b@npm%3A1.0.0#./b.patch" },
        overrides: { other: { c: "github:example-invalid/c" } },
      }),
    });
    assert.deepEqual([...readDirectNamesFromPackageJson(folder, false)].sort(), ["a", "b", "c"]);
  });

  it("do not include a crate whose patch is not in use", () => {
    const source = "registry+https://github.com/rust-lang/crates.io-index";
    const folder = write({
      "Cargo.toml": '[dependencies]\na = "1"\n[patch.crates-io]\na = { git = "https://corp.invalid/a" }\n',
      "Cargo.lock": `[[package]]\nname = "a"\nversion = "1.0.0"\nsource = "${source}"\n`,
    });
    const { deps, dangerousDeps } = parseRustProject(folder);
    assert.deepEqual(deps.map((dep) => dep.name), ["a"]);
    assert.deepEqual(dangerousDeps, []);
    assert.deepEqual([...readDirectNamesFromCargoToml(folder)], ["a"]);
  });

  it("do not include a crate that only shares its name with the repository of a patch", () => {
    const { deps, dangerousDeps } = readCargoFile(
      "Cargo.toml",
      '[dependencies]\na = "1"\na-util = "1"\nb = "1"\n[patch.crates-io]\na-util = { git = "https://host.invalid/x/a.git" }\n[patch."https://host.invalid/x/b"]\nb = { path = "../b" }\n',
    );
    assert.deepEqual(deps.map((dep) => dep.name), ["a", "b"]);
    assert.deepEqual(dangerousDeps.map((dep) => dep.name), ["a-util"]);
  });

  it("do not include a package that Poetry assigns to PyPI", () => {
    const { deps } = readPyprojectToml(
      '[project]\ndependencies = ["a>=1"]\n[tool.poetry.dependencies]\na = { source = "pypi" }\n[[tool.poetry.source]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\n',
    );
    assert.deepEqual(deps.map((dep) => dep.name), ["a"]);
  });

  it("do not include a changed copy of a package from npm", () => {
    const { deps } = readNpmFile(
      "package.json",
      JSON.stringify({ dependencies: { a: "^1", b: "file:../b", c: "^1" }, resolutions: { a: "patch:a@npm%3A^1.2#./a.patch" }, overrides: { c: "$b" } }),
    );
    assert.deepEqual(deps.map((dep) => dep.name), ["a"]);
  });

  for (const ecosystem of ["npm", "python", "go", "rust"]) {
    for (const text of [
      "git+https://user:SECRET@corp.invalid/p.git",
      "https://user:SECRET@corp.invalid/p.git",
      "ssh://git@corp.invalid/p.git",
      "git@corp.invalid:x/p.git",
      "../private/p",
      "p@file:../p",
      "@example-invalid/p@git+ssh://git@corp.invalid/p.git",
    ]) {
      it(`include "${text}" in a ${ecosystem} package search`, async () => {
        const sent = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url) => (sent.push(url), new Response("{}", { status: 404 }));
        try {
          const packageDep = parsePackageInput(text, ecosystem);
          const sections = await orchestrate({ isPackage: true, packageDep }, { ecosystems: new Set([ecosystem]) });
          assert.deepEqual(sent, []);
          assert.doesNotMatch(JSON.stringify([...sections.get(ecosystem).results]), /SECRET/i);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });
    }
  }

  it("leave the direct count of a GitHub repository right when a patch is not in use", async () => {
    const source = "registry+https://github.com/rust-lang/crates.io-index";
    const files = {
      "Cargo.toml": '[dependencies]\nghpatch = "1"\n[patch.crates-io]\nghpatch = { git = "https://corp.invalid/a" }\n',
      "Cargo.lock": `[[package]]\nname = "ghpatch"\nversion = "1.0.0"\nsource = "${source}"\n`,
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const { hostname, pathname } = new URL(url);
      const file = pathname.split("/contents")[1]?.slice(1);
      if (hostname !== "api.github.com") return new Response("{}", { status: 404 });
      if (!file) return Response.json(Object.keys(files).map((name) => ({ name, path: name, type: "file" })));
      return Response.json({ encoding: "base64", content: Buffer.from(files[file]).toString("base64") });
    };
    try {
      const githubRef = { owner: "o", repo: "r", ref: "HEAD", subpath: "" };
      const sections = await orchestrate({ isGithub: true, githubRef }, { ecosystems: new Set(["rust"]) });
      assert.deepEqual([...sections.get("rust").directNames], ["ghpatch"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("are shown without passwords", () => {
    const address = "git+https://user:SECRET@corp.invalid/p.git";
    const npm = readNpmFile("package.json", JSON.stringify({ dependencies: { a: address }, overrides: { b: address } }));
    const bunLock = JSON.stringify({ lockfileVersion: 1, packages: { a: [`a@${address}`, {}, "x"] } });
    const cargoToml = '[dependencies]\na = { git = "https://user:SECRET@corp.invalid/p" }\n';
    const results = [npm, readNpmFile("bun.lock", bunLock), readCargoFile("Cargo.toml", cargoToml)];
    for (const { dangerousDeps } of results) assert.equal(dangerousDeps.length, 1);
    assert.doesNotMatch(JSON.stringify(results), /SECRET/);
  });

  it("are named even when nothing else is in the table", () => {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      formatTable(new Map(), new Set(), { privateCount: 1, privatePkgs: [{ name: SCOPED, url: "", reason: "why" }] });
    } finally {
      console.log = log;
    }
    assert.ok(lines.includes(`    why: ${SCOPED}`), lines.join("\n"));
  });
});
