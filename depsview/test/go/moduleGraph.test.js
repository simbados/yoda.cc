import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { linkGoModules } from "../../src/go/moduleGraph.js";
import { createPathFinder } from "../../src/util/dependencyPaths.js";

/**
 * Builds a listed module.
 * @param {string} name
 * @param {string} version
 * @param {boolean} [direct]
 * @returns {{ name: string, version: string, direct: boolean }}
 */
const mod = (name, version, direct = false) => ({ name, version, direct });

/**
 * Builds a go.mod requirement.
 * @param {string} name
 * @param {string} version
 * @param {boolean} [indirect]
 * @returns {{ name: string, version: string, indirect: boolean }}
 */
const needs = (name, version, indirect = false) => ({ name, version, indirect });

describe("linkGoModules", () => {
  it("follows what a module needs itself, not what it lists for others", () => {
    const { edges, direct } = linkGoModules(
      [mod("app", "v1.0.0", true), mod("lib", "v1.0.0"), mod("leaf", "v1.0.0")],
      new Map([
        ["app@v1.0.0", [needs("lib", "v1.0.0"), needs("leaf", "v1.0.0", true)]],
        ["lib@v1.0.0", [needs("leaf", "v1.0.0")]],
      ]),
    );
    assert.deepEqual([...direct], ["app@v1.0.0"]);
    assert.deepEqual([...edges.get("app@v1.0.0")], ["lib@v1.0.0"]);
    assert.deepEqual([...edges.get("lib@v1.0.0")], ["leaf@v1.0.0"]);
  });

  it("uses indirect entries for modules without any other path", () => {
    const graph = linkGoModules(
      [mod("app", "v1.0.0", true), mod("old", "v1.0.0")],
      new Map([["app@v1.0.0", [needs("old", "v1.0.0", true)]]]),
    );
    const found = createPathFinder(graph).find("old@v1.0.0");
    assert.deepEqual(found.pathFrom("app@v1.0.0"), ["app@v1.0.0", "old@v1.0.0"]);
  });

  it("links to the listed version, never to the module itself", () => {
    const { edges } = linkGoModules(
      [mod("a", "v1.0.0", true), mod("b", "v1.9.0"), mod("b", "v1.10.0")],
      new Map([
        ["a@v1.0.0", [needs("b", "v1.9.0")]],
        ["b@v1.9.0", [needs("a", "v0.1.0"), needs("unlisted", "v1.0.0")]],
        ["b@v1.10.0", [needs("b", "v1.2.0")]],
      ]),
    );
    assert.deepEqual([...edges.get("a@v1.0.0")], ["b@v1.9.0"]);
    assert.deepEqual([...edges.get("b@v1.9.0")], ["a@v1.0.0"]);
    assert.deepEqual([...edges.get("b@v1.10.0")], [], "a module is not linked to itself");
  });

  it("starts at modules nothing else needs when the direct ones are unknown", () => {
    const graph = linkGoModules(
      [mod("a", "v1.0.0", true), mod("b", "v1.0.0", true)],
      new Map([["a@v1.0.0", [needs("b", "v1.0.0")]]]),
      { knowsDirect: false },
    );
    assert.equal(graph.direct, null);
    const found = createPathFinder(graph).find("b@v1.0.0");
    assert.equal(found.kind, "top");
    assert.deepEqual(found.starts, ["a@v1.0.0"]);
  });

  it("keeps the real path below a module that is only listed as indirect", () => {
    const { edges } = linkGoModules(
      [mod("app", "v1.0.0", true), mod("u", "v1.0.0"), mod("t", "v1.0.0")],
      new Map([
        ["app@v1.0.0", [needs("t", "v1.0.0", true), needs("u", "v1.0.0", true)]],
        ["t@v1.0.0", [needs("u", "v1.0.0")]],
      ]),
    );
    assert.deepEqual([...edges.get("app@v1.0.0")], ["t@v1.0.0"]);
    assert.deepEqual([...edges.get("t@v1.0.0")], ["u@v1.0.0"]);
  });

  it("does not take a module that is listed as indirect for a direct one", () => {
    const graph = linkGoModules(
      [mod("a", "v1.0.0"), mod("b", "v1.0.0")],
      new Map([["a@v1.0.0", [needs("b", "v1.0.0", true)]]]),
      { knowsDirect: false },
    );
    assert.deepEqual(createPathFinder(graph).find("b@v1.0.0").starts, ["a@v1.0.0"]);
  });

  it("picks the version in use, else the lowest that satisfies the requirement", () => {
    const modules = ["v1.10.0", "v1.9.0", "v1.10.0-rc.1"].map((version) => mod("b", version));
    const link = (version, selected) =>
      linkGoModules(
        [mod("a", "v1.0.0", true), ...modules],
        new Map([
          ["a@v1.0.0", [needs("b", version)]],
          ["b@v1.9.0", null],
        ]),
        { selected },
      ).edges.get("a@v1.0.0");
    assert.deepEqual([...link("v1.9.0", new Map([["b", "v1.10.0"]]))], ["b@v1.10.0"]);
    assert.deepEqual([...link("v1.2.0")], ["b@v1.9.0"]);
    assert.deepEqual([...link("v1.9.5")], ["b@v1.10.0-rc.1"]);
    assert.deepEqual([...link("v2.0.0")], ["b@v1.10.0"]);
  });
});
