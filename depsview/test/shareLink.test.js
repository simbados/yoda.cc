/**
 * Tests for web/shareLink.js: writing links, reading them back, and refusing broken or
 * hostile ones.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_LINK_LENGTH, MAX_LINK_PACKAGES, createLink, readLink } from "../web/shareLink.js";

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

/** Creates the link of a search by package name. */
const packagesLink = (ecosystemFilter, pkgText, more = {}) =>
  createLink({ inputSource: "packages", ecosystemFilter, urlText: "", pkgText, token: "", includeTests: false, ...more });

/** Creates the link of a search by repository URL. */
const repoLink = (urlText, more = {}) =>
  createLink({ inputSource: "github", ecosystemFilter: "all", urlText, pkgText: "", token: "", includeTests: false, ...more });

describe("links for package names", () => {
  for (const [ecosystem, typed, hash, text] of [
    ["npm", "express", "#npm=express", "express"],
    ["npm", "eslint@9\n@babel/core@^7.24", "#npm=eslint@9,@babel/core@%5E7.24", "eslint@9, @babel/core@^7.24"],
    ["python", "requests>=2,<3", "#python=requests%3E%3D2,%3C3", "requests>=2,<3"],
    ["python", "celery[redis,sqs]==5.4, flask", "#python=celery%5Bredis,sqs%5D%3D%3D5.4,flask", "celery[redis,sqs]==5.4, flask"],
    ["go", "github.com/gin-gonic/gin v1.9.1 // indirect", "#go=github.com/gin-gonic/gin@v1.9.1", "github.com/gin-gonic/gin@v1.9.1"],
    ["go", "example.com/a@v2.0.0+incompatible", "#go=example.com/a@v2.0.0%2Bincompatible", "example.com/a@v2.0.0+incompatible"],
    ["rust", "serde, clap@^4.5", "#rust=serde,clap@%5E4.5", "serde, clap@^4.5"],
  ]) {
    it(`writes and reads ${ecosystem}: ${JSON.stringify(typed)}`, () => {
      assert.deepEqual(packagesLink(ecosystem, typed), { hash });
      assert.deepEqual(readLink(hash), { inputSource: "packages", ecosystem, text, includeTests: false });
    });
  }

  it("reads a fully encoded link, as some chat apps write it", () => {
    assert.equal(readLink("#npm=%40babel%2Fcore%407").text, "@babel/core@7");
  });

  it("reads spaces after commas and a written-out latest version", () => {
    assert.equal(readLink("#npm=express@latest,%20lodash").text, "express, lodash");
    assert.equal(packagesLink("go", "example.com/a@latest").hash, "#go=example.com/a");
  });

  it("still offers a link when a token is entered, because it is not used for packages", () => {
    assert.equal(packagesLink("npm", "express", { token: TOKEN }).hash, "#npm=express");
  });

  it("offers no link when modules were held back as possibly private", () => {
    const { hash, reason } = packagesLink("go", "corp.internal/secret v1.0.0\ngithub.com/a/b v1.0.0");
    assert.equal(hash, null);
    assert.match(reason, /may be private/);
    assert.doesNotMatch(reason, /corp/);
    assert.throws(() => readLink("#go=corp.internal/secret%20v1.0.0"), /may be private/);
  });

  it("offers no link for addresses and paths", () => {
    for (const text of ["git+https://me:secret@corp.invalid/a.git", "a@file:../b", "a@npm:b@1", "../../etc/passwd"]) {
      assert.equal(packagesLink("npm", text).hash, null, text);
    }
  });
});

describe("links for repositories", () => {
  for (const [url, more, hash, back] of [
    ["https://github.com/expressjs/express", {}, "#repo=expressjs/express", {}],
    ["https://github.com/a/b.git/", { includeTests: true }, "#repo=a/b&tests=1", { text: "https://github.com/a/b", includeTests: true }],
    ["https://github.com/a/b.git.git", {}, "#repo=a/b.git.git", {}],
    ["https://github.com/a/b/tree/v1.0/web/my%20app", {}, "#repo=a/b/tree/v1.0/web/my%2520app", {}],
  ]) {
    it(`writes and reads ${url}`, () => {
      assert.deepEqual(repoLink(url, more), { hash });
      assert.deepEqual(readLink(hash), { inputSource: "github", ecosystem: "all", text: url, includeTests: false, ...back });
    });
  }

  it("keeps the ecosystem when the URL was entered as a package search", () => {
    const { hash } = packagesLink("rust", "https://github.com/a/b");
    assert.equal(hash, "#repo=a/b&ecosystem=rust");
    assert.equal(readLink(hash).ecosystem, "rust");
  });

  it("offers no link when a token is entered", () => {
    for (const link of [
      repoLink("https://github.com/a/b", { token: "x" }),
      packagesLink("npm", "https://github.com/a/b", { token: "x" }),
    ]) {
      assert.equal(link.hash, null);
      assert.match(link.reason, /may be private/);
    }
  });
});

describe("what never gets into a link", () => {
  it("leaves out pasted files", () => {
    const link = packagesLink("npm", "express", { inputSource: "paste", pasteText: '{"name":"secret"}' });
    assert.equal(link.hash, null);
    assert.doesNotMatch(link.reason, /secret/);
  });

  it("leaves out GitHub tokens, wherever they were typed", () => {
    const other = "0123456789abcdef0123456789abcdef01234567";
    for (const link of [
      packagesLink("npm", `express, ${TOKEN}`),
      packagesLink("npm", `express@${other}`, { token: other }),
      repoLink(`https://github.com/a/b/tree/${TOKEN}`),
      repoLink(`https://${TOKEN}@github.com/a/b`),
    ]) {
      assert.equal(link.hash, null);
      assert.ok(!link.reason.includes(TOKEN) && !link.reason.includes(other));
    }
  });

  it("offers no link that is too long or has too many packages", () => {
    const many = Array.from({ length: MAX_LINK_PACKAGES + 1 }, (_, i) => `p${i}`);
    assert.match(packagesLink("npm", many.join()).reason, /more than/);
    assert.ok(packagesLink("npm", many.slice(1).join()).hash);
    const long = many.slice(1).map((name) => name.padEnd(60, "x"));
    assert.match(packagesLink("npm", long.join()).reason, /too long/);
  });
});

describe("broken and hostile links", () => {
  const bad = {
    "no value": ["#npm=", "#npm", "#", "", "#=express", "#&", "#npm=express&"],
    "unknown or repeated settings": [
      "#pypi=requests", "#__proto__=x", "#constructor=x", "#toString=x", "#NPM=express", "#npm=a&npm=b", "#npm=a&rust=b",
      "#npm=a&tests=1", "#npm=a&token=x", "#npm=a&depsdev=1", "#tests=1&repo=a/b", "#repo=a/b&tests=0",
      "#repo=a/b&ecosystem=all", "#repo=a/b&ecosystem=constructor", "#repo=a/b&token=x",
    ],
    "damaged encoding": ["#npm=%", "#npm=%E0%A4%A", "#npm=%ff"],
    "hidden or control characters": ["#npm=a%00b", "#npm=a%0Ab", "#npm=ex%E2%80%AEpress", "#npm=a%E2%80%8Bb", "#repo=a/b/tree/x%0D%0Ay"],
    "text that is not a package": [
      "#npm=%3Cimg%20src=x%20onerror=alert(1)%3E", "#npm=javascript:alert(1)", "#npm=https://evil.invalid/x", "#npm=../../x",
      "#npm=a/../b", "#npm=,", "#npm=express,%24%24%24", "#npm=%22express%22", "#npm=a,,b", "#npm=a%20%7C%20b", "#npm=express%2520", "#npm=a@https://evil.invalid", "#npm=https://github.com/a/b",
      "#python=a/b", "#python=-r%20secret.txt", "#python=requests%20%23x", "#go=../x", "#go=a/../../b", "#go=a/./b", "#go=a%253Fb", "#rust=../x", "#rust=a%2Fb",
    ],
    "text that is not a repository": [
      "#repo=a", "#repo=a/..", "#repo=../b", "#repo=a/b/tree/..", "#repo=a/b/tree/main/../../x", "#repo=a/b/tree/main/%252e%252e/x",
      "#repo=a/b/issues/1", "#repo=a/b?x=1", "#repo=a/b%23x", "#repo=https://evil.invalid/a/b", "#repo=a%20b/c", "#repo=@evil.invalid/b",
    ],
    "GitHub tokens": [`#npm=${TOKEN}`, `#repo=a/b/tree/${TOKEN}`],
  };
  for (const [what, hashes] of Object.entries(bad)) {
    it(`refuses ${what}`, () => {
      for (const hash of hashes) assert.throws(() => readLink(hash), /^Error: This link cannot be opened: /, hash);
    });
  }

  it("refuses links that are too long or name too many packages", () => {
    assert.throws(() => readLink(`#npm=${"a".repeat(MAX_LINK_LENGTH)}`), /too long/);
    assert.throws(() => readLink(`#npm=${Array(MAX_LINK_PACKAGES + 1).fill("a").join()}`), /more than/);
    assert.throws(() => readLink(`#npm=${"a".repeat(300)}`), /not a package name/);
  });

  it("does not repeat the link's text in the message, so a link cannot put words on the page", () => {
    assert.throws(() => readLink("#npm=Call%20555%20now!"), (err) => !/555/.test(err.message));
    assert.throws(() => readLink("#repo=Call-555"), (err) => !/555/.test(err.message));
  });
});
