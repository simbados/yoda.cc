import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fetchPackageInfo, fetchVersionInfo } from "../../src/python/pypiClient.js";

let origFetch;
beforeEach(() => {
  origFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("pypiClient URL encoding", () => {
  it("percent-encodes special characters in package name and version", async () => {
    const seen = [];
    globalThis.fetch = async (url) => {
      seen.push(url);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    };

    await fetchPackageInfo("pkg/with?chars#1");
    await fetchVersionInfo("pkg/with?chars#2", "1.0/../../evil?x=1");

    assert.equal(seen[0], "https://pypi.org/pypi/pkg%2Fwith%3Fchars%231/json");
    assert.equal(seen[1], "https://pypi.org/pypi/pkg%2Fwith%3Fchars%232/1.0%2F..%2F..%2Fevil%3Fx%3D1/json");
  });

  it("returns null without fetching for empty or dot-only segments", async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    };

    assert.equal(await fetchPackageInfo(""), null);
    assert.equal(await fetchVersionInfo("requests", ".."), null);
    assert.equal(called, false);
  });
});
