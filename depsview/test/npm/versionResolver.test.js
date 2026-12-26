import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  satisfiesRange,
  resolveVersion,
} from "../../src/npm/versionResolver.js";

describe("satisfiesRange — exact", () => {
  it("1.2.3 satisfies 1.2.3", () => assert.ok(satisfiesRange("1.2.3", "1.2.3")));
  it("1.2.4 does not satisfy 1.2.3", () => assert.ok(!satisfiesRange("1.2.4", "1.2.3")));
});

describe("satisfiesRange — caret ^", () => {
  it("1.2.3 satisfies ^1.0.0", () => assert.ok(satisfiesRange("1.2.3", "^1.0.0")));
  it("2.0.0 does not satisfy ^1.0.0", () => assert.ok(!satisfiesRange("2.0.0", "^1.0.0")));
  it("0.2.3 satisfies ^0.2.0", () => assert.ok(satisfiesRange("0.2.3", "^0.2.0")));
  it("0.3.0 does not satisfy ^0.2.0", () => assert.ok(!satisfiesRange("0.3.0", "^0.2.0")));
  it("0.0.4 satisfies ^0.0.3", () => assert.ok(!satisfiesRange("0.0.4", "^0.0.3")));
});

describe("satisfiesRange — tilde ~", () => {
  it("1.2.4 satisfies ~1.2.3", () => assert.ok(satisfiesRange("1.2.4", "~1.2.3")));
  it("1.3.0 does not satisfy ~1.2.3", () => assert.ok(!satisfiesRange("1.3.0", "~1.2.3")));
  it("1.2.0 satisfies ~1.2", () => assert.ok(satisfiesRange("1.2.0", "~1.2")));
  it("1.3.0 does not satisfy ~1.2", () => assert.ok(!satisfiesRange("1.3.0", "~1.2")));
});

describe("satisfiesRange — comparators", () => {
  it("2.0.0 satisfies >=2.0.0", () => assert.ok(satisfiesRange("2.0.0", ">=2.0.0")));
  it("1.9.9 does not satisfy >=2.0.0", () => assert.ok(!satisfiesRange("1.9.9", ">=2.0.0")));
  it("1.5.0 satisfies >=1.0.0 <2.0.0", () => assert.ok(satisfiesRange("1.5.0", ">=1.0.0 <2.0.0")));
  it("2.0.0 does not satisfy >=1.0.0 <2.0.0", () =>
    assert.ok(!satisfiesRange("2.0.0", ">=1.0.0 <2.0.0")));
});

describe("satisfiesRange — x-range", () => {
  it("1.5.0 satisfies 1.x", () => assert.ok(satisfiesRange("1.5.0", "1.x")));
  it("2.0.0 does not satisfy 1.x", () => assert.ok(!satisfiesRange("2.0.0", "1.x")));
  it("1.2.9 satisfies 1.2.x", () => assert.ok(satisfiesRange("1.2.9", "1.2.x")));
  it("1.3.0 does not satisfy 1.2.x", () => assert.ok(!satisfiesRange("1.3.0", "1.2.x")));
});

describe("satisfiesRange — OR operator ||", () => {
  it("1.0.0 satisfies 1.x || 3.x", () => assert.ok(satisfiesRange("1.0.0", "1.x || 3.x")));
  it("3.0.0 satisfies 1.x || 3.x", () => assert.ok(satisfiesRange("3.0.0", "1.x || 3.x")));
  it("2.0.0 does not satisfy 1.x || 3.x", () => assert.ok(!satisfiesRange("2.0.0", "1.x || 3.x")));
});

describe("satisfiesRange — wildcard / empty", () => {
  it("any version satisfies *", () => assert.ok(satisfiesRange("9.9.9", "*")));
  it("any version satisfies empty string", () => assert.ok(satisfiesRange("1.0.0", "")));
});

describe("resolveVersion — no constraint", () => {
  it("returns latest stable version for null spec", () => {
    const { version } = resolveVersion(null, ["1.0.0", "2.0.0", "2.1.0"]);
    assert.equal(version, "2.1.0");
  });

  it("filters pre-releases when stable versions exist", () => {
    const { version } = resolveVersion(null, ["1.0.0", "2.0.0-alpha.1"]);
    assert.equal(version, "1.0.0");
  });

  it("returns unknown for empty version list", () => {
    assert.equal(resolveVersion("^1.0.0", []).version, "unknown");
  });
});

describe("resolveVersion — caret", () => {
  it("returns highest ^1 match", () => {
    const { version } = resolveVersion("^1.0.0", ["0.9.0", "1.0.0", "1.5.3", "2.0.0"]);
    assert.equal(version, "1.5.3");
  });
});

describe("resolveVersion — tilde", () => {
  it("returns highest ~1.2 match", () => {
    const { version } = resolveVersion("~1.2.0", ["1.1.9", "1.2.0", "1.2.8", "1.3.0"]);
    assert.equal(version, "1.2.8");
  });
});

describe("resolveVersion — no match", () => {
  it("returns null when nothing satisfies the range", () => {
    const { version } = resolveVersion("^5.0.0", ["1.0.0", "2.0.0"]);
    assert.equal(version, null);
  });

  it("returns null for an exact pin that does not exist", () => {
    const { version } = resolveVersion("9.9.9", ["1.0.0", "2.0.0"]);
    assert.equal(version, null);
  });
});

describe("satisfiesRange — spaced comparators", () => {
  it("3.3.1 satisfies >= 3.1.0 < 4", () => assert.ok(satisfiesRange("3.3.1", ">= 3.1.0 < 4")));
  it("3.1.0 satisfies >= 3.1.0 < 4", () => assert.ok(satisfiesRange("3.1.0", ">= 3.1.0 < 4")));
  it("3.0.0 does not satisfy >= 3.1.0 < 4", () =>
    assert.ok(!satisfiesRange("3.0.0", ">= 3.1.0 < 4")));
  it("4.0.0 does not satisfy >= 3.1.0 < 4", () =>
    assert.ok(!satisfiesRange("4.0.0", ">= 3.1.0 < 4")));

  it("1.0.1 satisfies > 1.0.0", () => assert.ok(satisfiesRange("1.0.1", "> 1.0.0")));
  it("1.0.0 does not satisfy > 1.0.0", () => assert.ok(!satisfiesRange("1.0.0", "> 1.0.0")));

  it("2.0.0 satisfies <= 2.0.0", () => assert.ok(satisfiesRange("2.0.0", "<= 2.0.0")));
  it("2.0.1 does not satisfy <= 2.0.0", () => assert.ok(!satisfiesRange("2.0.1", "<= 2.0.0")));

  it("1.0.0 satisfies >= 1.0.0", () => assert.ok(satisfiesRange("1.0.0", ">= 1.0.0")));
  it("0.9.9 does not satisfy >= 1.0.0", () => assert.ok(!satisfiesRange("0.9.9", ">= 1.0.0")));

  it("1.5.0 satisfies < 2.0.0", () => assert.ok(satisfiesRange("1.5.0", "< 2.0.0")));
  it("2.0.0 does not satisfy < 2.0.0", () => assert.ok(!satisfiesRange("2.0.0", "< 2.0.0")));
});

describe("satisfiesRange — multiple spaces between operator and version", () => {
  it("3.1.0 satisfies >=  3.1.0", () => assert.ok(satisfiesRange("3.1.0", ">=  3.1.0")));
  it("3.0.0 does not satisfy >=  3.1.0", () => assert.ok(!satisfiesRange("3.0.0", ">=  3.1.0")));
  it("3.3.1 satisfies >=   3.1.0    <   4", () =>
    assert.ok(satisfiesRange("3.3.1", ">=   3.1.0    <   4")));
  it("4.0.0 does not satisfy >=   3.1.0    <   4", () =>
    assert.ok(!satisfiesRange("4.0.0", ">=   3.1.0    <   4")));
});

describe("satisfiesRange — spaced equals unspaced", () => {
  const cases = ["3.0.0", "3.1.0", "3.3.1", "4.0.0"];
  it(">= 3.1.0 < 4 matches identically to >=3.1.0 <4", () => {
    for (const v of cases) {
      assert.equal(satisfiesRange(v, ">= 3.1.0 < 4"), satisfiesRange(v, ">=3.1.0 <4"));
    }
  });

  it("unspaced >=1.0.0 <2.0.0 still behaves as before", () => {
    assert.ok(satisfiesRange("1.5.0", ">=1.0.0 <2.0.0"));
    assert.ok(!satisfiesRange("2.0.0", ">=1.0.0 <2.0.0"));
    assert.ok(!satisfiesRange("0.9.9", ">=1.0.0 <2.0.0"));
  });

  it("spaced comparators inside an OR range still resolve per branch", () => {
    assert.ok(satisfiesRange("1.0.0", "< 1.5.0 || >= 3.0.0"));
    assert.ok(satisfiesRange("3.1.0", "< 1.5.0 || >= 3.0.0"));
    assert.ok(!satisfiesRange("2.0.0", "< 1.5.0 || >= 3.0.0"));
  });
});

describe("resolveVersion — spaced comparators (thenify regression)", () => {
  const thenifyVersions = [
    "1.0.0",
    "2.0.0",
    "3.0.0",
    "3.1.0",
    "3.1.1",
    "3.2.0",
    "3.2.1",
    "3.3.0",
    "3.3.1",
  ];

  it("does not return null for >= 3.1.0 < 4 (original bug returned null)", () => {
    const { version } = resolveVersion(">= 3.1.0 < 4", thenifyVersions);
    assert.notEqual(version, null);
  });

  it("picks the highest in-range version 3.3.1 for >= 3.1.0 < 4", () => {
    const { version } = resolveVersion(">= 3.1.0 < 4", thenifyVersions);
    assert.equal(version, "3.3.1");
  });

  it("resolves the spaced range identically to its unspaced form", () => {
    const spaced = resolveVersion(">= 3.1.0 < 4", thenifyVersions);
    const unspaced = resolveVersion(">=3.1.0 <4", thenifyVersions);
    assert.equal(spaced.version, unspaced.version);
    assert.equal(spaced.version, "3.3.1");
  });

  it("handles multiple spaces between operator and version", () => {
    const { version } = resolveVersion(">=   3.1.0   <   4", thenifyVersions);
    assert.equal(version, "3.3.1");
  });
});

describe("resolveVersion — npm's version choice", () => {
  const versions = ["1.2.5", "1.3.0", "1.3.1", "2.0.0-rc.1"];
  const distTags = { latest: "1.3.0", next: "2.0.0-rc.1" };
  const pick = (spec, opts = { distTags }) => resolveVersion(spec, versions, opts).version;

  it("prefers the version tagged latest over a higher one", () => {
    assert.equal(pick("^1.2.5"), "1.3.0");
    assert.equal(pick("*"), "1.3.0");
    assert.equal(pick("latest"), "1.3.0");
    assert.equal(pick(null), "1.3.0");
  });
  it("takes the highest version when latest does not fit", () => {
    assert.equal(pick(">1.3.0"), "1.3.1");
  });
  it("resolves other dist-tags and rejects unknown ones", () => {
    assert.equal(pick("next"), "2.0.0-rc.1");
    assert.equal(pick("nope"), null);
  });
  it("ignores a latest tag whose version is not published", () => {
    assert.equal(pick("^1.2.5", { distTags: { latest: "1.9.9" } }), "1.3.1");
  });
  it("avoids deprecated versions unless nothing else fits", () => {
    const opts = { distTags, isDeprecated: (v) => v !== "1.2.5" };
    assert.equal(pick("^1.2.5", opts), "1.2.5");
    assert.equal(pick("^1.3.0", opts), "1.3.1");
  });
  it("avoids a deprecated latest when no range is given", () => {
    const opts = { distTags, isDeprecated: (v) => v === "1.3.0" };
    assert.equal(pick("", opts), "1.3.1");
    assert.equal(pick("latest", opts), "1.3.0");
  });
  it("reports whether the chosen version is the latest one", () => {
    assert.equal(resolveVersion("^1.2.5", versions, { distTags }).isLatest, true);
    assert.equal(resolveVersion("1.3.1", versions, { distTags }).isLatest, false);
  });
});

describe("satisfiesRange — pre-releases and hyphen ranges", () => {
  it("keeps the pre-release part of a caret or tilde range", () => {
    assert.ok(satisfiesRange("1.0.0-beta.3", "^1.0.0-beta.2"));
    assert.ok(!satisfiesRange("1.0.0-beta.1", "^1.0.0-beta.2"));
    assert.ok(!satisfiesRange("1.0.0-beta.1", "~1.0.0-beta.2"));
  });
  it("does not let a caret range reach the next major's pre-releases", () => {
    assert.ok(!satisfiesRange("2.0.0-rc.1", "^1.0.0"));
  });
  it("supports hyphen ranges, including partial upper bounds", () => {
    assert.ok(satisfiesRange("2.3.4", "1.2.3 - 2.3.4"));
    assert.ok(!satisfiesRange("2.3.5", "1.2.3 - 2.3.4"));
    assert.ok(satisfiesRange("2.9.0", "1.2.3 - 2"));
    assert.ok(!satisfiesRange("3.0.0", "1.2.3 - 2"));
  });
});
