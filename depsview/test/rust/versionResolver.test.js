import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  matchVersions,
} from "../../src/rust/versionResolver.js";

/**
 * Tells whether one version meets a requirement.
 * @param {string} version
 * @param {string} requirement
 * @returns {boolean}
 */
const satisfies = (version, requirement) => matchVersions(requirement, [version]).length === 1;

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
