/** Tests for src/python/markers.js. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { markerApplies, markerCanApply } from "../../src/python/markers.js";

describe("markerApplies — newest Python on 64-bit Linux", () => {
  for (const [marker, expected] of [
    ["", true],
    ["python_version < '3.11'", false],
    ['python_version >= "3.8" and python_version < "4.0"', true],
    ["'3.11' > python_version", false],
    ["python_version == '3.12'", false],
    ["python_version == '3.*'", true],
    ["sys_platform == 'win32'", false],
    ["sys_platform != 'win32' and (os_name == 'posix' or os_name == 'nt')", true],
    ["sys_platform == 'win32' or python_version >= '3' and os_name == 'posix'", true],
    ["platform_python_implementation != 'PyPy'", true],
    ["sys_platform in 'linux darwin'", true],
    ["'linux' not in sys_platform", false],
    ["platform_release >= '5'", true],
  ])
    it(`${marker || "(empty)"} → ${expected}`, () => assert.equal(markerApplies(marker), expected));

  it("treats unreadable markers as true", () => {
    for (const marker of ["python_version <", "((", "§", "a b c", "'a' in toString", "__proto__ == 'x'", "(".repeat(1e5)])
      assert.equal(markerApplies(marker), true);
  });
});

describe("markerCanApply — any Python and system", () => {
  it("only rules out extras nobody asked for", () => {
    assert.equal(markerCanApply("python_version < '3' and sys_platform == 'win32'"), true);
    assert.equal(markerCanApply("extra == 'test'"), false);
    assert.equal(markerCanApply("'Foo_Bar' == extra", new Set(["foo-bar"])), true);
    assert.equal(markerCanApply("python_version < '3' and extra == 'test'"), false);
  });
});
