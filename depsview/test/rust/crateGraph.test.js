import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  compatibilityRange,
  createCrateRecord,
  findConflicts,
  sameRequirements,
  walkCrates,
} from "../../src/rust/crateGraph.js";

/**
 * Builds loaded crates from a short description.
 * @param {Record<string, Record<string, { features?: object, dependencies?: Array<object> }>>} registry
 * @returns {Map<string, object>}
 */
function load(registry) {
  return new Map(
    Object.entries(registry).map(([name, releases]) => [
      name,
      createCrateRecord(
        name,
        Object.entries(releases).map(([version, { features = {}, dependencies = [] }]) => ({
          version,
          features,
          dependencies,
        })),
      ),
    ]),
  );
}

/**
 * Builds a dependency as fetchCrateIndex returns it.
 * @param {string} name
 * @param {string} requirement
 * @returns {object}
 */
function need(name, requirement) {
  return {
    name,
    localName: name,
    requirement,
    kind: "normal",
    optional: false,
    features: [],
    defaultFeatures: true,
  };
}

/**
 * Walks a number of times, each walk using the requirements of the one before.
 * @param {Array<object>} roots
 * @param {Map<string, object>} crates
 * @param {number} [times]
 * @returns {ReturnType<typeof walkCrates>}
 */
function walkRepeatedly(roots, crates, times = 3) {
  let walk = walkCrates(roots, crates, new Map());
  for (let i = 1; i < times; i++) walk = walkCrates(roots, crates, walk.requirements);
  return walk;
}

describe("compatibilityRange", () => {
  it("follows Cargo's rules for 1.x, 0.x and 0.0.x", () => {
    assert.equal(compatibilityRange("1.4.2"), "1");
    assert.equal(compatibilityRange("0.3.9"), "0.3");
    assert.equal(compatibilityRange("0.0.5"), "0.0.5");
  });
});

describe("walkCrates", () => {
  it("names the crates it still needs", () => {
    const crates = load({ a: { "1.0.0": { dependencies: [need("b", "^1")] } } });
    const walk = walkCrates([{ name: "a" }, { name: "c" }], crates, new Map());
    assert.deepEqual([...walk.missingCrates.keys()].sort(), ["b", "c"]);
  });

  it("settles on one version that suits all compatible requirements", () => {
    const crates = load({ a: { "1.0.0": {}, "1.10.0": {}, "1.9.0": {} } });
    const roots = [
      { name: "a", versionSpec: "1" },
      { name: "a", versionSpec: "<=1.9" },
    ];
    assert.deepEqual([...walkRepeatedly(roots, crates).nodes.keys()], ["a@1.9.0"]);
  });

  it("steps back to a version that still has the requested feature", () => {
    const crates = load({ a: { "1.1.0": {}, "1.0.0": { features: { old: [] } } } });
    const roots = [{ name: "a", versionSpec: "1" }, { name: "a", features: ["old"] }];
    assert.deepEqual([...walkRepeatedly(roots, crates).nodes.keys()], ["a@1.0.0"]);
  });

  it("does not count an optional dependency as a feature once dep: names it", () => {
    const optional = { ...need("tls", "^1"), optional: true };
    const crates = load({
      a: {
        "1.1.0": { features: { secure: ["dep:tls"] }, dependencies: [optional] },
        "1.0.0": { dependencies: [optional] },
      },
      tls: { "1.0.0": {} },
    });
    const { nodes } = walkRepeatedly([{ name: "a", versionSpec: "1", features: ["tls"] }], crates);
    assert.deepEqual([...nodes.keys()], ["a@1.0.0", "tls@1.0.0"]);
  });

  it("does not switch on a feature named like a required dependency", () => {
    const crates = load({
      a: {
        "1.0.0": {
          features: { x: ["b/f"], b: ["dep:c"] },
          dependencies: [need("b", "^1"), { ...need("c", "^1"), optional: true }],
        },
      },
      b: { "1.0.0": { features: { f: [] } } },
      c: { "1.0.0": {} },
    });
    const { nodes } = walkRepeatedly([{ name: "a", features: ["x"] }], crates);
    assert.deepEqual([...nodes.keys()], ["a@1.0.0", "b@1.0.0"]);
  });

  it("keeps the newest version when none has the requested feature", () => {
    const crates = load({ a: { "1.1.0": {}, "1.0.0": {} } });
    const walk = walkRepeatedly([{ name: "a", features: ["none"] }], crates);
    assert.deepEqual([...walk.nodes.keys()], ["a@1.1.0"]);
    assert.deepEqual([...walk.nodes.get("a@1.1.0").unknownFeatures], ["none"]);
  });

  it("does not change what it is given", () => {
    const crates = load({ a: { "1.0.0": {} } });
    const roots = Object.freeze([Object.freeze({ name: "a", versionSpec: "1" })]);
    const previous = new Map();
    walkCrates(roots, crates, previous);
    assert.equal(previous.size, 0);
  });

  it("stays fast with many contradicting requirements on one crate", () => {
    const versions = Array.from({ length: 300 }, (_, i) => [`1.0.${i}`, {}]);
    const crates = load({ a: Object.fromEntries(versions) });
    const roots = ["=1.0.0", "=1.0.1", ...versions.map(([v]) => `>=${v}`)].map((versionSpec) => ({
      name: "a",
      versionSpec,
    }));
    const startedAt = performance.now();
    walkRepeatedly(roots, crates);
    assert.ok(performance.now() - startedAt < 2000);
  });
});

describe("findConflicts", () => {
  it("reports two versions of one compatible range, but not of different ones", () => {
    const nodes = new Map(
      ["1.5.0", "1.4.0", "2.0.0"].map((version) => [`a@${version}`, { key: "a", version }]),
    );
    assert.deepEqual(findConflicts(nodes), [{ key: "a", versions: ["1.5.0", "1.4.0"] }]);
  });
});

describe("sameRequirements", () => {
  it("compares the collected requirements", () => {
    const of = (...values) => new Map([["a@1", new Set(values)]]);
    assert.equal(sameRequirements(of("^1"), of("^1")), true);
    assert.equal(sameRequirements(of("^1"), of("^1", "=1.2")), false);
    assert.equal(sameRequirements(of("^1"), of("^2")), false);
    assert.equal(sameRequirements(of("^1"), new Map()), false);
  });
});
