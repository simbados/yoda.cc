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
  it("does not send anything that cannot be a package name, and encodes versions", async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return { status: 404, ok: false, headers: { get: () => null }, json: async () => ({}) };
    };
    await fetchPackageInfo("pkg/with?chars#1");
    await fetchPackageInfo("..");
    await fetchVersionInfo("pkg/with?chars#2", "1.0");
    await fetchVersionInfo("enc-pkg", "1.0/../../evil?x=1");
    assert.deepEqual(urls, ["https://pypi.org/pypi/enc-pkg/1.0%2F..%2F..%2Fevil%3Fx%3D1/json"]);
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
