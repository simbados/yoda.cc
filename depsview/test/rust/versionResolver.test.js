import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  parseSemver,
  compareSemver,
  isPreRelease,
  matchVersions,
} from "../../src/rust/versionResolver.js";

/**
 * Tells whether one version meets a requirement.
 * @param {string} version
 * @param {string} requirement
 * @returns {boolean}
 */
const satisfies = (version, requirement) => matchVersions(requirement, [version]).length === 1;

// ── parseSemver ───────────────────────────────────────────────────────────────

describe("parseSemver", () => {
  it("parses a plain three-component version", () => {
    assert.deepEqual(parseSemver("1.2.3"), { major: 1, minor: 2, patch: 3, pre: null });
  });

  it("defaults missing components to zero", () => {
    assert.deepEqual(parseSemver("1"), { major: 1, minor: 0, patch: 0, pre: null });
  });

  it("strips build metadata", () => {
    assert.deepEqual(parseSemver("1.2.3+build.5"), { major: 1, minor: 2, patch: 3, pre: null });
  });

  it("splits pre-release identifiers into numbers and strings", () => {
    assert.deepEqual(parseSemver("1.0.0-alpha.1"), {
      major: 1,
      minor: 0,
      patch: 0,
      pre: ["alpha", 1],
    });
  });
});

// ── compareSemver ─────────────────────────────────────────────────────────────

describe("compareSemver", () => {
  it("orders by major then minor then patch", () => {
    assert.ok(compareSemver(parseSemver("2.0.0"), parseSemver("1.9.9")) > 0);
    assert.ok(compareSemver(parseSemver("1.2.0"), parseSemver("1.1.9")) > 0);
    assert.ok(compareSemver(parseSemver("1.1.1"), parseSemver("1.1.2")) < 0);
  });

  it("returns 0 for equal versions", () => {
    assert.equal(compareSemver(parseSemver("1.2.3"), parseSemver("1.2.3")), 0);
  });

  it("ranks a pre-release below the corresponding release", () => {
    assert.ok(compareSemver(parseSemver("1.0.0-alpha"), parseSemver("1.0.0")) < 0);
    assert.ok(compareSemver(parseSemver("1.0.0"), parseSemver("1.0.0-alpha")) > 0);
  });

  it("compares numeric pre-release identifiers numerically", () => {
    assert.ok(compareSemver(parseSemver("1.0.0-alpha.2"), parseSemver("1.0.0-alpha.10")) < 0);
  });

  it("ranks numeric pre-release identifiers below string ones", () => {
    assert.ok(compareSemver(parseSemver("1.0.0-1"), parseSemver("1.0.0-alpha")) < 0);
  });

  it("ranks a shorter pre-release set below a longer one with the same prefix", () => {
    assert.ok(compareSemver(parseSemver("1.0.0-alpha"), parseSemver("1.0.0-alpha.1")) < 0);
  });
});

// ── isPreRelease ──────────────────────────────────────────────────────────────

describe("isPreRelease", () => {
  it("returns true for a pre-release version", () => {
    assert.equal(isPreRelease("1.0.0-beta.1"), true);
  });

  it("returns false for a stable version", () => {
    assert.equal(isPreRelease("1.0.0"), false);
  });
});

// ── matchVersions ──────────────────────────────────────────────────────

describe("matchVersions", () => {
  describe("caret default for bare versions", () => {
    it("treats a bare version as a caret requirement", () => {
      assert.equal(satisfies("1.5.0", "1.2.3"), true);
      assert.equal(satisfies("2.0.0", "1.2.3"), false);
      assert.equal(satisfies("1.2.2", "1.2.3"), false);
    });

    it("applies caret 0.x rules where minor is the breaking component", () => {
      assert.equal(satisfies("0.2.9", "0.2.3"), true);
      assert.equal(satisfies("0.3.0", "0.2.3"), false);
    });
  });

  describe("explicit caret", () => {
    it("honours a leading ^", () => {
      assert.equal(satisfies("1.9.0", "^1.2"), true);
      assert.equal(satisfies("2.0.0", "^1.2"), false);
    });
  });

  describe("tilde", () => {
    it("restricts to the patch range for ~1.2.3", () => {
      assert.equal(satisfies("1.2.9", "~1.2.3"), true);
      assert.equal(satisfies("1.3.0", "~1.2.3"), false);
    });

    it("restricts to the minor range for ~1", () => {
      assert.equal(satisfies("1.9.0", "~1"), true);
      assert.equal(satisfies("2.0.0", "~1"), false);
    });
  });

  describe("wildcards", () => {
    it("bare * matches any version", () => {
      assert.equal(satisfies("9.9.9", "*"), true);
    });

    it("1.* matches within the major range", () => {
      assert.equal(satisfies("1.9.0", "1.*"), true);
      assert.equal(satisfies("2.0.0", "1.*"), false);
    });

    it("1.2.* matches within the minor range", () => {
      assert.equal(satisfies("1.2.9", "1.2.*"), true);
      assert.equal(satisfies("1.3.0", "1.2.*"), false);
    });
  });

  describe("comma-separated AND", () => {
    it("requires every comparator to match", () => {
      assert.equal(satisfies("1.5.0", ">=1.0.0, <2.0.0"), true);
      assert.equal(satisfies("2.0.0", ">=1.0.0, <2.0.0"), false);
      assert.equal(satisfies("0.9.0", ">=1.0.0, <2.0.0"), false);
    });
  });

  describe("empty specs", () => {
    it("matches any version for an empty or star spec", () => {
      assert.equal(satisfies("1.0.0", ""), true);
      assert.equal(satisfies("1.0.0", "*"), true);
    });
  });
});

describe("matchVersions with pre-releases", () => {
  it("accepts a pre-release only when the requirement names one of the same x.y.z", () => {
    assert.deepEqual(matchVersions(">=1.0.0-alpha, <1.0.0", ["1.0.0-alpha", "1.0.0"]), [
      "1.0.0-alpha",
    ]);
    assert.deepEqual(matchVersions("1", ["0.9.0", "2.0.0-alpha.1", "1.1.0-rc.1"]), []);
  });
});

describe("requirements that leave out numbers or name a pre-release", () => {
  const versions = ["0.60.2", "0.61.0", "0.61.2", "0.62.0"];

  it("treats a missing number in =, <= and > as the whole range", () => {
    assert.equal(matchVersions("=0.61", versions).at(-1), "0.61.2");
    assert.equal(matchVersions(">=0.59, <=0.61", versions).at(-1), "0.61.2");
    assert.equal(satisfies("0.61.2", ">0.61"), false);
    assert.equal(satisfies("0.62.0", ">0.61"), true);
    assert.equal(satisfies("1.9.0", "=1"), true);
    assert.equal(satisfies("2.0.0", "<=1"), false);
  });

  it("does not mistake an x in a pre-release for a wildcard", () => {
    const published = ["1.0.0-next.1", "1.0.0-next.5"];
    assert.deepEqual(matchVersions("1.0.0-next.1", published), published);
  });

  it("keeps the pre-release part of a requirement", () => {
    assert.equal(satisfies("1.0.0-rc.1", "^1.0.0-rc.2"), false);
    const published = ["1.0.0-rc.1", "1.0.0-rc.3", "1.1.0-alpha.1"];
    assert.deepEqual(matchVersions("1.0.0-rc.2", [...published, "1.0.4"]), ["1.0.0-rc.3", "1.0.4"]);
  });
});
