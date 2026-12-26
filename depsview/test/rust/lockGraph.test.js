import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { cargoLockGraph } from "../../src/rust/lockGraph.js";
import { parseCargoLock } from "../../src/rust/parserCore.js";
import { createPathFinder } from "../../src/util/dependencyPaths.js";

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index";

/**
 * Builds one [[package]] block.
 * @param {string} name
 * @param {string} version
 * @param {string|null} source
 * @param {string[]} [dependencies]
 * @returns {string}
 */
function block(name, version, source, dependencies = []) {
  return [
    "[[package]]",
    `name = "${name}"`,
    `version = "${version}"`,
    ...(source ? [`source = "${source}"`] : []),
    ...(dependencies.length
      ? ["dependencies = [", ...dependencies.map((d) => ` "${d}",`), "]"]
      : []),
    "",
  ].join("\n");
}

/**
 * Reads the graph of a lock file made of the given blocks.
 * @param {...string} blocks
 * @returns {object}
 */
const graphOf = (...blocks) => cargoLockGraph(parseCargoLock(blocks.join("\n")));

describe("cargoLockGraph", () => {
  it("links crates and treats what the project needs as direct", () => {
    const graph = graphOf(
      block("app", "0.1.0", null, ["serde"]),
      block("serde", "1.0.0", REGISTRY, ["serde_core"]),
      block("serde_core", "1.0.0", REGISTRY),
    );
    assert.deepEqual([...graph.direct], ["serde@1.0.0"]);
    assert.deepEqual([...graph.edges.keys()], ["serde@1.0.0", "serde_core@1.0.0"]);
    const found = createPathFinder(graph).find("serde_core@1.0.0");
    assert.deepEqual(found.pathFrom("serde@1.0.0"), ["serde@1.0.0", "serde_core@1.0.0"]);
  });

  it("tells several versions of a crate apart", () => {
    const { edges, direct } = graphOf(
      block("app", "0.1.0", null, ["old", "rand 0.9.0"]),
      block("old", "1.0.0", REGISTRY, ["rand 0.7.3"]),
      block("rand", "0.7.3", REGISTRY),
      block("rand", "0.9.0", REGISTRY),
    );
    assert.deepEqual([...direct], ["old@1.0.0", "rand@0.9.0"]);
    assert.deepEqual([...edges.get("old@1.0.0")], ["rand@0.7.3"]);
  });

  it("reads references with a source, as older Cargo versions wrote them", () => {
    const { edges } = graphOf(
      block("a", "1.0.0", REGISTRY, [`b 2.0.0 (${REGISTRY})`]),
      block("b", "2.0.0", REGISTRY),
    );
    assert.deepEqual([...edges.get("a@1.0.0")], ["b@2.0.0"]);
  });

  it("counts dependencies of every workspace member as direct, but not the members", () => {
    const { edges, direct } = graphOf(
      block("app", "0.1.0", null, ["helper", "serde"]),
      block("helper", "0.1.0", null, ["itoa"]),
      block("itoa", "1.0.0", REGISTRY),
      block("serde", "1.0.0", REGISTRY),
    );
    assert.deepEqual([...direct].sort(), ["itoa@1.0.0", "serde@1.0.0"]);
    assert.ok(!edges.has("helper@0.1.0"));
  });

  it("does not claim to know the direct crates when the project is not in the file", () => {
    const graph = graphOf(
      block("a", "1.0.0", REGISTRY, ["b"]),
      block("b", "1.0.0", REGISTRY, ["gone"]),
    );
    assert.equal(graph.direct, null);
    assert.equal(createPathFinder(graph).find("b@1.0.0").kind, "top");
    assert.deepEqual([...graph.edges.get("b@1.0.0")], [], "unknown references are ignored");
  });

  it("reads the [root] table of old files", () => {
    const content = [
      block("app", "0.1.0", null, [`log 0.3.8 (${REGISTRY})`, "helper 0.1.0"]),
      block("helper", "0.1.0", null, [`libc 0.2.0 (${REGISTRY})`]),
      block("libc", "0.2.0", REGISTRY),
      block("log", "0.3.8", REGISTRY, [`libc 0.2.0 (${REGISTRY})`]),
    ].join("\r\n");
    const graph = cargoLockGraph(parseCargoLock(content.replace("[[package]]", "[root]")));
    assert.deepEqual([...graph.direct], ["log@0.3.8", "libc@0.2.0"]);
  });

  it("tells a local crate apart from a published one of the same version", () => {
    const { edges, direct } = graphOf(
      block("app", "0.1.0", null, ["bar", "foo 1.0.0"]),
      block("bar", "1.0.0", REGISTRY, [`foo 1.0.0 (${REGISTRY})`]),
      block("foo", "1.0.0", null),
      block("foo", "1.0.0", REGISTRY),
    );
    assert.deepEqual([...direct], ["bar@1.0.0"]);
    assert.deepEqual([...edges.get("bar@1.0.0")], ["foo@1.0.0"]);
  });

  it("finds a git crate, whose references leave out the commit", () => {
    const git = "git+https://example.invalid/foo?branch=main";
    const { edges } = graphOf(
      block("app", "0.1.0", null, ["bar", "foo 1.0.0"]),
      block("bar", "1.0.0", REGISTRY, [`foo 1.0.0 (${git})`]),
      block("baz", "1.0.0", REGISTRY),
      block("foo", "1.0.0", null),
      block("foo", "1.0.0", `${git}#abc123`, ["baz"]),
    );
    assert.deepEqual([...edges.get("bar@1.0.0")], ["foo@1.0.0"]);
    assert.deepEqual([...edges.get("foo@1.0.0")], ["baz@1.0.0"]);
  });

  it("stays fast on a crafted reference", () => {
    const content = `[[package]]\nname = "a"\nversion = "1"\ndependencies = ["${" (".repeat(100000)}\nx"]\n`;
    const start = performance.now();
    cargoLockGraph(parseCargoLock(content));
    assert.ok(performance.now() - start < 1000);
  });
});
