import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { comparableName, countDirect, skippedNote, summaryText } from "../../src/util/summary.js";

describe("countDirect", () => {
  it("compares names regardless of case and separators", () => {
    const results = [{ name: "lodash.merge" }, { name: "Foo_Bar" }, { name: "other" }];
    const names = new Set(["lodash.merge", "foo-bar"].map(comparableName));
    assert.equal(countDirect(results, names), 2);
  });

  it("prefers the mark of the resolver", () => {
    const results = [{ name: "a", direct: false }, { name: "a", direct: true }];
    assert.equal(countDirect(results, new Set(["a"])), 1);
  });
});

describe("summaryText", () => {
  it("shows the direct and transitive counts when known", () => {
    assert.equal(summaryText(12, 3), "12 packages total (3 direct, 9 transitive)");
    assert.equal(summaryText(1, null), "1 package total");
  });
});

describe("skippedNote", () => {
  it("counts the packages and is null without any", () => {
    assert.equal(skippedNote(1), "1 package not checked (source is not the public registry, or not known).");
    assert.equal(skippedNote(2), "2 packages not checked (source is not the public registry, or not known).");
    assert.equal(skippedNote(0), null);
    assert.equal(skippedNote(undefined), null);
  });
});
