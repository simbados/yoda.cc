import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createBatchLoader } from "../../src/util/batchLoader.js";

/** Creates a loader that records its batches and answers each name with its length. */
function createRecorder(opts) {
  const batches = [];
  const loader = createBatchLoader(async (names) => {
    batches.push(names);
    return new Map(names.filter((n) => n !== "gone").map((n) => [n, n.length]));
  }, opts);
  return { batches, ...loader };
}

describe("createBatchLoader", () => {
  it("sends full batches at once and the rest when told so, each name once", async () => {
    const { batches, load, flush } = createRecorder({ batchSize: 2 });
    const answers = ["a", "bb", "a", "gone"].map(load);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(batches, [["a", "bb"]]);
    flush();
    assert.deepEqual(await Promise.all(answers), [1, 2, 1, null]);
    assert.deepEqual(batches, [["a", "bb"], ["gone"]]);
  });

  it("sends small batches by itself when it has a collection time", async () => {
    const { batches, load } = createRecorder({ batchSize: 10, collectMs: 1 });
    assert.deepEqual(await Promise.all([load("a"), load("bb")]), [1, 2]);
    assert.equal(await load("ccc"), 3);
    assert.deepEqual(batches, [["a", "bb"], ["ccc"]]);
  });

  it("flushes more than one batch", async () => {
    const { batches, load, flush } = createRecorder({ batchSize: 2, collectMs: 1000 });
    const answers = ["a", "b", "c", "d", "e"].map(load);
    flush();
    await Promise.all(answers);
    assert.deepEqual(batches.map((b) => b.length), [2, 2, 1]);
  });

  it("rejects only the names of a failed batch", async () => {
    const { load, flush } = createBatchLoader(
      async ([name]) => {
        if (name === "bad") throw new Error("down");
        return new Map([[name, 1]]);
      },
      { batchSize: 1 },
    );
    const bad = load("bad");
    const good = load("good");
    flush();
    await assert.rejects(bad, /down/);
    assert.equal(await good, 1);
  });
});
