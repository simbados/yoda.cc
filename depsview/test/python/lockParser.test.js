/** Tests for src/python/lockParser.js. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readPythonLock } from "../../src/python/lockParser.js";

const PYPI = 'source = { registry = "https://pypi.org/simple" }';
const UV_LOCK = `
version = 1
[manifest]
members = ["app", "tools"]

[[package]]
name = "app"
source = { virtual = "." }
dependencies = [{ name = "requests", extra = ["socks"] }, { name = "tools" }, { name = "mine" }]
[package.optional-dependencies]
fast = [{ name = "orjson" }]
[package.dev-dependencies]
dev = [{ name = "pytest" }]

[[package]]
name = "tools"
version = "1"
source = { editable = "packages/tools" }
dependencies = [{ name = "corp-lib" }, { name = "numpy", version = "2.0" }]

[[package]]
name = "requests"
version = "2.31.0"
${PYPI}
dependencies = [{ name = "idna" }]
[package.optional-dependencies]
socks = [{ name = "pysocks" }]
unused = [{ name = "chardet" }]

[[package]]
name = "mine"
version = "0.1"
source = { git = "https://t0ken@host.invalid/mine.git#abc" }

[[package]]
name = "corp-lib"
version = "3"
source = { registry = "https://pypi.corp.invalid/simple" }
${["idna", "pysocks", "chardet", "orjson", "pytest"]
  .map((name) => `[[package]]\nname = "${name}"\nversion = "1.0"\n${PYPI}`)
  .join("\n")}
[[package]]
name = "numpy"
version = "1.26"
${PYPI}
[[package]]
name = "numpy"
version = "2.0"
${PYPI}
`;

describe("uv.lock", () => {
  const result = readPythonLock("uv.lock", UV_LOCK);

  it("lists what the project needs, with the wanted extras", () => {
    assert.deepEqual(result.deps, [
      { name: "requests", version: "2.31.0", direct: true, dependencies: ["idna@1.0", "pysocks@1.0"] },
      { name: "numpy", version: "2.0", direct: true, dependencies: [] },
      { name: "idna", version: "1.0", direct: false, dependencies: [] },
      { name: "pysocks", version: "1.0", direct: false, dependencies: [] },
    ].sort((a, b) => result.deps.findIndex((d) => d.name === a.name) - result.deps.findIndex((d) => d.name === b.name)));
    assert.match(result.note, /^4 locked packages are left out/);
  });

  it("holds back packages from Git and other indexes", () => {
    assert.deepEqual(result.dangerousDeps, [
      { name: "mine", spec: "https://host.invalid/mine.git#abc", reason: "git source" },
    ]);
    assert.deepEqual(result.privatePkgs, [{ name: "corp-lib", url: "https://pypi.corp.invalid/simple" }]);
  });

  it("names the workspace folders it covers", () => {
    assert.deepEqual(result.coveredFolders, [".", "packages/tools"]);
  });

  it("includes development groups when asked", () => {
    const { deps } = readPythonLock("uv.lock", UV_LOCK, { includeTests: true });
    assert.equal(deps.find((d) => d.name === "pytest")?.direct, true);
  });
});

const POETRY_PACKAGES = `
[[package]]
name = "Requests"
version = "2.31.0"
optional = false
[package.dependencies]
idna = ">=2"
PySocks = {version = ">=1.5", optional = true, markers = "extra == \\"socks\\""}
[package.extras]
socks = ["PySocks (>=1.5)"]

[[package]]
name = "idna"
version = "3.4"
optional = false

[[package]]
name = "pysocks"
version = "1.7"
optional = false

[[package]]
name = "pytest"
version = "8.0"
optional = false

[[package]]
name = "corp"
version = "1.0"
optional = false
[package.source]
type = "legacy"
url = "https://pypi.corp.invalid/simple"
`;
const PYPROJECT = `
[tool.poetry.dependencies]
python = "^3.12"
requests = { version = "^2", extras = ["socks"] }
corp = { version = "*", source = "corp" }
[tool.poetry.group.dev.dependencies]
pytest = "*"
`;

describe("poetry.lock", () => {
  const namesOf = (r) => r.deps.map((d) => d.name).sort();

  it("uses pyproject.toml when the lock does not mark development packages", () => {
    const result = readPythonLock("poetry.lock", POETRY_PACKAGES, { manifest: PYPROJECT });
    assert.deepEqual(namesOf(result), ["Requests", "idna", "pysocks"]);
    assert.deepEqual(result.deps.filter((d) => d.direct).map((d) => d.name), ["Requests"]);
    assert.deepEqual(result.deps[0].dependencies, ["idna@3.4", "pysocks@1.7"]);
    assert.deepEqual(result.privatePkgs.map((d) => d.name), ["corp"]);
  });

  it("lists everything, with a note, when it cannot tell", () => {
    const result = readPythonLock("poetry.lock", POETRY_PACKAGES);
    assert.deepEqual(namesOf(result), ["Requests", "idna", "pysocks", "pytest"]);
    assert.ok(result.deps.every((d) => !("direct" in d)));
    assert.match(result.note, /does not say which packages are only for development/);
  });

  it("uses the marks of old and new files", () => {
    for (const mark of [(dev) => `category = "${dev ? "dev" : "main"}"`, (dev) => `groups = ["${dev ? "dev" : "main"}"]`]) {
      const text = POETRY_PACKAGES.replace(/name = "(\w+)"\nversion/g, (_, n) => `name = "${n}"\n${mark(n === "pytest")}\nversion`);
      assert.deepEqual(namesOf(readPythonLock("poetry.lock", text)), ["Requests", "idna", "pysocks"]);
      assert.equal(readPythonLock("poetry.lock", text, { includeTests: true }).deps.length, 4);
    }
  });
});

describe("Pipfile.lock", () => {
  const lock = (sources) =>
    JSON.stringify({
      _meta: { sources },
      default: {
        requests: { version: "==2.31.0", index: "pypi" },
        idna: { version: "==3.4" },
        mine: { git: "https://host.invalid/mine.git", ref: "abc" },
        corp: { version: "==1.0", index: "corp" },
      },
      develop: { pytest: { version: "==8.0" } },
    });
  const pypi = { name: "pypi", url: "https://pypi.org/simple" };
  const corp = { name: "corp", url: "https://pypi.corp.invalid/simple" };

  it("lists the packages from PyPI", () => {
    const result = readPythonLock("Pipfile.lock", lock([pypi]), { manifest: '[packages]\nrequests = "*"' });
    assert.deepEqual(result.deps, [
      { name: "requests", version: "2.31.0", direct: true },
      { name: "idna", version: "3.4", direct: false },
    ]);
    assert.deepEqual(result.dangerousDeps.map((d) => d.name), ["mine"]);
    assert.deepEqual(result.privatePkgs, [{ name: "corp", url: "corp" }]);
  });

  it("counts a package as direct when its manifest also names a private index", () => {
    const manifest =
      '[[source]]\nname = "pypi"\nurl = "https://pypi.org/simple"\n[[source]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\n[packages]\nrequests = "*"';
    const { deps } = readPythonLock("Pipfile.lock", lock([pypi, corp]), { manifest });
    assert.deepEqual(deps, [{ name: "requests", version: "2.31.0", direct: true }]);
  });

  it("holds packages without an index back when any index is private", () => {
    for (const sources of [[corp, pypi], [pypi, corp]]) {
      const { deps, privatePkgs } = readPythonLock("Pipfile.lock", lock(sources));
      assert.deepEqual(deps.map((d) => d.name), ["requests"]);
      assert.deepEqual(privatePkgs, [{ name: "idna", url: corp.url }, { name: "corp", url: corp.url }]);
    }
  });
});

it("a Poetry project with a second index keeps the packages of its extras", () => {
  const manifest =
    '[tool.poetry.dependencies]\nweb = { version = "^1", extras = ["standard"] }\n[[tool.poetry.source]]\nname = "corp"\nurl = "https://pypi.corp.invalid/simple"\npriority = "supplemental"';
  const content =
    '[[package]]\nname = "web"\nversion = "1.0"\n[package.extras]\nstandard = ["fast"]\n[[package]]\nname = "fast"\nversion = "2.0"\noptional = true\n';
  const { deps } = readPythonLock("poetry.lock", content, { manifest });
  assert.deepEqual(deps.map((d) => [d.name, d.direct]), [["web", true], ["fast", false]]);
});

it("a Poetry project with only development packages lists none", () => {
  const manifest = '[tool.poetry.dependencies]\npython = "^3.12"\n[tool.poetry.group.dev.dependencies]\npytest = "*"';
  const { deps, note } = readPythonLock("poetry.lock", POETRY_PACKAGES, { manifest });
  assert.deepEqual(deps, []);
  assert.match(note, /^5 locked packages are left out/);
});

it("notes paths that are lost with private packages", () => {
  const text = UV_LOCK.replace('version = "3"\n', 'version = "3"\ndependencies = [{ name = "idna" }]\n');
  assert.match(readPythonLock("uv.lock", text).note, /some paths are missing/);
});
