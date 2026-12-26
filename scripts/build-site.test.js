/**
 * Verifies that `scripts/build-site.js` builds clean, production-optimised `dist/`
 * outputs for every site with valid CSP hashes, per-page CSS tree-shaking,
 * JS/HTML/JSON-LD minification, immutable asset versioning, and zero exposed
 * repo/CLI files.
 * Run with: node --test 'scripts/*.test.js'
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
  collectUsedTokens,
  extractModuleSpecifiers,
  extractRelativeImports,
  minifyCss,
  minifyHtml,
  minifyJs,
  parseCliArgs,
  pruneCssForPage,
  splitCssForSite,
} = require("./build-site.js");

const ROOT = path.join(__dirname, "..");

/**
 * Runs `buildSite` into a fresh temporary directory and removes it afterwards.
 * @param {'landing'|'depsview'|'brewview'} site
 * @param {(result: { files: string[], cssHash: string, jsHash: string|null }, outDir: string) => void} fn
 * @returns {void}
 */
function withTempBuild(site, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `yoda-build-${site}-`));
  const outDir = path.join(tmpRoot, "dist");
  try {
    const result = buildSite(site, { outDir });
    fn(result, outDir);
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

describe("splitCssForSite, pruneCssForPage and minifyCss", () => {
  it("splits landing CSS from tool CSS while keeping the shared base in both", () => {
    const raw = fs.readFileSync(path.join(ROOT, "shared/style.css"), "utf8");
    const landingCss = splitCssForSite(raw, "landing");
    const toolCss = splitCssForSite(raw, "tool");

    assert.ok(landingCss.includes(".topbar"), "landing keeps shared base");
    assert.ok(landingCss.includes(".tree-round"), "landing keeps tree styles");
    assert.ok(!landingCss.includes(".workbench"), "landing excludes tool styles");

    assert.ok(toolCss.includes(".topbar"), "tool keeps shared base");
    assert.ok(toolCss.includes(".workbench"), "tool keeps tool styles");
    assert.ok(!toolCss.includes(".tree-round"), "tool excludes landing tree styles");
  });

  it("prunes unused rules, custom properties, media queries and keyframes per page", () => {
    const css = `
      :root { --used: #fff; --unused: #000; }
      .used, .unused { color: var(--used); }
      .only-unused { animation: spin 1s; }
      @keyframes spin { from { opacity: 0; } }
      @media (max-width: 600px) { .only-unused { display: none; } }
    `;
    const out = minifyCss(pruneCssForPage(css, collectUsedTokens('<div class="used"></div>')));
    assert.ok(out.includes(":root{--used:#fff}"));
    assert.ok(!out.includes("--unused"));
    assert.ok(out.includes(".used{color:var(--used)}"));
    assert.ok(!out.includes(".unused"));
    assert.ok(!out.includes(".only-unused"));
    assert.ok(!out.includes("@keyframes"));
    assert.ok(!out.includes("@media"));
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
    assert.ok(min.includes("and (max-width:1279px)"), `media query broken: ${min}`);
    assert.ok(min.includes(".pg-tool ::placeholder"), `descendant ::placeholder broken: ${min}`);
    assert.ok(min.includes(".box :focus-visible"), `descendant :focus-visible broken: ${min}`);
    assert.ok(min.includes("calc(100vh - var(--bar) - 4rem)"), `calc broken: ${min}`);
    assert.ok(min.includes("color:#fff"), `hex shortening failed: ${min}`);
    assert.ok(min.includes("margin:.5rem"), `leading zero strip failed: ${min}`);
    assert.ok(min.includes('content:" ↓"'), `quoted string broken: ${min}`);
    assert.ok(min.includes('"SF Mono"'), `font string broken: ${min}`);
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
        const div = (a + b) / 2;
        const unary = a + +b - -a;
        const tpl = \`a /* keep */ \${a / b + /* drop */ 1} // keep\`;
        return { url, re, div, unary, tpl };
      }
    `;
    const min = minifyJs(src);
    assert.ok(!min.includes("JSDoc comment"));
    assert.ok(!min.includes("line comment"));
    assert.ok(!min.includes("/* drop */"));
    assert.ok(min.includes('"https://example.invalid/*not-a-comment*/"'));
    assert.ok(min.includes("/https:\\/\\/[a-z]+\\/foo/i"));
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
      assert.throws(
        () => collectImportedModules("side.js", { webDirAbs: tmpDir, sharedSrcAbs: null }),
        /bare\/Node specifier/,
      );

      fs.writeFileSync(path.join(tmpDir, "bare.js"), 'import os from "os";\n');
      assert.throws(
        () => collectImportedModules("bare.js", { webDirAbs: tmpDir, sharedSrcAbs: null }),
        /bare\/Node specifier/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("parseCliArgs", () => {
  it("accepts --out before or after the site name", () => {
    assert.deepEqual(parseCliArgs(["--out", "/tmp/out", "landing"]), {
      siteName: "landing",
      outDir: "/tmp/out",
    });
    assert.deepEqual(parseCliArgs(["depsview", "--out=/tmp/d"]), {
      siteName: "depsview",
      outDir: "/tmp/d",
    });
  });

  it("rejects missing --out values and unknown flags", () => {
    assert.throws(() => parseCliArgs(["landing", "--out"]), /requires a directory path/);
    assert.throws(() => parseCliArgs(["landing", "--unknown"]), /Unknown option/);
  });
});

describe("buildSite", () => {
  it("builds landing/dist with per-page pruned CSS, matching CSP hashes and no repo metadata", () => {
    const scratchHtml = path.join(ROOT, "landing/test.html");
    const existed = fs.existsSync(scratchHtml);
    if (!existed) fs.writeFileSync(scratchHtml, "<p>local scratch</p>\n");
    try {
      withTempBuild("landing", ({ files, cssHash, jsHash }, outDir) => {
        assert.equal(jsHash, null);
        for (const required of [
          "index.html",
          "security.html",
          "404.html",
          `v/css-${cssHash}/style.css`,
          "favicon.svg",
          "og-image.png",
          "robots.txt",
          "sitemap.xml",
          "pages.xml",
          "_headers",
          ".well-known/security.txt",
        ]) {
          assert.ok(files.includes(required), `missing ${required}`);
          assert.ok(
            fs.lstatSync(path.join(outDir, required)).isFile(),
            `${required} must be a real file`,
          );
        }

        const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
        for (const line of headers.split("\n")) assert.ok(line.length < 2000);
        const csp = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)?.[1];
        assert.ok(csp, "dist/_headers must define Content-Security-Policy");
        assert.doesNotMatch(csp, /unsafe-|\*/);
        assert.match(headers, /\/\n\s+Cache-Control: public, max-age=300, stale-while-revalidate=86400/);
        assert.match(headers, /\/v\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);

        for (const page of ["index.html", "security.html"]) {
          const html = fs.readFileSync(path.join(outDir, page), "utf8");
          const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
          assert.ok(styleMatch, `${page} must inline minified CSS`);
          const styleHash = crypto.createHash("sha256").update(styleMatch[1]).digest("base64");
          assert.ok(
            csp.includes(`'sha256-${styleHash}'`),
            `${page} inline style hash must appear in dist/_headers style-src`,
          );
        }

        // security.html must not ship landing tree CSS
        const secHtml = fs.readFileSync(path.join(outDir, "security.html"), "utf8");
        assert.ok(!secHtml.includes(".tree-round"), "security.html must prune landing tree CSS");

        // index.html must minify JSON-LD and keep matching CSP hash
        const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
        const jsonLd = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
        assert.ok(!jsonLd.includes("\n"), "JSON-LD must be minified");
        const jsonLdHash = crypto.createHash("sha256").update(jsonLd).digest("base64");
        assert.ok(csp.includes(`'sha256-${jsonLdHash}'`), "minified JSON-LD CSP hash must match");

        const notFoundHtml = fs.readFileSync(path.join(outDir, "404.html"), "utf8");
        assert.doesNotMatch(notFoundHtml, /<script|<style|\sstyle=/);
        assert.ok(notFoundHtml.includes(`href="/v/css-${cssHash}/style.css"`));

        for (const forbidden of ["package.json", "README.md", ".npmrc", "test.html"]) {
          assert.ok(!files.includes(forbidden), `must not publish ${forbidden}`);
          assert.ok(!fs.existsSync(path.join(outDir, forbidden)), `${forbidden} must not exist`);
        }
      });
    } finally {
      if (!existed) fs.rmSync(scratchHtml, { force: true });
    }
  });

  it("builds depsview/dist with single-file eager boot, valid minified JS and no Node CLI files", () => {
    withTempBuild("depsview", ({ files, cssHash, jsHash }, outDir) => {
      assert.ok(jsHash && jsHash !== cssHash, "JS hash must be computed independently of CSS");
      for (const required of [
        "index.html",
        "404.html",
        `v/css-${cssHash}/style.css`,
        "favicon.svg",
        "robots.txt",
        "sitemap.xml",
        "_headers",
        ".well-known/security.txt",
        `v/js-${jsHash}/app.js`,
        `v/js-${jsHash}/analysis.js`,
        `v/js-${jsHash}/src/ecosystems.js`,
        `v/js-${jsHash}/src/depsdev/client.js`,
        `v/js-${jsHash}/src/github/url.js`,
        `v/js-${jsHash}/src/multiPackageParser.js`,
        `v/js-${jsHash}/src/pastedDepsParser.js`,
      ]) {
        assert.ok(files.includes(required), `missing ${required}`);
        assert.ok(
          fs.lstatSync(path.join(outDir, required)).isFile(),
          `${required} must be a real file`,
        );
      }

      const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
      assert.match(headers, /\/\n\s+Cache-Control: public, max-age=60, must-revalidate/);
      assert.doesNotMatch(headers, /\/\n\s+Cache-Control:[^\n]*stale-while-revalidate/);

      const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.ok(indexHtml.includes(`<script type="module" src="v/js-${jsHash}/app.js"></script>`));
      const preloads = [...indexHtml.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map(
        (m) => m[1],
      );
      assert.deepEqual(preloads, [`v/js-${jsHash}/app.js`], "depsview boot shell must have zero static imports");

      // Syntax-check every emitted minified JS file with Node's parser
      for (const rel of files.filter((f) => f.endsWith(".js"))) {
        execFileSync(process.execPath, ["--check", path.join(outDir, rel)]);
      }

      for (const forbidden of [
        "package.json",
        "README.md",
        "CLAUDE.md",
        "logo.svg",
        `v/js-${jsHash}/src/main.js`,
        `v/js-${jsHash}/src/orchestrator.js`,
        `v/js-${jsHash}/src/output/formatter.js`,
        `v/js-${jsHash}/src/output/reportGenerator.js`,
        `v/js-${jsHash}/src/npm/parser.js`,
        `v/js-${jsHash}/src/python/parser.js`,
        `v/js-${jsHash}/src/go/parser.js`,
        `v/js-${jsHash}/src/rust/parser.js`,
      ]) {
        assert.ok(!files.includes(forbidden), `must not publish ${forbidden}`);
      }
    });
  });

  it("builds brewview/dist with pruned tool CSS, single-file eager boot and valid minified JS", () => {
    withTempBuild("brewview", ({ files, cssHash, jsHash }, outDir) => {
      assert.ok(jsHash && jsHash !== cssHash, "JS hash must be computed independently of CSS");
      for (const required of [
        "index.html",
        "404.html",
        `v/css-${cssHash}/style.css`,
        "favicon.svg",
        "robots.txt",
        "sitemap.xml",
        "_headers",
        ".well-known/security.txt",
        `v/js-${jsHash}/app.js`,
        `v/js-${jsHash}/analysis.js`,
        `v/js-${jsHash}/src/homebrew/resolver.js`,
        `v/js-${jsHash}/src/homebrew/client.js`,
      ]) {
        assert.ok(files.includes(required), `missing ${required}`);
        assert.ok(
          fs.lstatSync(path.join(outDir, required)).isFile(),
          `${required} must be a real file`,
        );
      }

      const headers = fs.readFileSync(path.join(outDir, "_headers"), "utf8");
      assert.match(headers, /\/\n\s+Cache-Control: public, max-age=60, must-revalidate/);
      assert.doesNotMatch(headers, /\/\n\s+Cache-Control:[^\n]*stale-while-revalidate/);

      const indexHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.ok(indexHtml.includes(`<script type="module" src="v/js-${jsHash}/app.js"></script>`));
      assert.ok(indexHtml.includes(`<link rel="modulepreload" href="v/js-${jsHash}/app.js">`));
      // brewview must prune depsview-only CSS classes
      assert.ok(!indexHtml.includes(".warning-dialog"), "brewview must prune depsview dialog CSS");
      assert.ok(!indexHtml.includes(".picker-tabs"), "brewview must prune depsview picker CSS");

      for (const rel of files.filter((f) => f.endsWith(".js"))) {
        execFileSync(process.execPath, ["--check", path.join(outDir, rel)]);
      }

      for (const forbidden of ["package.json", "README.md"]) {
        assert.ok(!files.includes(forbidden), `must not publish ${forbidden}`);
      }
    });
  });

  it("refuses to overwrite protected repository or source directories", () => {
    assert.throws(
      () => buildSite("landing", { outDir: path.join(ROOT, "landing") }),
      /protected directory/,
    );
    assert.throws(() => buildSite("depsview", { outDir: ROOT }), /protected directory/);
    assert.throws(
      () => buildSite("depsview", { outDir: path.join(ROOT, "depsview/web/sub") }),
      /inside source directory/,
    );
    assert.ok(fs.existsSync(path.join(ROOT, "landing/index.html")));
  });

  it("rejects unknown site names", () => {
    assert.throws(() => buildSite("unknown"), /Unknown site/);
  });
});
