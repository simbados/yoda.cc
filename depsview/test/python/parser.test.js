/**
 * Tests for src/parser.js.
 * Covers parseDependencyString, parseRequiresDist, and parseDependencyFile
 * against every fixture format and version-constraint syntax.
 */

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  parseDependencyFile,
  parseRequirementsFiles,
  parseRequiresDist,
  parseDependencyString,
  parsePyprojectToml,
  parsePipfile,
} from "../../src/python/parser.js";
import { mergePythonDeps } from "../../src/python/parserCore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(__dirname, "../fixtures");

// ── parseDependencyString ─────────────────────────────────────────────────────

describe("parseDependencyString", () => {
  /**
   * Verifies that an exact-version pin (==) is parsed into name and full spec.
   */
  test("parses exact version pin (==)", () => {
    const result = parseDependencyString("requests==2.31.0");
    assert.deepEqual(result, { name: "requests", versionSpec: "==2.31.0" });
  });

  /**
   * Verifies that a minimum-version constraint (>=) is preserved in the spec.
   */
  test("parses minimum version (>=)", () => {
    const result = parseDependencyString("requests>=2.28.0");
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2.28.0" });
  });

  /**
   * Verifies that a multi-constraint spec (>=,<) is kept as a single string.
   */
  test("parses version range (>=,<)", () => {
    const result = parseDependencyString("requests>=2.28.0,<3.0.0");
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2.28.0,<3.0.0" });
  });

  /**
   * Verifies that a compatible-release operator (~=) is preserved unchanged.
   */
  test("parses compatible release (~=)", () => {
    const result = parseDependencyString("click~=8.1");
    assert.deepEqual(result, { name: "click", versionSpec: "~=8.1" });
  });

  /**
   * Verifies that an exclusion combined with a minimum bound (!=,>=) is kept whole.
   */
  test("parses exclusion with lower bound (!=,>=)", () => {
    const result = parseDependencyString("requests!=2.29.0,>=2.28.0");
    assert.deepEqual(result, { name: "requests", versionSpec: "!=2.29.0,>=2.28.0" });
  });

  /**
   * Verifies that extras notation like requests[security] has the bracket part stripped
   * from the name while the version spec is preserved.
   */
  test("reads extras", () => {
    const result = parseDependencyString("requests[security]>=2.28.0");
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2.28.0", extras: ["security"] });
  });

  /**
   * Verifies that a package name with extras but no version returns null versionSpec.
   */
  test("reads extras when no version is given", () => {
    const result = parseDependencyString("click[testing]");
    assert.deepEqual(result, { name: "click", versionSpec: null, extras: ["testing"] });
  });

  /**
   * Verifies that a bare package name with no version constraint returns null versionSpec.
   */
  test("returns null versionSpec for bare package name", () => {
    const result = parseDependencyString("requests");
    assert.deepEqual(result, { name: "requests", versionSpec: null });
  });

  /**
   * Verifies that PyPI-style parenthesised version specs are unwrapped correctly.
   */
  test("strips surrounding parentheses from version spec", () => {
    const result = parseDependencyString("requests (>=2.28.0)");
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2.28.0" });
  });

  /**
   * Verifies that a URL-style dependency (git+https://...) returns null and is skipped.
   */
  test("returns null for git URL dependency", () => {
    const result = parseDependencyString("git+https://github.com/org/repo.git");
    assert.equal(result, null);
  });

  /**
   * Verifies that a local-path dependency (./pkg) returns null and is skipped.
   */
  test("returns null for local path dependency", () => {
    const result = parseDependencyString("./local-package");
    assert.equal(result, null);
  });

  /**
   * Verifies that a package name containing dots (common in the Python ecosystem) is accepted.
   */
  test("accepts package names with dots (e.g. zope.interface)", () => {
    const result = parseDependencyString("zope.interface>=5.0");
    assert.deepEqual(result, { name: "zope.interface", versionSpec: ">=5.0" });
  });

  /**
   * Verifies that a PEP 508 environment marker after ';' is stripped from the version spec.
   */
  test("strips environment marker after ';' from the version spec", () => {
    const result = parseDependencyString("requests>=2.0; python_version < '3.8'");
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2.0", inactive: true });
  });

  /**
   * Verifies that extras and a double-quoted environment marker are both stripped.
   */
  test("reads extras and a double-quoted environment marker", () => {
    const result = parseDependencyString('requests[socks]>=2; os_name == "nt"');
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2", extras: ["socks"], inactive: true });
  });

  /**
   * Verifies that a marker containing comparison operators does not leak into the spec
   * when the requirement itself has no version constraint.
   */
  test("returns null versionSpec when only a marker follows the name", () => {
    const result = parseDependencyString("colorama; sys_platform == 'win32'");
    assert.deepEqual(result, { name: "colorama", versionSpec: null, inactive: true });
  });

  /**
   * Verifies that a marker-only string with no requirement before ';' returns null.
   */
  test("returns null for a marker-only string", () => {
    assert.equal(parseDependencyString("; python_version < '3'"), null);
  });
});

// ── parseRequiresDist ─────────────────────────────────────────────────────────

describe("parseRequiresDist", () => {
  /**
   * Verifies that the PyPI parenthesised format "name (>=version)" is unwrapped.
   */
  test("parses parenthesised spec from PyPI", () => {
    const result = parseRequiresDist("requests (>=2.0)");
    assert.deepEqual(result, { name: "requests", versionSpec: ">=2.0" });
  });

  /**
   * Verifies that environment markers separated by ";" are stripped and the
   * dependency is still parsed correctly.
   */
  test("strips environment marker after semicolon", () => {
    const result = parseRequiresDist('click>=7.0; python_version >= "3.6"');
    assert.deepEqual(result, { name: "click", versionSpec: ">=7.0" });
  });

  /**
   * Verifies that an extras-conditional dependency ("; extra == ...") is skipped
   * because it only applies when an optional extras group is installed.
   */
  test("returns null for extras-conditional dependency", () => {
    const result = parseRequiresDist('pytest; extra == "test"');
    assert.equal(result, null);
  });

  /**
   * Verifies that multiple constraints in a requires_dist entry are preserved together.
   */
  test("preserves multiple constraints", () => {
    const result = parseRequiresDist("urllib3!=1.25.0,>=1.21.1");
    assert.deepEqual(result, { name: "urllib3", versionSpec: "!=1.25.0,>=1.21.1" });
  });

  /**
   * Verifies that null/undefined input returns null without throwing.
   */
  test("returns null for null input", () => {
    assert.equal(parseRequiresDist(null), null);
    assert.equal(parseRequiresDist(undefined), null);
    assert.equal(parseRequiresDist(""), null);
  });
});

// ── parseDependencyFile: requirements.txt fixtures ───────────────────────────

describe("requirements.txt — exact pins", () => {
  /**
   * Reads the req-exact fixture and asserts both packages are parsed with == specs.
   */
  test("detects requirements.txt as source", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "req-exact"));
    assert.equal(source, "requirements.txt");
  });

  test("parses requests==2.31.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-exact"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req, "requests not found in deps");
    assert.equal(req.versionSpec, "==2.31.0");
  });

  test("parses click==8.1.3", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-exact"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click, "click not found in deps");
    assert.equal(click.versionSpec, "==8.1.3");
  });
});

describe("requirements.txt — version ranges", () => {
  /**
   * Asserts that comma-separated range constraints are preserved as a single string.
   */
  test("parses requests>=2.28.0,<3.0.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-ranges"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0,<3.0.0");
  });

  test("parses click>=7.0.0,<=8.2.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-ranges"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, ">=7.0.0,<=8.2.0");
  });
});

describe("requirements.txt — compatible release (~=)", () => {
  /**
   * Asserts that the ~= operator is kept intact for the resolver to evaluate.
   */
  test("parses requests~=2.28.1", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-compat"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, "~=2.28.1");
  });

  test("parses click~=8.1", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-compat"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, "~=8.1");
  });
});

describe("requirements.txt — exclusions (!=)", () => {
  /**
   * Asserts that exclusion-plus-lower-bound specs are preserved in full.
   */
  test("parses requests!=2.29.0,>=2.28.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-exclude"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, "!=2.29.0,>=2.28.0");
  });

  test("parses click!=8.0.0,>=7.0.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-exclude"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, "!=8.0.0,>=7.0.0");
  });
});

describe("requirements.txt — extras notation", () => {
  /**
   * Asserts that bracket extras are stripped from the package name.
   */
  test("strips [security] from requests name", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-extras"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req, "requests not found after extras strip");
    assert.equal(req.versionSpec, ">=2.28.0");
  });

  test("strips [testing] from click name, versionSpec is null", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-extras"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click, "click not found after extras strip");
    assert.equal(click.versionSpec, null);
  });
});

describe("requirements.txt — no version constraint", () => {
  /**
   * Asserts that bare package names produce a null versionSpec (meaning "use latest").
   */
  test("requests with no version has null versionSpec", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-noversion"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, null);
  });

  test("click with no version has null versionSpec", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-noversion"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, null);
  });
});

describe("requirements.txt — comments and blank lines", () => {
  /**
   * Asserts that inline comments (#) and blank lines are ignored and do not produce
   * phantom entries. Only the two real packages should appear.
   */
  test("yields exactly 2 deps despite comments and blank lines", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-comments"));
    assert.equal(deps.length, 2);
  });

  test("inline comment does not pollute version spec", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-comments"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0");
  });
});

// ── requirements.txt — PEP 508 URL requirements ───────────────────────────────

describe("requirements.txt — PEP 508 URL requirements", () => {
  test('skips "package @ https://..." URL requirements', () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-url-deps"));
    const names = deps.map((d) => d.name);
    assert.ok(!names.includes("internal-auth"), "private wheel URL dep should be skipped");
    assert.ok(!names.includes("mylib"), "VCS URL dep should be skipped");
  });

  test("keeps plain package deps alongside URL-pinned ones", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-url-deps"));
    const names = deps.map((d) => d.name);
    assert.ok(names.includes("requests"), "requests should be kept");
    assert.ok(names.includes("click"), "click should be kept");
    assert.ok(names.includes("flask"), "flask should be kept");
  });

  test("yields exactly 3 deps from a file with 2 URL-pinned and 1 bare-URL entries", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-url-deps"));
    assert.equal(deps.length, 3);
  });
});

// ── parseDependencyFile: pyproject.toml PEP 621 ───────────────────────────────

describe("pyproject.toml — PEP 621 [project] dependencies", () => {
  /**
   * Asserts that [project].dependencies is parsed and [project.optional-dependencies]
   * (dev extras) is ignored.
   */
  test("detects pyproject.toml as source", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "pyproject-pep621"));
    assert.equal(source, "pyproject.toml");
  });

  test("returns exactly 2 deps (optional-dependencies excluded)", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-pep621"));
    assert.equal(deps.length, 2);
  });

  test("parses requests>=2.28.0,<3.0.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-pep621"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0,<3.0.0");
  });

  test("parses click==8.1.3", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-pep621"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, "==8.1.3");
  });
});

// ── parsePyprojectToml: PEP 508 environment markers ──────────────────────────

describe("parsePyprojectToml — PEP 508 environment markers in [project] dependencies", () => {
  /**
   * Asserts that the multiline dependency array from pyca/cryptography (single-quoted
   * marker values inside double-quoted strings, interleaved comments) yields exactly
   * the three real requirements and no marker values such as 3.15, PyPy or 3.11.
   */
  test("parses the pyca/cryptography multiline array, merging cffi", () => {
    const content = [
      "[project]",
      'name = "cryptography"',
      "dependencies = [",
      "    # Must be kept in sync with `build-system.requires`",
      "    \"cffi>=2.0.0; platform_python_implementation != 'PyPy'\",",
      "    \"cffi>=2.1.1; python_version >= '3.15' and platform_python_implementation != 'PyPy'\",",
      "    # Must be kept in sync with ./.github/requirements/build-requirements.{in,txt}",
      "    \"typing-extensions>=4.13.2; python_version < '3.11'\",",
      "]",
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "cffi", versionSpec: ">=2.0.0,>=2.1.1" },
      { name: "typing-extensions", versionSpec: ">=4.13.2", inactive: true },
    ]);
  });

  /**
   * Asserts that a comment line containing an apostrophe and double quotes is skipped
   * rather than opening a string that swallows the following entries.
   */
  test("ignores a comment line containing an apostrophe and double quotes", () => {
    const content = [
      "[project]",
      "dependencies = [",
      '    # don\'t "pin" here',
      '    "requests>=2.0",',
      '    "click",',
      "]",
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "requests", versionSpec: ">=2.0" },
      { name: "click", versionSpec: null },
    ]);
  });

  /**
   * Asserts that a TOML literal string ('...') may contain double quotes in its marker.
   */
  test("parses single-quoted literal strings with double-quoted marker values", () => {
    const content = [
      "[project]",
      "dependencies = [",
      "    'click>=7; python_version < \"3.8\"',",
      "    'rich',",
      "]",
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "click", versionSpec: ">=7", inactive: true },
      { name: "rich", versionSpec: null },
    ]);
  });

  /**
   * Asserts that a single-line inline array with markers is parsed into real deps only.
   */
  test("parses a single-line inline array with markers", () => {
    const content = [
      "[project]",
      'dependencies = ["cffi>=2.0.0; platform_python_implementation != \'PyPy\'", \'click>=7; os_name == "nt"\', "idna"]',
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "cffi", versionSpec: ">=2.0.0" },
      { name: "click", versionSpec: ">=7", inactive: true },
      { name: "idna", versionSpec: null },
    ]);
  });

  /**
   * Asserts that backslash-escaped double quotes inside a basic string do not end it early.
   */
  test("keeps escaped double quotes inside a basic string as content", () => {
    const content = [
      "[project]",
      'dependencies = ["click>=7; python_version < \\"3.8\\"", "idna"]',
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "click", versionSpec: ">=7", inactive: true },
      { name: "idna", versionSpec: null },
    ]);
  });
});

// ── parsePyprojectToml: brackets inside [project] dependency arrays ──────────

describe("parsePyprojectToml — brackets inside [project] dependency arrays", () => {
  /**
   * Asserts that an extras entry on its own line does not close the multiline array,
   * so entries after it are still collected.
   */
  test("keeps entries after an extras entry on its own line", () => {
    const content = [
      "[project]",
      "dependencies = [",
      '    "requests[socks]>=2",',
      '    "click",',
      "]",
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "requests", versionSpec: ">=2", extras: ["socks"] },
      { name: "click", versionSpec: null },
    ]);
  });

  /**
   * Asserts that brackets in a full-line comment and in a trailing inline comment are
   * ignored, and that the array still closes at its real `]` so later keys are not read.
   */
  test("ignores brackets inside comments and stops at the real closing bracket", () => {
    const content = [
      "[project]",
      "dependencies = [",
      "    # see [docs] for ]",
      '    "attrs",  # pinned]',
      '    "idna>=3",',
      '    "rich",',
      "]",
      'name = "x"',
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "attrs", versionSpec: null },
      { name: "idna", versionSpec: ">=3" },
      { name: "rich", versionSpec: null },
    ]);
  });

  /**
   * Asserts that a single-line array containing an extras entry is parsed in full.
   */
  test("parses a single-line array containing an extras entry", () => {
    const content = ["[project]", 'dependencies = ["requests[socks]>=2", "click"]', ""].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "requests", versionSpec: ">=2", extras: ["socks"] },
      { name: "click", versionSpec: null },
    ]);
  });

  /**
   * Asserts that extras inside a single-quoted literal string on its own line do not
   * close the multiline array.
   */
  test("keeps entries after extras inside a single-quoted literal string", () => {
    const content = [
      "[project]",
      "dependencies = [",
      "    'uvicorn[standard]>=0.30',",
      "    'httpx',",
      "]",
      "",
    ].join("\n");
    assert.deepEqual(parsePyprojectToml(content), [
      { name: "uvicorn", versionSpec: ">=0.30", extras: ["standard"] },
      { name: "httpx", versionSpec: null },
    ]);
  });

  /**
   * Asserts that a damaged file gives an error instead of a list that may be incomplete.
   */
  test("throws for an array without an end", () => {
    const content = [
      "[project]",
      "dependencies = [",
      '    "requests[socks]>=2",',
      '    "click",',
      "[project.urls]",
      'Homepage = "https://example.invalid/home"',
      'docs = "sphinx>=7"',
      "",
    ].join("\n");
    assert.throws(() => parsePyprojectToml(content), /Invalid TOML in line 5/);
  });
});

// ── requirements.txt: PEP 508 environment markers ────────────────────────────

describe("requirements.txt — PEP 508 environment markers", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-markers-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("strips single- and double-quoted markers from requirement lines", () => {
    fs.writeFileSync(
      path.join(tmpDir, "requirements.txt"),
      "cffi>=2.0.0; platform_python_implementation != 'PyPy'\n" +
        'requests[socks]>=2; os_name == "nt"\n' +
        "typing-extensions>=4.13.2 ; python_version < '3.11'\n",
    );
    const { deps } = parseDependencyFile(tmpDir);
    assert.deepEqual(deps, [
      { name: "cffi", versionSpec: ">=2.0.0" },
      { name: "requests", versionSpec: ">=2", extras: ["socks"], inactive: true },
      { name: "typing-extensions", versionSpec: ">=4.13.2", inactive: true },
    ]);
  });
});

// ── parseDependencyFile: pyproject.toml Poetry ───────────────────────────────

describe("pyproject.toml — Poetry [tool.poetry.dependencies]", () => {
  /**
   * Asserts that the python version entry is excluded and ^ is normalised to >=.
   */
  test("excludes the python version entry", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-poetry"));
    const python = deps.find((d) => d.name === "python");
    assert.equal(python, undefined);
  });

  test("returns exactly 2 deps", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-poetry"));
    assert.equal(deps.length, 2);
  });

  test("converts Poetry ^ to a range for requests", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-poetry"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0,<3");
  });

  test("preserves standard PEP 440 spec for click", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pyproject-poetry"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, ">=8.0.0,<9.0.0");
  });
});

// ── parseDependencyFile: setup.cfg ───────────────────────────────────────────

describe("setup.cfg — [options] install_requires", () => {
  /**
   * Asserts that multiline install_requires entries are all collected.
   */
  test("detects setup.cfg as source", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "setup-cfg"));
    assert.equal(source, "setup.cfg");
  });

  test("parses requests>=2.28.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "setup-cfg"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0");
  });

  test("parses click==8.1.3", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "setup-cfg"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, "==8.1.3");
  });
});

// ── parseDependencyFile: Pipfile ──────────────────────────────────────────────

describe("Pipfile — [packages]", () => {
  /**
   * Asserts that [packages] entries are parsed and [dev-packages] are not included.
   */
  test("detects Pipfile as source", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "pipfile"));
    assert.equal(source, "Pipfile");
  });

  test("returns exactly 2 deps ([dev-packages] excluded)", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pipfile"));
    assert.equal(deps.length, 2);
  });

  test("parses requests with >= spec", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pipfile"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0");
  });

  test('parses click "*" as null versionSpec', () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "pipfile"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, null);
  });
});

// ── parseDependencyFile: manifest.json (Home Assistant) ──────────────────────

describe("manifest.json — exact pins", () => {
  /**
   * Asserts that manifest.json is detected as the source file and that exact-version
   * entries in `requirements` are parsed correctly.
   */
  test("detects manifest.json as source", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "manifest-exact"));
    assert.equal(source, "manifest.json");
  });

  test("returns exactly 2 deps", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-exact"));
    assert.equal(deps.length, 2);
  });

  test("parses requests==2.31.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-exact"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, "==2.31.0");
  });

  test("parses click==8.1.3", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-exact"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, "==8.1.3");
  });
});

describe("manifest.json — version ranges", () => {
  /**
   * Asserts that comma-separated range constraints inside a JSON string are preserved.
   */
  test("parses requests>=2.28.0,<3.0.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-ranges"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, ">=2.28.0,<3.0.0");
  });

  test("parses click>=7.0.0,<=8.2.0", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-ranges"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, ">=7.0.0,<=8.2.0");
  });
});

describe("manifest.json — no version constraint", () => {
  /**
   * Asserts that bare package names in the requirements array produce null versionSpec.
   */
  test("requests with no version has null versionSpec", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-noversion"));
    const req = deps.find((d) => d.name === "requests");
    assert.ok(req);
    assert.equal(req.versionSpec, null);
  });

  test("click with no version has null versionSpec", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-noversion"));
    const click = deps.find((d) => d.name === "click");
    assert.ok(click);
    assert.equal(click.versionSpec, null);
  });
});

describe("manifest.json — empty requirements", () => {
  /**
   * Asserts that an empty requirements array returns zero deps without errors.
   * HA integrations that use only built-in Python libraries have no requirements.
   */
  test("returns 0 deps for empty requirements array", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-empty"));
    assert.equal(deps.length, 0);
  });

  test("still detects manifest.json as source when requirements is empty", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "manifest-empty"));
    assert.equal(source, "manifest.json");
  });
});

describe("manifest.json — non-requirements fields ignored", () => {
  /**
   * Asserts that HA-specific top-level fields (domain, name, codeowners, etc.)
   * are not treated as dependencies.
   */
  test("domain and name are not parsed as deps", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "manifest-exact"));
    const domain = deps.find((d) => d.name === "domain" || d.name === "test_integration");
    assert.equal(domain, undefined);
  });
});

// ── parseRequirementsTxt: security ───────────────────────────────────────────

describe("parseRequirementsTxt — security: path traversal via -r include", () => {
  let tmpDir, projectDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-sec-"));
    projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("does not read a file outside the project root via ../ traversal", () => {
    // Place a file one level above the project root that a -r include could reach
    fs.writeFileSync(path.join(tmpDir, "outside.txt"), "evil-package\n");
    fs.writeFileSync(path.join(projectDir, "requirements.txt"), "-r ../outside.txt\nrequests\n");
    const { deps } = parseDependencyFile(projectDir);
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "in-project package should be present",
    );
    assert.ok(
      !deps.some((d) => d.name === "evil-package"),
      "out-of-project package must not appear",
    );
  });

  test("does not read an absolute path via -r include", () => {
    // Write a file at an absolute path that is outside the project
    const outsidePath = path.join(tmpDir, "absolute-outside.txt");
    fs.writeFileSync(outsidePath, "evil-absolute\n");
    fs.writeFileSync(
      path.join(projectDir, "requirements.txt"),
      // Use the absolute path directly as the include target
      `-r ${outsidePath}\nrequests\n`,
    );
    const { deps } = parseDependencyFile(projectDir);
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "in-project package should be present",
    );
    assert.ok(
      !deps.some((d) => d.name === "evil-absolute"),
      "absolute-path package must not appear",
    );
  });
});

describe("parseRequirementsTxt — security: circular -r includes", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-circ-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("does not hang or crash on a self-referencing -r include", () => {
    fs.writeFileSync(path.join(tmpDir, "requirements.txt"), "-r requirements.txt\nrequests\n");
    const { deps } = parseDependencyFile(tmpDir);
    assert.ok(deps.some((d) => d.name === "requests"));
  });

  test("does not hang on a two-file circular include chain (A includes B includes A)", () => {
    fs.writeFileSync(path.join(tmpDir, "requirements.txt"), "-r b.txt\nrequests\n");
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "-r requirements.txt\nclick\n");
    const { deps } = parseDependencyFile(tmpDir);
    assert.ok(deps.some((d) => d.name === "requests"));
    assert.ok(deps.some((d) => d.name === "click"));
  });
});

// ── parseRequirementsTxt: --include-tests filtering ──────────────────────────

describe("parseRequirementsTxt — test -r include filtering", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-filter-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("skips -r requirements-test.txt by default", () => {
    fs.writeFileSync(path.join(tmpDir, "requirements.txt"), "-r requirements-test.txt\nrequests\n");
    fs.writeFileSync(path.join(tmpDir, "requirements-test.txt"), "pytest\n");
    const { deps } = parseDependencyFile(tmpDir);
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "prod dep should be present",
    );
    assert.ok(!deps.some((d) => d.name === "pytest"), "test dep must be absent by default");
  });

  test("includes -r requirements-test.txt when includeTests is true", () => {
    fs.writeFileSync(path.join(tmpDir, "requirements.txt"), "-r requirements-test.txt\nrequests\n");
    fs.writeFileSync(path.join(tmpDir, "requirements-test.txt"), "pytest\n");
    const { deps } = parseDependencyFile(tmpDir, { includeTests: true });
    assert.ok(
      deps.some((d) => d.name === "pytest"),
      "test dep should be present with includeTests",
    );
  });

  test("skips -r dev-requirements.txt by default", () => {
    fs.writeFileSync(path.join(tmpDir, "requirements.txt"), "-r dev-requirements.txt\nrequests\n");
    fs.writeFileSync(path.join(tmpDir, "dev-requirements.txt"), "black\n");
    const { deps } = parseDependencyFile(tmpDir);
    assert.ok(!deps.some((d) => d.name === "black"), "dev dep must be absent by default");
  });

  test("skips -r requirements-ci.txt by default", () => {
    fs.writeFileSync(path.join(tmpDir, "requirements.txt"), "-r requirements-ci.txt\nrequests\n");
    fs.writeFileSync(path.join(tmpDir, "requirements-ci.txt"), "tox\n");
    const { deps } = parseDependencyFile(tmpDir);
    assert.ok(!deps.some((d) => d.name === "tox"), "ci dep must be absent by default");
  });
});

// ── parsePyprojectToml: --include-tests (Poetry dev-deps) ────────────────────

describe("parsePyprojectToml — includeTests: Poetry dev-dependencies", () => {
  const content = `
[tool.poetry.dependencies]
python = "^3.11"
requests = "^2.28"

[tool.poetry.dev-dependencies]
pytest = "^8.0"
black = "^24.0"
`;

  test("excludes dev-dependencies by default", () => {
    const deps = parsePyprojectToml(content);
    assert.ok(!deps.some((d) => d.name === "pytest"), "pytest should be absent by default");
    assert.ok(!deps.some((d) => d.name === "black"), "black should be absent by default");
  });

  test("includes dev-dependencies when includeTests is true", () => {
    const deps = parsePyprojectToml(content, true);
    assert.ok(
      deps.some((d) => d.name === "pytest"),
      "pytest should be present with includeTests",
    );
    assert.ok(
      deps.some((d) => d.name === "black"),
      "black should be present with includeTests",
    );
  });

  test("still includes prod deps when includeTests is true", () => {
    const deps = parsePyprojectToml(content, true);
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "requests should always be present",
    );
  });
});

describe("parsePyprojectToml — includeTests: Poetry group dependencies", () => {
  const content = `
[tool.poetry.dependencies]
requests = "^2.28"

[tool.poetry.group.dev.dependencies]
pytest = "^8.0"

[tool.poetry.group.lint.dependencies]
ruff = "^0.4"
`;

  test("excludes group dependencies by default", () => {
    const deps = parsePyprojectToml(content);
    assert.ok(!deps.some((d) => d.name === "pytest"), "pytest should be absent by default");
    assert.ok(!deps.some((d) => d.name === "ruff"), "ruff should be absent by default");
  });

  test("includes group dependencies when includeTests is true", () => {
    const deps = parsePyprojectToml(content, true);
    assert.ok(
      deps.some((d) => d.name === "pytest"),
      "pytest should be present with includeTests",
    );
    assert.ok(
      deps.some((d) => d.name === "ruff"),
      "ruff should be present with includeTests",
    );
  });
});

// ── parsePipfile: --include-tests (dev-packages) ──────────────────────────────

describe("parsePipfile — includeTests: dev-packages", () => {
  const content = `
[packages]
requests = ">=2.28.0"
click = "*"

[dev-packages]
pytest = "*"
black = ">=24.0"
`;

  test("excludes dev-packages by default", () => {
    const deps = parsePipfile(content);
    assert.ok(!deps.some((d) => d.name === "pytest"), "pytest should be absent by default");
    assert.ok(!deps.some((d) => d.name === "black"), "black should be absent by default");
  });

  test("includes dev-packages when includeTests is true", () => {
    const deps = parsePipfile(content, true);
    assert.ok(
      deps.some((d) => d.name === "pytest"),
      "pytest should be present with includeTests",
    );
    assert.ok(
      deps.some((d) => d.name === "black"),
      "black should be present with includeTests",
    );
  });

  test("still includes [packages] entries when includeTests is true", () => {
    const deps = parsePipfile(content, true);
    assert.ok(
      deps.some((d) => d.name === "requests"),
      "requests should always be present",
    );
    assert.ok(
      deps.some((d) => d.name === "click"),
      "click should always be present",
    );
  });

  test("[packages] count is exactly 2 by default", () => {
    const deps = parsePipfile(content);
    assert.equal(deps.length, 2);
  });

  test("[packages] + [dev-packages] count is exactly 4 with includeTests", () => {
    const deps = parsePipfile(content, true);
    assert.equal(deps.length, 4);
  });
});

// ── parseDependencyFile: error handling ──────────────────────────────────────

describe("parseDependencyFile — error handling", () => {
  /**
   * Asserts that a directory with no recognised dependency file throws an error
   * with a descriptive message listing the files it looked for.
   */
  test("throws when no dependency file is found", () => {
    // __dirname is the test/ directory — it contains only .js files and fixtures/,
    // none of which match the filenames parseDependencyFile looks for.
    assert.throws(() => parseDependencyFile(__dirname), /No dependency file found/);
  });

  test("error message lists requirements_all.txt among the searched files", () => {
    assert.throws(() => parseDependencyFile(__dirname), /requirements_all\.txt/);
  });
});

// ── mergePythonDeps ────────────────────────────────────────────────────

describe("mergePythonDeps", () => {
  test("deduplicates a package listed in two files by normalised name", () => {
    const merged = mergePythonDeps([
      { name: "requests", versionSpec: "==2.31.0" },
      { name: "Requests", versionSpec: null },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].name, "requests", "first occurrence casing is preserved");
  });

  test("combines version constraints from both files with a comma", () => {
    const merged = mergePythonDeps([
      { name: "flask", versionSpec: ">=2.0" },
      { name: "flask", versionSpec: "<3.0" },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].versionSpec, ">=2.0,<3.0");
  });

  test("keeps a non-null spec when the other occurrence has none", () => {
    const merged = mergePythonDeps([
      { name: "click", versionSpec: null },
      { name: "click", versionSpec: "==8.1.3" },
    ]);
    assert.equal(merged[0].versionSpec, "==8.1.3");
  });

  test("returns an empty array for empty input", () => {
    assert.deepEqual(mergePythonDeps([]), []);
  });
});

// ── requirements_all.txt support ─────────────────────────────────────────────

describe("parseDependencyFile — requirements_all.txt", () => {
  /**
   * The req-all fixture has both requirements.txt (requests, click) and
   * requirements_all.txt (flask, requests). Both must be parsed, with the
   * duplicate `requests` collapsed to a single entry.
   */
  test("parses and merges both requirements files", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-all"));
    const names = deps.map((d) => d.name).sort();
    assert.deepEqual(names, ["click", "flask", "requests"]);
  });

  test("source label lists both requirements files", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "req-all"));
    assert.equal(source, "requirements_all.txt, requirements.txt");
  });

  /**
   * The req-all-ref fixture's requirements_all.txt pulls requirements.txt in
   * via `-r`. The shared visited-set must stop requirements.txt being parsed
   * a second time as a standalone file, so each package appears exactly once.
   */
  test("does not double-count a requirements.txt pulled in via -r include", () => {
    const { deps } = parseDependencyFile(path.join(fixtures, "req-all-ref"));
    const names = deps.map((d) => d.name).sort();
    assert.deepEqual(names, ["click", "flask", "requests"]);
    assert.equal(deps.filter((d) => d.name === "requests").length, 1);
  });

  test("source label omits the -r-included requirements.txt", () => {
    const { source } = parseDependencyFile(path.join(fixtures, "req-all-ref"));
    assert.equal(source, "requirements_all.txt");
  });
});

// ── parseRequirementsFiles (direct) ──────────────────────────────────────────

describe("parseRequirementsFiles", () => {
  test("returns null when no requirements file is present", () => {
    assert.equal(parseRequirementsFiles(path.join(fixtures, "pyproject-pep621"), false), null);
  });

  test("parses a lone requirements.txt with no requirements_all.txt", () => {
    const result = parseRequirementsFiles(path.join(fixtures, "req-exact"), false);
    assert.equal(result.source, "requirements.txt");
    assert.equal(result.deps.length, 2);
  });

  test("skips -r includes that point outside projectRoot through a symlink", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-symlink-outer-"));
    const proj = path.join(outer, "project");
    fs.mkdirSync(proj);
    try {
      const secretFile = path.join(outer, "outside.txt");
      fs.writeFileSync(secretFile, "leaked-secret-pkg==1.0.0\n");
      fs.symlinkSync(secretFile, path.join(proj, "extra.txt"));
      fs.writeFileSync(path.join(proj, "requirements.txt"), "requests==2.31.0\n-r extra.txt\n");

      const { deps } = parseRequirementsFiles(proj, false);
      assert.deepEqual(
        deps.map((d) => d.name),
        ["requests"],
      );
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });

  test("deduplicates requirements.txt pulled in via -r when projectPath goes through a symlink", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-symlink-proj-"));
    const realProj = path.join(outer, "real-project");
    const linkProj = path.join(outer, "link-project");
    fs.mkdirSync(realProj);
    fs.symlinkSync(realProj, linkProj);
    try {
      fs.writeFileSync(path.join(realProj, "requirements.txt"), "requests==2.31.0\n");
      fs.writeFileSync(path.join(realProj, "requirements_all.txt"), "-r requirements.txt\nflask==3.0.0\n");

      const { deps, source } = parseRequirementsFiles(linkProj, false);
      assert.equal(source, "requirements_all.txt");
      assert.deepEqual(
        deps.map((d) => `${d.name}${d.versionSpec}`).sort(),
        ["flask==3.0.0", "requests==2.31.0"],
      );
    } finally {
      fs.rmSync(outer, { recursive: true, force: true });
    }
  });
});
