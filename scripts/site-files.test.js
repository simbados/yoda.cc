/**
 * Checks the files that protect each deployed site: _headers, 404.html and
 * .well-known/security.txt. Run with: node --test scripts/
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SITES = [
  { dir: "landing", host: "yoda.cc" },
  { dir: "depsview/web", host: "deps.yoda.cc" },
  { dir: "brewview/web", host: "brew.yoda.cc" },
];

const REQUIRED_HEADERS = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
  "origin-agent-cluster": "?1",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
};

const REQUIRED_DIRECTIVES = [
  "default-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
  "upgrade-insecure-requests",
];

/**
 * Reads a file from one site.
 * @param {string} dir - site directory relative to the repository root
 * @param {string} file - path within the site
 * @returns {string}
 */
function read(dir, file) {
  return fs.readFileSync(path.join(ROOT, dir, file), "utf8");
}

/**
 * Parses a _headers file that has a single rule.
 * @param {string} text
 * @returns {Map<string, string>} lowercased header name → value
 */
function parseHeaders(text) {
  const lines = text.split("\n").map((l) => l.trim());
  return new Map(
    lines
      .filter((l) => /^[A-Za-z-]+: /.test(l))
      .map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 2)]),
  );
}

for (const { dir, host } of SITES) {
  describe(`security files for ${host}`, () => {
    const headersText = read(dir, "_headers");
    const headers = parseHeaders(headersText);
    const directives = headers
      .get("content-security-policy")
      .split(";")
      .map((d) => d.trim());

    it("sends every required header", () => {
      for (const [name, value] of Object.entries(REQUIRED_HEADERS)) {
        assert.equal(headers.get(name), value, name);
      }
      assert.match(headersText, /^\s*! Access-Control-Allow-Origin$/m);
    });

    it("stays below Cloudflare's 2,000 character line limit", () => {
      for (const line of headersText.split("\n")) assert.ok(line.length < 2000, line.slice(0, 60));
    });

    it("has a strict CSP whose hash matches the page's JSON-LD", () => {
      for (const directive of REQUIRED_DIRECTIVES) assert.ok(directives.includes(directive), directive);
      const jsonLd = read(dir, "index.html").match(
        /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
      )[1];
      const hash = crypto.createHash("sha256").update(jsonLd).digest("base64");
      assert.ok(headers.get("content-security-policy").includes(`'sha256-${hash}'`));
      assert.doesNotMatch(headers.get("content-security-policy"), /unsafe-|\*/);
    });

    it("has a 404 page that works at any depth and runs no scripts", () => {
      const html = read(dir, "404.html");
      assert.doesNotMatch(html, /<script|<style|\sstyle=/);
      for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) assert.match(url, /^(\/|https:)/);
    });

    it("has a security.txt that is valid for 30 more days", () => {
      const text = read(dir, ".well-known/security.txt");
      assert.match(text, /^Contact: https:\/\//m);
      assert.ok(text.includes(`Canonical: https://${host}/.well-known/security.txt\n`));
      const expires = Date.parse(text.match(/^Expires: (.+)$/m)[1]);
      assert.ok(expires - Date.now() > 30 * 24 * 60 * 60 * 1000, "renew the Expires date");
    });
  });
}

describe("landing security documentation and social preview", () => {
  it("has a script-free /security page with root-relative or https links", () => {
    const html = read("landing", "security.html");
    assert.doesNotMatch(html, /<script|<style|\sstyle=/);
    for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      assert.match(url, /^(\/|https:)/);
    }
  });

  it("ships a valid PNG social preview image", () => {
    const buf = fs.readFileSync(path.join(ROOT, "landing/og-image.png"));
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it("constrains mobile CSS grid tracks so wide code blocks cannot widen the viewport", () => {
    const css = fs.readFileSync(path.join(ROOT, "shared/style.css"), "utf8");
    for (const selector of [".landing", ".detail-grid", ".options", ".about"]) {
      const escaped = selector.replace(".", "\\.");
      const block = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      assert.ok(block, `missing ${selector} rule`);
      assert.match(
        block[1],
        /grid-template-columns:\s*minmax\(0,\s*1fr\)/,
        `${selector} must constrain mobile grid track to minmax(0, 1fr)`,
      );
    }
    for (const selector of [".cli-block", ".tool-cli"]) {
      const escaped = selector.replace(".", "\\.");
      const block = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      assert.ok(block, `missing ${selector} rule`);
      assert.match(block[1], /max-width:\s*100%/, `${selector} must set max-width: 100%`);
      assert.match(block[1], /overflow-x:\s*auto/, `${selector} must scroll horizontally`);
    }
  });
});
