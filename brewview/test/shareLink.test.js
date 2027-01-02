import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_LINK_LENGTH, createLink, readLink } from "../web/shareLink.js";

const TOKEN = `ghp_${"a1B2".repeat(9)}`;
const linkFor = (rawInput, more = {}) => createLink({ rawInput, token: "", includeBuildDeps: false, ...more });

describe("links for formula names", () => {
  for (const [typed, more, hash, text] of [
    ["jq", {}, "#formula=jq", "jq"],
    ["Ripgrep, fd\njq", {}, "#formula=ripgrep,fd,jq", "ripgrep, fd, jq"],
    ["openssl@3, libsigc++", { includeBuildDeps: true }, "#formula=openssl@3,libsigc%2B%2B&build=1", "openssl@3, libsigc++"],
    ["fzf (0.72.0) < 0.73.0", {}, "#formula=fzf", "fzf"],
    ["jq", { token: TOKEN }, "#formula=jq", "jq"],
  ]) {
    it(`writes and reads ${JSON.stringify(typed)}${more.token ? " without the token" : ""}`, () => {
      assert.deepEqual(linkFor(typed, more), { hash });
      assert.deepEqual(readLink(hash), { text, includeBuildDeps: more.includeBuildDeps ?? false });
    });
  }

  it("offers no link for tokens, other text, or a link that would be too long", () => {
    const long = Array.from({ length: 50 }, (_, i) => `p${i}`.padEnd(60, "x")).join();
    for (const [input, reason] of [
      [`jq, ${TOKEN}`, /token/],
      ["https://me:secret@corp.invalid/x", /not a formula/],
      ["user/tap/name", /not a formula/],
      [long, /too long/],
    ]) {
      const link = linkFor(input);
      assert.equal(link.hash, null);
      assert.match(link.reason, reason);
      assert.doesNotMatch(link.reason, /secret|ghp_/);
    }
    assert.equal(linkFor("jq, 0123abcd", { token: "0123ABCD" }).hash, null);
  });
});

describe("broken and hostile links", () => {
  it("refuses them with a clear message", () => {
    for (const hash of [
      "", "#", "#formula", "#formula=", "#formula=&build=1", "#Formula=jq", "#npm=jq", "#__proto__=jq",
      "#formula=jq&build=0", "#formula=jq&build=1&build=1", "#formula=jq&token=x", "#build=1&formula=jq", "#formula=jq&formula=fd",
      "#formula=%", "#formula=%E0%A4%A", "#formula=jq%00", "#formula=jq%0Afd", "#formula=j%E2%80%AEq", "#formula=jq,", "#formula=,jq",
      "#formula=../../x", "#formula=a/b", "#formula=a%2Fb", "#formula=a%3Fb", "#formula=a%2523b", "#formula=%3Cb%3E", "#formula=javascript:x",
      `#formula=${TOKEN}`, `#formula=${"a".repeat(101)}`,
    ]) {
      assert.throws(() => readLink(hash), /^Error: This link cannot be opened: /, hash);
    }
    assert.throws(() => readLink(`#formula=${"a".repeat(MAX_LINK_LENGTH)}`), /too long/);
    assert.throws(() => readLink(`#formula=${Array(51).fill("a").join()}`), /more than 50/);
  });

  it("does not repeat the link's text in the message, so a link cannot put words on the page", () => {
    assert.throws(() => readLink("#formula=Call%20555"), (err) => !/555/.test(err.message));
  });
});
