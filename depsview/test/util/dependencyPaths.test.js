import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createPathFinder,
  graphFromResults,
  packageId,
} from "../../src/util/dependencyPaths.js";

/** Builds a graph from { "a": ["b"] } style links. */
function graph(links, direct, devDirect = []) {
  return {
    edges: new Map(Object.entries(links).map(([id, needs]) => [id, new Set(needs)])),
    direct: direct && new Set(direct),
    devDirect: new Set(devDirect),
  };
}

/** Lists all paths to a package. */
function paths(finder, id) {
  const found = finder.find(id);
  return found.starts.map((start) => found.pathFrom(start).join(" > "));
}

describe("createPathFinder", () => {
  it("gives the shortest path per direct dependency, shortest first", () => {
    const finder = createPathFinder(
      graph({ a: ["b", "c"], b: ["d"], c: ["x"], d: ["x"], z: ["d"], x: [] }, ["a", "z"]),
    );
    assert.deepEqual(paths(finder, "x"), ["a > c > x", "z > d > x"]);
    assert.deepEqual(finder.find("x").dependents, ["c", "d"]);
    assert.equal(finder.find("x").kind, "direct");
  });

  it("lists a direct dependency itself before the paths through others", () => {
    const finder = createPathFinder(graph({ a: ["b"], b: [] }, ["a", "b"]));
    assert.deepEqual(paths(finder, "b"), ["b", "a > b"]);
  });

  it("copes with cycles and self references", () => {
    const finder = createPathFinder(graph({ a: ["b"], b: ["c", "b"], c: ["b"] }, ["a"]));
    assert.deepEqual(paths(finder, "c"), ["a > b > c"]);
    assert.deepEqual(finder.find("b").dependents, ["a", "c"]);
  });

  it("uses development dependencies only when nothing else leads to a package", () => {
    const finder = createPathFinder(
      graph({ a: ["s"], dev: ["s", "t"], s: [], t: [] }, ["a"], ["dev"]),
    );
    assert.deepEqual(paths(finder, "s"), ["a > s"]);
    assert.deepEqual(finder.find("s").dependents, ["a"]);
    assert.equal(finder.find("t").kind, "dev");
    assert.deepEqual(paths(finder, "t"), ["dev > t"]);
  });

  it("starts at packages nothing needs when direct dependencies are unknown", () => {
    const finder = createPathFinder(graph({ a: ["b"], b: [] }, null));
    assert.equal(finder.find("b").kind, "top");
    assert.deepEqual(paths(finder, "b"), ["a > b"]);
  });

  it("still names who needs a package when there is no starting point", () => {
    const found = createPathFinder(graph({ a: ["b"], b: ["a"] }, null)).find("a");
    assert.deepEqual([found.starts, found.dependents], [[], ["b"]]);
  });

  it("returns null for packages it knows nothing about", () => {
    assert.equal(createPathFinder(graph({ a: [] }, ["a"])).find("nope"), null);
  });

  it("stays fast on a long chain and a heavily used package", () => {
    const links = { hub: [] };
    for (let i = 0; i < 10_000; i++) links[`p${i}`] = [`p${i + 1}`, "hub"];
    links.p10000 = [];
    const start = performance.now();
    const finder = createPathFinder(graph(links, ["p0"]));
    assert.equal(finder.find("p10000").pathFrom("p0").length, 10_001);
    assert.equal(finder.find("hub").dependents.length, 10_000);
    assert.ok(performance.now() - start < 1000);
  });
});

describe("graphFromResults", () => {
  it("uses the direct and dependencies fields of resolver results", () => {
    const results = new Map([
      ["a", { name: "a", version: "1.0.0", direct: true, dependencies: ["b@2.0.0"] }],
      ["b", { name: "b", version: "2.0.0", direct: false }],
    ]);
    const finder = createPathFinder(graphFromResults(results));
    assert.deepEqual(paths(finder, packageId("b", "2.0.0")), ["a@1.0.0 > b@2.0.0"]);
  });
});
