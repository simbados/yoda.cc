import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareSemver, isPreRelease, parseSemver } from "../../src/util/semver.js";

describe("parseSemver", () => {
  it("parses simple release", () => {
    const v = parseSemver("1.2.3");
    assert.deepEqual([v.major, v.minor, v.patch], [1, 2, 3]);
    assert.equal(v.pre, null);
  });

  it("strips leading v prefix", () => {
    const v = parseSemver("v2.0.0");
    assert.equal(v.major, 2);
  });

  it("strips build metadata", () => {
    const v = parseSemver("1.0.0+build.1");
    assert.equal(v.patch, 0);
    assert.equal(v.pre, null);
  });

  it("parses pre-release alpha", () => {
    const v = parseSemver("1.0.0-alpha.1");
    assert.deepEqual(v.pre, ["alpha", 1]);
  });

  it("parses numeric pre-release identifier", () => {
    const v = parseSemver("1.0.0-0.3.7");
    assert.deepEqual(v.pre, [0, 3, 7]);
  });

  it("defaults missing components to zero", () => {
    assert.deepEqual(parseSemver("1"), { major: 1, minor: 0, patch: 0, pre: null });
  });
});

describe("compareSemver", () => {
  it("1.0.0 < 2.0.0", () =>
    assert.ok(compareSemver(parseSemver("1.0.0"), parseSemver("2.0.0")) < 0));
  it("2.0.0 > 1.0.0", () =>
    assert.ok(compareSemver(parseSemver("2.0.0"), parseSemver("1.0.0")) > 0));
  it("1.0.0 == 1.0.0", () =>
    assert.equal(compareSemver(parseSemver("1.0.0"), parseSemver("1.0.0")), 0));
  it("1.0.0-alpha < 1.0.0", () =>
    assert.ok(compareSemver(parseSemver("1.0.0-alpha"), parseSemver("1.0.0")) < 0));
  it("1.0.0 > 1.0.0-alpha", () =>
    assert.ok(compareSemver(parseSemver("1.0.0"), parseSemver("1.0.0-alpha")) > 0));
  it("1.0.0-alpha < 1.0.0-beta", () =>
    assert.ok(compareSemver(parseSemver("1.0.0-alpha"), parseSemver("1.0.0-beta")) < 0));
  it("1.0.0-alpha < 1.0.0-alpha.1 (shorter first)", () =>
    assert.ok(compareSemver(parseSemver("1.0.0-alpha"), parseSemver("1.0.0-alpha.1")) < 0));
  it("1.0.0-alpha.2 < 1.0.0-alpha.10 (as numbers)", () =>
    assert.ok(compareSemver(parseSemver("1.0.0-alpha.2"), parseSemver("1.0.0-alpha.10")) < 0));
  it("1.0.0-1 < 1.0.0-alpha (numeric < string)", () =>
    assert.ok(compareSemver(parseSemver("1.0.0-1"), parseSemver("1.0.0-alpha")) < 0));
});

describe("isPreRelease", () => {
  it("stable version is not pre-release", () => assert.ok(!isPreRelease("1.2.3")));
  it("alpha is pre-release", () => assert.ok(isPreRelease("1.0.0-alpha")));
  it("rc is pre-release", () => assert.ok(isPreRelease("2.0.0-rc.1")));
  it("beta is pre-release", () => assert.ok(isPreRelease("1.0.0-beta.1")));
});
