import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getCacheDir, openResponseCache } from "../src/responseCache.js";
import { fetchModuleInfo, fetchModuleMod } from "../src/go/goClient.js";
import { fetchCached, fetchEachCached, setResponseStore } from "../src/util/http.js";

const URL_A = "https://registry.example.invalid/a";
const origFetch = globalThis.fetch;
let root;
let dir;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-cache-"));
  dir = path.join(root, "depsview", "v1");
});
afterEach(() => {
  setResponseStore(null);
  globalThis.fetch = origFetch;
  fs.rmSync(root, { recursive: true });
});

/**
 * Serves answers one after another and records the request headers.
 * @param {...{ status?: number, body?: any, headers?: Record<string, string> }} answers
 * @returns {Array<Record<string, string>>}
 */
function serve(...answers) {
  const requests = [];
  globalThis.fetch = async (url, { headers }) => {
    requests.push(headers);
    const { status = 200, body = null, headers: sent = {} } = answers[requests.length - 1];
    return new Response(status === 304 ? null : JSON.stringify(body), { status, headers: sent });
  };
  return requests;
}

/** Ends a run and starts the next one, as another process would. */
async function nextRun(cache) {
  await cache?.close();
  const next = openResponseCache(dir);
  setResponseStore(next);
  return next;
}

/** Makes every kept answer look as if its time was over. */
function expireAll() {
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), freshUntil: 0 }));
  }
}

describe("getCacheDir", () => {
  it("follows XDG_CACHE_HOME when it is an absolute path", () => {
    assert.equal(getCacheDir({ XDG_CACHE_HOME: "/x" }), path.join("/x", "depsview", "v1"));
    const usual = path.join(os.homedir(), ".cache", "depsview", "v1");
    assert.equal(getCacheDir({}), usual);
    assert.equal(getCacheDir({ XDG_CACHE_HOME: "relative" }), usual);
  });

  it("copes with a user without a home folder", (t) => {
    t.mock.method(os, "homedir", () => {
      throw new Error("no such user");
    });
    assert.equal(getCacheDir({}), null);
    assert.equal(openResponseCache(null), null);
  });
});

describe("answers of earlier runs", () => {
  it("are reused without a request, with only the selected parts", async () => {
    const requests = serve({ body: { keep: 1, drop: 2 } });
    const select = ({ keep }) => ({ keep });
    const cache = await nextRun();
    assert.deepEqual(await fetchCached(URL_A, { select }), { keep: 1 });
    await nextRun(cache);
    assert.deepEqual(await fetchCached(URL_A, { select }), { keep: 1 });
    assert.equal(requests.length, 1);
  });

  it("are checked with the server when their time is over", async () => {
    const requests = serve(
      { body: "old", headers: { etag: '"1"' } },
      { status: 304 },
      { body: "new", headers: { etag: '"2"' } },
    );
    let cache = await nextRun();
    await fetchCached(URL_A);
    for (const expected of ["old", "new"]) {
      cache = await nextRun(cache);
      expireAll();
      assert.equal(await fetchCached(URL_A), expected);
      cache = await nextRun(cache);
      // The answer is fresh again.
      assert.equal(await fetchCached(URL_A), expected);
    }
    assert.deepEqual(requests.map((h) => h["If-None-Match"]), [undefined, '"1"', '"1"']);
  });

  it("are not used in place of a failed check", async () => {
    serve({ body: "old", headers: { etag: '"1"' } }, { status: 500 });
    const cache = await nextRun();
    await fetchCached(URL_A);
    await nextRun(cache);
    expireAll();
    await assert.rejects(fetchCached(URL_A), /HTTP 500/);
  });

  it("do not include failures and missing packages", async () => {
    const requests = serve({ status: 404 }, { status: 500 }, { body: "there" });
    const cache = await nextRun();
    assert.equal(await fetchCached(URL_A), null);
    assert.equal(await fetchCached(URL_A, { throwOnError: false }), null);
    await nextRun(cache);
    assert.equal(await fetchCached(URL_A), "there");
    assert.equal(requests.length, 3);
  });

  it("do not include error pages that were sent as a success", async () => {
    const pages = ["<html>login</html>", '{"Version":"v1.0.0"}', "<html>login</html>", "module m"];
    globalThis.fetch = async () => new Response(pages.shift());
    let cache = await nextRun();
    assert.equal(await fetchModuleInfo("example.com/m", "v1.0.0"), null);
    cache = await nextRun(cache);
    assert.equal((await fetchModuleInfo("example.com/m", "v1.0.0")).Version, "v1.0.0");
    await fetchModuleMod("example.com/m", "v1.0.0");
    await nextRun(cache);
    assert.equal(await fetchModuleMod("example.com/m", "v1.0.0"), "module m");
  });

  it("do not include names the server does not know", async () => {
    const ask = () =>
      fetchEachCached(["a", "secret"], {
        urlOf: (name) => `${URL_A}/${name}`,
        freshMs: 60_000,
        load: async () => new Map([["a", 1], ["secret", null]]),
      });
    const cache = await nextRun();
    assert.equal((await ask()).get("secret"), null);
    await cache.close();
    const texts = fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), "utf8"));
    assert.ok(texts.some((t) => t.includes(`${URL_A}/a`)));
    assert.ok(!texts.some((t) => t.includes("secret")));
  });

  it("are remembered per name when one request answers many", async () => {
    const asked = [];
    const ask = (names) =>
      fetchEachCached(names, {
        urlOf: (name) => `${URL_A}/${name}`,
        freshMs: 60_000,
        load: async (missing) => {
          asked.push(missing);
          return missing.includes("bad") ? null : new Map(missing.map((n) => [n, n.length]));
        },
      });
    const cache = await nextRun();
    await ask(["a", "bb"]);
    await nextRun(cache);
    assert.deepEqual([...(await ask(["bb", "ccc"]))], [["bb", 2], ["ccc", 3]]);
    assert.equal((await ask(["bad"])).size, 0);
    assert.equal((await ask(["bad"])).size, 0);
    assert.deepEqual(asked, [["a", "bb"], ["ccc"], ["bad"], ["bad"]]);
  });
});

describe("cache files", () => {
  it("can only be read by the user", { skip: process.platform === "win32" }, async () => {
    serve({ body: 1 });
    const cache = await nextRun();
    await fetchCached(URL_A);
    await cache.close();
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const name of fs.readdirSync(dir)) {
      assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, name);
    }
  });

  it("are ignored when they are damaged or belong to another URL", async () => {
    const cache = openResponseCache(dir);
    cache.write(URL_A, { etag: null, freshUntil: Infinity, value: 1 });
    await cache.close();
    const file = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith(".json")));
    for (const content of ["{", "null", '{"url":"https://other.invalid/","value":1}', `{"url":"${URL_A}"}`]) {
      fs.writeFileSync(file, content);
      assert.equal(openResponseCache(dir).read(URL_A), null, content);
    }
  });

  it("are deleted when they are old", async () => {
    const cache = openResponseCache(dir);
    const old = path.join(dir, "old.json");
    const recent = path.join(dir, "recent.json");
    for (const file of [old, recent]) fs.writeFileSync(file, "{}");
    fs.utimesSync(old, 0, 0);
    await cache.close();
    assert.deepEqual([fs.existsSync(old), fs.existsSync(recent)], [false, true]);
  });

  it("are not needed: without a usable folder everything still works", async () => {
    fs.writeFileSync(path.join(root, "file"), "");
    assert.equal(openResponseCache(path.join(root, "file", "x")), null);
    const cache = openResponseCache(dir);
    fs.rmSync(dir, { recursive: true });
    cache.write(URL_A, { etag: null, freshUntil: Infinity, value: 1 });
    await cache.close();
    assert.equal(cache.read(URL_A), null);
  });
});
