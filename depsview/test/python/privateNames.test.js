/** Checks that names of packages from elsewhere never reach PyPI, on every way into the tool. */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseGithubDependencies } from "../../src/github/parser.js";
import { orchestrate } from "../../src/orchestrator.js";
import { parsePastedDependencies } from "../../src/pastedDepsParser.js";
import { parseMultiPackageInput } from "../../src/multiPackageParser.js";
import { resolveDependencies } from "../../src/python/depResolver.js";

/** Runs one ecosystem the way the CLI does. */
const buildSection = async (ecosystem, ctx) =>
  (await orchestrate(ctx, { ecosystems: new Set([ecosystem]) })).get(ecosystem);

const GIT = 'corp-lib = { git = "https://me:SECRET@host.invalid/corp-lib.git" }';
const PRIVATE_LOCK = `[[package]]
name = "app"
source = { virtual = "." }
dependencies = [{ name = "corp-lib" }]
[[package]]
name = "corp-lib"
version = "1.0"
source = { registry = "https://pypi.corp.invalid/simple" }
`;
/** Sets of files, each naming corp-lib somewhere as a package from elsewhere. */
const PROJECTS = {
  "Git source and a plain mention": {
    "pyproject.toml": `[project]\ndependencies = ["corp-lib", "public-a"]\n[tool.uv.sources]\n${GIT}`,
    "requirements.txt": "corp-lib==1.0\npublic-a",
  },
  "private index in a lock file": {
    "uv.lock": PRIVATE_LOCK,
    "docs/requirements.txt": "Corp_Lib\npublic-a",
  },
  "workspace without a lock file": {
    "pyproject.toml": `[tool.uv.sources]\n${GIT}`,
    "packages/a/pyproject.toml": '[project]\ndependencies = ["corp-lib", "public-a"]',
  },
  "editable folder": { "requirements.txt": "corp-lib==1.0\n-e libs/corp-lib\npublic-a" },
  "editable folder that looks like a name": { "requirements.txt": "-e corp-lib[dev]\npublic-a" },
  "file next to the project": { "requirements.txt": "corp_lib-1.0-py3-none-any.whl\npublic-a\ncorp-lib" },
  "index called pypi": {
    Pipfile:
      '[[source]]\nname = "pypi"\nurl = "https://pypi.corp.invalid/simple"\n[packages]\ncorp-lib = { version = "*", index = "pypi" }\npublic-a = { version = "*", index = "public" }\n[[source]]\nname = "public"\nurl = "https://pypi.org/simple"',
  },
  "source in a development group": {
    "pyproject.toml": `[tool.poetry.dependencies]\ncorp-lib = "^1"\npublic-a = "*"\n[tool.poetry.group.dev.dependencies]\ncorp-lib = { path = "../corp-lib" }`,
  },
  "optional entry with a source": {
    "pyproject.toml": `[project]\ndependencies = ["corp-lib", "public-a"]\n[tool.poetry.dependencies]\ncorp-lib = { source = "corp", optional = true }`,
  },
  "public package that needs it, too": {
    "requirements.txt": "corp-lib @ git+https://host.invalid/corp-lib.git\npublic-a",
  },
};

/** The same for whole repositories, where the name is only marked in a file that is not listed. */
const REPOSITORIES = {
  "member of a uv workspace": {
    "uv.lock": '[manifest]\nmembers = ["app", "corp-lib"]\n[[package]]\nname = "app"\nsource = { virtual = "." }\n[[package]]\nname = "corp-lib"\nsource = { editable = "core" }',
    "docker/requirements.txt": "corp-lib\npublic-a",
  },
  "development package of a uv.lock": {
    "uv.lock": '[[package]]\nname = "app"\nsource = { virtual = "." }\n[package.dev-dependencies]\ndev = [{ name = "corp-lib" }]\n[[package]]\nname = "corp-lib"\nversion = "1"\nsource = { git = "https://host.invalid/c.git#a" }',
    "docker/requirements.txt": "corp-lib\npublic-a",
  },
  "development package of a poetry.lock": {
    "poetry.lock": '[[package]]\nname = "corp-lib"\nversion = "1"\ngroups = ["dev"]\n[package.source]\ntype = "git"\nurl = "https://host.invalid/c.git"',
    "docker/requirements.txt": "corp-lib\npublic-a",
  },
  "development package of a Pipfile.lock": {
    "Pipfile.lock": JSON.stringify({ _meta: {}, default: {}, develop: { "corp-lib": { hg: "https://host.invalid/c" } } }),
    "docker/requirements.txt": "corp-lib\npublic-a",
  },
  "file next to a lock file": {
    "uv.lock": '[[package]]\nname = "app"\nsource = { virtual = "." }',
    "requirements.txt": "-e libs/corp-lib",
    "docker/requirements.txt": "corp-lib\npublic-a",
  },
};
/** Several files in one folder. */
const FOLDERS = {
  "requirements.txt next to a Pipfile": {
    "requirements.txt": "corp-lib\npublic-a",
    Pipfile: '[packages]\ncorp-lib = { git = "https://host.invalid/c.git" }',
  },
  "skipped test requirements": {
    "requirements.txt": "corp-lib\npublic-a\n-r requirements-dev.txt",
    "requirements-dev.txt": "-e git+https://host.invalid/c.git#egg=corp-lib",
  },
  "constraints file": {
    "requirements.txt": "corp-lib\npublic-a\n-c limits.txt",
    "limits.txt": "corp-lib @ git+https://host.invalid/c.git",
  },
  "damaged pyproject.toml": {
    "requirements.txt": "corp-lib\npublic-a",
    "pyproject.toml": `[tool.uv.sources]\n${GIT}\n[broken`,
  },
  "Git extra in setup.cfg": {
    "setup.cfg": "[options]\ninstall_requires =\n  corp-lib\n  public-a\n[options.extras_require]\nx = corp-lib @ git+https://host.invalid/c.git",
  },
  "Git extra in pyproject.toml": {
    "pyproject.toml": '[project]\ndependencies = ["corp-lib", "public-a"]\n[project.optional-dependencies]\nx = ["corp-lib @ git+https://host.invalid/c.git"]',
  },
  "Mercurial source": {
    Pipfile: '[packages]\ncorp-lib = { hg = "https://host.invalid/c" }\npublic-a = "*"',
  },
};

/** Answers GitHub from the given files and PyPI with packages that all need corp-lib. */
function serve(files) {
  const asked = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    const reply = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
    if (url.hostname === "pypi.org") {
      asked.push(decodeURIComponent(url.pathname));
      return reply({
        info: { name: "public-a", version: "1.0", requires_dist: ["corp-lib>=1"] },
        releases: { "1.0": [{ upload_time: "2024-01-01T00:00:00" }] },
      });
    }
    const place = url.pathname.replace(/^\/repos\/o\/r\/contents\/?/, "");
    if (files[place] !== undefined)
      return reply({ encoding: "base64", content: Buffer.from(files[place]).toString("base64") });
    const prefix = place ? `${place}/` : "";
    const names = Object.keys(files).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
    const entries = [...new Set(names.map((n) => n.split("/")[0]))];
    return reply(
      entries.map((name) => ({ name, path: prefix + name, type: names.includes(name) ? "file" : "dir" })),
    );
  };
  return asked;
}

describe("names of packages from elsewhere are not sent to PyPI", () => {
  const folders = [];
  afterEach(() => {
    delete globalThis.fetch;
    for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
  });
  const isClean = (asked) => !asked.some((p) => /corp|secret/i.test(p));

  for (const [title, files] of Object.entries({ ...PROJECTS, ...REPOSITORIES, ...FOLDERS })) {
    it(`GitHub: ${title}`, async () => {
      const asked = serve(files);
      const githubRef = { owner: "o", repo: "r", ref: "HEAD", subpath: "" };
      const section = await buildSection("python", { isGithub: true, githubRef });
      assert.equal(section.error, undefined);
      assert.ok(isClean(asked), asked.join());
      assert.ok([...section.results.keys()].includes("public-a"));
      const elsewhere = [...section.dangerousDeps, ...section.privatePkgs];
      assert.equal(elsewhere.length, 1, "listed once");
      assert.ok(!JSON.stringify(section.dangerousDeps).includes("SECRET"));
    });

    if (title === "damaged pyproject.toml") continue; // a folder gives an error, tested below
    if (title in FOLDERS) {
      it(`folder: ${title}`, async () => {
        const asked = serve({});
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-private-"));
        folders.push(folder);
        for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), content);
        const { results, dangerousDeps } = await buildSection("python", { absolutePath: folder });
        assert.ok(isClean(asked), asked.join());
        assert.deepEqual([...results.keys()], ["public-a"]);
        assert.equal(dangerousDeps.length, 1);
      });
    }

    const [first] = Object.keys(files);
    if (Object.keys(files).length > 1) continue;
    it(`folder and paste: ${title}`, async () => {
      const asked = serve({});
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-private-"));
      folders.push(folder);
      fs.writeFileSync(path.join(folder, first), files[first]);
      await buildSection("python", { absolutePath: folder });
      const { deps } = await parsePastedDependencies(files[first], "python");
      assert.ok(isClean(asked), asked.join());
      assert.deepEqual(deps.map((d) => d.name), ["public-a"]);
    });
  }

  it("folder: a damaged file that is not listed still holds its names back", async () => {
    const asked = serve({});
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-private-"));
    folders.push(folder);
    fs.writeFileSync(path.join(folder, "requirements.txt"), "corp-lib\npublic-a");
    fs.writeFileSync(path.join(folder, "Pipfile"), `[packages]\n${GIT}\n[broken`);
    const { results } = await buildSection("python", { absolutePath: folder });
    assert.ok(isClean(asked), asked.join());
    assert.deepEqual([...results.keys()], ["public-a"]);
  });

  it("GitHub: files that include each other are read once, and empty files are fine", async () => {
    const files = { "requirements.txt": "-r a0.txt\n-r b0.txt\npublic-a", "setup.cfg": "" };
    for (let i = 0; i < 12; i++)
      for (const x of ["a", "b"]) files[`${x}${i}.txt`] = `-r a${i + 1}.txt\n-r b${i + 1}.txt`;
    serve(files);
    const answer = globalThis.fetch;
    let count = 0;
    globalThis.fetch = (url) => ((count += 1), answer(url));
    const { note } = await parseGithubDependencies({ owner: "o", repo: "r", ref: "HEAD", subpath: "" });
    assert.ok(count < 60, `${count} requests`);
    assert.match(note, /^These files do not always say/);
  });

  it("package search: addresses and paths", async () => {
    const asked = serve({});
    const text = "corp-lib @ git+https://me:SECRET@host.invalid/x.git\n./corp-dir\ngit+https://host.invalid/corp";
    const deps = parseMultiPackageInput(text, "python").map((p) => ({ name: p.name, versionSpec: p.version }));
    const results = await resolveDependencies(deps);
    assert.deepEqual(asked, []);
    assert.equal(results.size, 3);
    assert.ok(!JSON.stringify([...results]).includes("SECRET"));
  });

  it("says when a file has no content, and reads files over 1 MB", async () => {
    const ref = { owner: "o", repo: "r", ref: "HEAD", subpath: "" };
    for (const [encoding, expected] of [["none", "public-a"], ["odd", null]]) {
      globalThis.fetch = async (input, options) => {
        const isRaw = options.headers.Accept.includes("raw");
        const isFile = String(input).includes("requirements.txt");
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => (isRaw ? "public-a" : ""),
          json: async () =>
            isFile
              ? { encoding, content: "" }
              : [{ name: "requirements.txt", path: "requirements.txt", type: "file" }],
        };
      };
      if (expected) assert.equal((await parseGithubDependencies(ref)).deps[0].name, expected);
      else await assert.rejects(parseGithubDependencies(ref), /requirements\.txt.*no content/);
    }
  });
});
