/**
 * Runs the real app.js of depsview and brewview in a small stand-in for a web page, to check
 * when they open a link, what they request, and what ends up in the address.
 * Run with: node --test 'scripts/*.test.js'
 */

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const TOKEN = `ghp_${"a1B2".repeat(9)}`;
const ROOT = path.join(__dirname, "..");
const REAL = Object.fromEntries(["document", "window", "location", "history", "localStorage", "navigator", "fetch", "requestAnimationFrame"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const setGlobal = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

/** As much of a page element as the two pages use. */
class FakeElement extends EventTarget {
  hidden = false;
  value = "";
  checked = false;
  disabled = false;
  textContent = "";
  dataset = {};
  children = [];
  cells = this.children;
  classList = { add() {}, remove() {}, toggle() {} };
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children.splice(0, Infinity, ...nodes); }
  insertRow() { return this.#add(); }
  insertCell() { return this.#add(); }
  createTHead() { return this.#add(); }
  createTBody() { return this.#add(); }
  querySelectorAll() { return []; }
  setAttribute() {}
  scrollIntoView() {}
  requestSubmit() { this.dispatchEvent(new Event("submit", { cancelable: true })); }
  #add() {
    const node = new FakeElement();
    this.children.push(node);
    return node;
  }
}

let pageCount = 0;

/**
 * Opens a page.
 * @param {'depsview'|'brewview'} site
 * @param {{ hash?: string, token?: string, respond?: (url: string) => object|null|Promise<object|null> }} opts
 */
async function openPage(site, { hash = "", token = "", respond = () => null } = {}) {
  const web = path.join(ROOT, site, "web");
  const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
  const elements = Object.fromEntries([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, new FakeElement()]));
  elements.share.hidden = true;
  elements.form.elements = { "input-source": { value: "github" }, ecosystem: { value: "all" } };
  const page = { $: elements, requests: [], copied: [], url: new URL(`https://tool.invalid/?q=1${hash}`) };

  setGlobal("document", Object.assign(new EventTarget(), {
    getElementById: (id) => elements[id] ?? null,
    querySelectorAll: () => [],
    createElement: () => new FakeElement(),
    body: new FakeElement(),
  }));
  setGlobal("window", new EventTarget());
  setGlobal("location", { get hash() { return page.url.hash; }, get origin() { return page.url.origin; }, get pathname() { return page.url.pathname; } });
  setGlobal("history", { replaceState: (_state, _title, to) => { page.url = new URL(to, page.url); } });
  const stored = new Map(token ? [[`${site}.github_token`, token]] : []);
  setGlobal("localStorage", { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) });
  setGlobal("navigator", { clipboard: { writeText: async (text) => page.copied.push(text) } });
  setGlobal("requestAnimationFrame", (fn) => setTimeout(fn));
  setGlobal("fetch", async (url, init = {}) => {
    page.requests.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    const body = await respond(String(url));
    return body ? Response.json(body) : new Response("", { status: 404 });
  });

  page.stored = stored;
  page.settled = async () => {
    for (let calm = 0; calm < 5; ) {
      await new Promise((done) => setTimeout(done, 2));
      calm = elements["submit-btn"].disabled ? 0 : calm + 1;
    }
  };
  page.follow = (newHash) => {
    page.url.hash = newHash;
    window.dispatchEvent(new Event("hashchange"));
  };
  await import(`${path.join(web, "app.js")}?page=${++pageCount}`);
  await page.settled();
  return page;
}

const formula = (url) => {
  const [, name] = url.match(/\/api\/formula\/(.+)\.json$/) ?? [];
  return name ? { name, versions: { stable: "1.0" }, dependencies: [] } : null;
};
const repo = (url) => {
  if (/\/contents\/?\?/.test(url)) return [{ name: "package.json", type: "file", path: "package.json" }];
  if (url.includes("/contents/package.json")) return { encoding: "base64", content: btoa('{"dependencies":{}}') };
  return null;
};

describe("links in the pages", () => {
  before(async () => {
    // Loaded before there is a page, as the modules import app.js without the page number.
    for (const site of ["depsview", "brewview"]) await import(path.join(ROOT, site, "web/shareLink.js"));
    await import(path.join(ROOT, "depsview/web/analysis.js"));
  });
  after(() => {
    for (const [name, real] of Object.entries(REAL)) {
      if (real) Object.defineProperty(globalThis, name, real);
      else delete globalThis[name];
    }
  });

  it("brewview: a search changes the address, and Copy link copies it without the ? part", async () => {
    const page = await openPage("brewview", { respond: formula });
    assert.equal(page.$.share.hidden, true);
    page.$["formula-input"].value = "jq, fd";
    page.$.form.requestSubmit();
    await page.settled();
    assert.equal(page.url.href, "https://tool.invalid/#formula=jq,fd");
    assert.match(page.$["share-note"].textContent, /can differ later/);
    page.$["copy-link"].dispatchEvent(new Event("click"));
    await page.settled();
    assert.deepEqual(page.copied, ["https://tool.invalid/#formula=jq,fd"]);
  });

  it("brewview: a link fills in the form and runs, also when it arrives during an analysis", async () => {
    const page = await openPage("brewview", { hash: "#formula=jq&build=1", respond: formula });
    assert.equal(page.$["formula-input"].value, "jq");
    assert.equal(page.$["include-build"].checked, true);
    assert.equal(page.$.results.hidden, false);

    page.$["formula-input"].value = "wget";
    page.$.form.requestSubmit();
    page.follow("#formula=fd");
    await page.settled();
    assert.equal(page.$["formula-input"].value, "fd");
    assert.equal(page.url.hash, "#formula=fd");
  });

  it("brewview: ignores Ctrl+Enter during an analysis, so address and results match", async () => {
    const page = await openPage("brewview", { respond: formula });
    page.$["formula-input"].value = "jq";
    page.$.form.requestSubmit();
    page.$["formula-input"].value = "wget";
    page.$.form.requestSubmit();
    await page.settled();
    assert.equal(page.url.hash, "#formula=jq");
    assert.ok(!page.requests.some(({ url }) => url.includes("wget")));
  });

  for (const [site, hash] of [["brewview", "#formula=../x"], ["depsview", "#npm=%3Cb%3E"]]) {
    it(`${site}: a bad link shows an error, requests nothing and leaves the form alone`, async () => {
      const page = await openPage(site, { hash });
      assert.match(page.$.error.textContent, /^This link cannot be opened/);
      assert.equal(page.$.error.hidden, false);
      assert.equal(page.$.share.hidden, true);
      assert.deepEqual(page.requests, []);
      assert.equal(page.$[site === "brewview" ? "formula-input" : "pkg-input"].value, "");
    });
  }

  it("depsview: a package link fills in the form and runs", async () => {
    const page = await openPage("depsview", { hash: "#npm=express@4" });
    assert.equal(page.$["pkg-input"].value, "express@4");
    assert.equal(page.$.form.elements["input-source"].value, "packages");
    assert.equal(page.$.form.elements.ecosystem.value, "npm");
    assert.ok(page.requests.some(({ url }) => url.startsWith("https://registry.npmjs.org/express")));
    assert.equal(page.$["copy-link"].hidden, false);
  });

  it("depsview: a repository search gets a link, and a failed one does not", async () => {
    const page = await openPage("depsview", { respond: repo });
    page.$["url-input"].value = "https://github.com/a/b";
    page.$.form.requestSubmit();
    await page.settled();
    assert.equal(page.url.hash, "#repo=a/b");

    page.$["url-input"].value = "https://github.com/a/b/issues";
    page.$.form.requestSubmit();
    await page.settled();
    assert.equal(page.url.hash, "");
    assert.equal(page.$.share.hidden, true);
  });

  it("depsview: with a token there is no link for a repository", async () => {
    const page = await openPage("depsview", { token: TOKEN, respond: repo });
    page.$["url-input"].value = "https://github.com/a/b";
    page.$.form.requestSubmit();
    await page.settled();
    assert.ok(page.requests.every(({ auth }) => auth === `Bearer ${TOKEN}`));
    assert.equal(page.url.href, "https://tool.invalid/");
    assert.equal(page.$["copy-link"].hidden, true);
    assert.match(page.$["share-note"].textContent, /may be private/);
  });

  it("depsview: a repository link does not use the saved token, and keeps it", async () => {
    const page = await openPage("depsview", { hash: "#repo=a/b&tests=1", token: TOKEN, respond: repo });
    assert.ok(page.requests.length > 0 && page.requests.every(({ auth }) => auth === null));
    assert.equal(page.$["include-tests"].checked, true);
    assert.equal(page.stored.get("depsview.github_token"), TOKEN);
    assert.equal(page.$["copy-link"].hidden, true);
    assert.match(page.$["share-note"].textContent, /token was not used/);
  });

  it("depsview: pasted contents never reach the address", async () => {
    const page = await openPage("depsview", { hash: "#npm=express" });
    page.$.form.elements["input-source"].value = "paste";
    page.$["paste-input"].value = '{"dependencies":{"left-pad":"1.0.0"}}';
    page.$.form.requestSubmit();
    await page.settled();
    assert.equal(page.url.href, "https://tool.invalid/");
    assert.equal(page.$["copy-link"].hidden, true);
  });
});
