/**
 * Verifies `scripts/build-site.js` builds clean, production-optimised `dist/`
 * outputs for every site with valid CSP hashes, per-page CSS slicing,
 * JS/HTML/JSON-LD minification, immutable asset versioning, and zero exposed
 * repo/CLI files. Run with: node --test 'scripts/*.test.js'
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  buildSite,
  collectImportedModules,
  extractModuleSpecifiers,
  extractRelativeImports,
  minifyCss,
  minifyHtml,
  minifyJs,
  parseCliArgs,
  splitCss,
} = require("./build-site.js");

const ROOT = path.join(__dirname, "..");

function withTempBuild(site, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `yoda-build-${site}-`));
  const outDir = path.join(tmpRoot, "dist");
  try {
    fn(buildSite(site, { outDir }), outDir);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

describe("extractRelativeImports", () => {
  it("finds static, compact, side-effect, re-export and dynamic relative specifiers", () => {
    const src = `
      import { a } from "./a.js";
      import{compact}from"./compact.js";
      import "./side.js";
      export { b } from "../shared/b.js";
      const mod = await import("./lazy.js");
      const multi = await import(
        "./multi.js"
      );
      import fs from "node:fs";
    `;
    assert.deepEqual(extractRelativeImports(src).sort(), [
      "../shared/b.js",
      "./a.js",
      "./compact.js",
      "./lazy.js",
      "./multi.js",
      "./side.js",
    ]);
    assert.ok(extractModuleSpecifiers(src).includes("node:fs"));
  });
});

describe("splitCss and minifyCss", () => {
  it("slices CSS cleanly per page without cross-page bloat", () => {
    const raw = fs.readFileSync(path.join(ROOT, "shared/style.css"), "utf8");
    const landingCss = splitCss(raw, ["base", "landing-common", "landing"]);
    const securityCss = splitCss(raw, ["base", "landing-common", "security"]);
    const brewCss = splitCss(raw, ["base", "tool"]);
    const depsCss = splitCss(raw, ["base", "tool", "deps"]);

    assert.ok(landingCss.includes(".tree-round") && !landingCss.includes(".doc-page") && !landingCss.includes(".workbench"));
    assert.ok(securityCss.includes(".doc-page") && !securityCss.includes(".tree-round") && !securityCss.includes(".workbench"));
    assert.ok(brewCss.includes(".workbench") && !brewCss.includes(".warning-dialog") && !brewCss.includes(".picker-tabs"));
    assert.ok(depsCss.includes(".workbench") && depsCss.includes(".warning-dialog") && !depsCss.includes(".tree-round"));
  });

  it("minifies CSS safely without corrupting strings, calc(), descendant pseudo-selectors or media queries", () => {
    const sample = `
      /* Header comment */
      @media (min-width: 720px) and (max-width: 1279px) {
        .pg-tool ::placeholder,
        .box :focus-visible {
          min-height: calc(100vh - var(--bar) - 4rem);
          color: #ffffff;
          margin: 0.5rem;
          content: " ↓";
          font-family: "SF Mono", monospace;
        }
      }
    `;
    const min = minifyCss(sample);
    assert.ok(!min.includes("Header comment"));
    assert.ok(min.includes("and (max-width:1279px)"));
    assert.ok(min.includes(".pg-tool ::placeholder"));
    assert.ok(min.includes(".box :focus-visible"));
    assert.ok(min.includes("calc(100vh - var(--bar) - 4rem)"));
    assert.ok(min.includes("color:#fff"));
    assert.ok(min.includes("margin:.5rem"));
    assert.ok(min.includes('content:" ↓"'));
    assert.ok(min.includes('"SF Mono"'));
  });
});

describe("minifyHtml", () => {
  it("compacts SVG whitespace while keeping script, style, pre and inline spacing intact", () => {
    const jsonLd = '{"@type":"WebSite"}';
    const preBody = "line 1\n  indented   line 2";
    const sample = `<!doctype html>
<html>
  <head>
    <meta
      name="description"
      content="hello"
    />
    <script type="application/ld+json">${jsonLd}</script>
  </head>
  <body>
    <svg>
      <g>
        <circle cx="1" cy="2" r="3" />
      </g>
    </svg>
    <p>Run <code>express 5.3.0</code> and check.</p>
    <pre><code>${preBody}</code></pre>
  </body>
</html>`;
    const min = minifyHtml(sample);
    assert.ok(min.includes(`<script type="application/ld+json">${jsonLd}</script>`));
    assert.ok(min.includes(`<pre><code>${preBody}</code></pre>`));
    assert.ok(min.includes("<p>Run <code>express 5.3.0</code> and check.</p>"));
    assert.ok(min.includes('<svg><g><circle cx="1" cy="2" r="3"/></g></svg>'));
    assert.ok(min.includes('<meta name="description" content="hello">'));
  });
});

describe("minifyJs", () => {
  it("strips comments and redundant whitespace while preserving strings, templates, regexes, division and unary ops", () => {
    const src = `
      /** JSDoc comment with https://example.invalid */
      export function test(a, b) {
        // line comment
        const url = "https://example.invalid/*not-a-comment*/";
        const re = /https:\\/\\/[a-z]+\\/foo/i;
        const isRe = /abc/ instanceof RegExp;
        const div = (a + b) / 2;
        const unary = a + +b - -a;
        const tpl = \`a /* keep */ \${a / b + /* drop */ 1} // keep\`;
        return { url, re, isRe, div, unary, tpl };
      }
    `;
    const min = minifyJs(src);
    assert.ok(!min.includes("JSDoc comment") && !min.includes("line comment") && !min.includes("/* drop */"));
    assert.ok(min.includes('"https://example.invalid/*not-a-comment*/"'));
    assert.ok(min.includes("/https:\\/\\/[a-z]+\\/foo/i"));
    assert.ok(min.includes("/abc/ instanceof RegExp"));
    assert.ok(min.includes("(a+b)/2"));
    assert.ok(min.includes("a+ +b- -a"));
    assert.ok(min.includes("`a /* keep */ ${a/b+1} // keep`"));
  });
});

describe("collectImportedModules", () => {
  it("rejects side-effect node:* and bare Node built-in imports", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yoda-mod-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "side.js"), 'import "node:fs";\n');
      assert.throws(() => collectImportedModules("side.js", { webDirAbs: tmpDir, sharedSrcAbs: null }), /bare\/Node specifier/);
      fs.writeFileSync(path.join(tmpDir, "bare.js"), 'import os from "os";\n');
      assert.throws(() => collectImportedModules("bare.js", { webDirAbs: tmpDir, sharedSrcAbs: null }), /bare\/Node specifier/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("parseCliArgs", () => {
  it("accepts --out before or after the site name and rejects invalid flags", () => {
    assert.deepEqual(parseCliArgs(["--out", "/tmp/out", "landing"]), { siteName: "landing", outDir: "/tmp/out" });
    assert.deepEqual(parseCliArgs(["depsview", "--out=/tmp/d"]), { siteName: "depsview", outDir: "/tmp/d" });
    assert.throws(() => parseCliArgs(["landing", "--out"]), /requires a directory path/);
    assert.throws(() => parseCliArgs(["landing", "--unknown"]), /Unknown option/);
  });
});

describe("buildSite", () => {
  it("builds landing/dist with sliced CSS, matching CSP hashes and no repo metadata", () => {
    const scratchHtml = path.join(ROOT, "landing/test.html");
    const existed = fs.existsSync(scratchHtml);
    if (!existed) fs.writeFileSync(scratchHtml, "<p>local scratch</p>\n");
    try {
      withTempBuild("landing", ({ files, cssHash, jsHash }, outDir) => {
        assert.equal(jsHash, null);
        for (const req of ["index.html", "security.html", "404.html", `v/css-${cssHash}/style.css`, "favicon.svg", "og-image.png", "robots.txt", "sitemap.xml", "pages.xml", "_headers", ".well-known/security.txt"]) {
          assert.ok(files.includes(req) && fs.lstatSync(path.join(outDir, req)).isFile(), req);
        }

        const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
        for (const line of headers.split("\n")) assert.ok(line.length < 2000);
        const csp = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)?.[1];
        assert.ok(csp && !/unsafe-|\*/.test(csp));
        assert.match(headers, /\/\n\s+Cache-Control: public, max-age=300, stale-while-revalidate=86400/);
        assert.match(headers, /\/v\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);

        for (const page of ["index.html", "security.html"]) {
          const html = fs.readFileSync(path.join(outDir, page), "utf8");
          const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
          assert.ok(styleMatch, `${page} must inline CSS`);
          const hash = crypto.createHash("sha256").update(styleMatch[1]).digest("base64");
          assert.ok(csp.includes(`'sha256-${hash}'`), `${page} style hash must match CSP`);
        }

        assert.ok(!fs.readFileSync(path.join(outDir, "security.html"), "utf8").includes(".tree-round"));
        const jsonLd = fs.readFileSync(path.join(outDir, "index.html"), "utf8").match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
        assert.ok(!jsonLd.includes("\n"));
        assert.ok(csp.includes(`'sha256-${crypto.createHash("sha256").update(jsonLd).digest("base64")}'`));

        const notFound = fs.readFileSync(path.join(outDir, "404.html"), "utf8");
        assert.doesNotMatch(notFound, /<script|<style|\sstyle=/);
        assert.ok(notFound.includes(`href="/v/css-${cssHash}/style.css"`));

        for (const f of ["package.json", "README.md", ".npmrc", "test.html"]) assert.ok(!files.includes(f));
      });
    } finally {
      if (!existed) fs.rmSync(scratchHtml, { force: true });
    }
  });

  it("builds depsview/dist with single-file boot shell, valid minified JS and no Node CLI files", () => {
    withTempBuild("depsview", ({ files, cssHash, jsHash }, outDir) => {
      assert.ok(jsHash && jsHash !== cssHash);
      for (const req of ["index.html", "404.html", `v/css-${cssHash}/style.css`, "_headers", `v/js-${jsHash}/app.js`, `v/js-${jsHash}/analysis.js`, `v/js-${jsHash}/src/ecosystems.js`, `v/js-${jsHash}/src/depsdev/client.js`, `v/js-${jsHash}/src/github/url.js`]) {
        assert.ok(files.includes(req) && fs.lstatSync(path.join(outDir, req)).isFile(), req);
      }

      const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
      assert.match(headers, /\/\n\s+Cache-Control: public, max-age=60, must-revalidate/);
      assert.doesNotMatch(headers, /\/\n\s+Cache-Control:[^\n]*stale-while-revalidate/);

      const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.ok(indexHtml.includes(`<script type="module" src="v/js-${jsHash}/app.js"></script>`));
      assert.deepEqual([...indexHtml.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]), [`v/js-${jsHash}/app.js`]);

      for (const rel of files.filter((f) => f.endsWith(".js"))) execFileSync(process.execPath, ["--check", path.join(outDir, rel)]);
      for (const f of ["package.json", "README.md", "CLAUDE.md", `v/js-${jsHash}/src/main.js`, `v/js-${jsHash}/src/orchestrator.js`, `v/js-${jsHash}/src/npm/parser.js`]) {
        assert.ok(!files.includes(f));
      }
    });
  });

  it("builds brewview/dist with tool-only CSS, single-file boot shell and valid minified JS", () => {
    withTempBuild("brewview", ({ files, cssHash, jsHash }, outDir) => {
      assert.ok(jsHash && jsHash !== cssHash);
      for (const req of ["index.html", "404.html", `v/css-${cssHash}/style.css`, "_headers", `v/js-${jsHash}/app.js`, `v/js-${jsHash}/analysis.js`, `v/js-${jsHash}/src/homebrew/resolver.js`, `v/js-${jsHash}/src/homebrew/client.js`]) {
        assert.ok(files.includes(req) && fs.lstatSync(path.join(outDir, req)).isFile(), req);
      }

      const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
      assert.match(headers, /\/\n\s+Cache-Control: public, max-age=60, must-revalidate/);
      const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.ok(indexHtml.includes(`<link rel="modulepreload" href="v/js-${jsHash}/app.js">`));
      assert.ok(!indexHtml.includes(".warning-dialog") && !indexHtml.includes(".picker-tabs"));

      for (const rel of files.filter((f) => f.endsWith(".js"))) execFileSync(process.execPath, ["--check", path.join(outDir, rel)]);
    });
  });

  it("refuses protected directories and unknown sites", () => {
    assert.throws(() => buildSite("landing", { outDir: path.join(ROOT, "landing") }), /protected directory/);
    assert.throws(() => buildSite("depsview", { outDir: ROOT }), /protected directory/);
    assert.throws(() => buildSite("depsview", { outDir: path.join(ROOT, "depsview/web/sub") }), /inside source directory/);
    assert.throws(() => buildSite("unknown"), /Unknown site/);
  });
});
