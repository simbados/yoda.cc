/**
 * Verifies that `scripts/build-site.js` builds clean `dist/` outputs for every
 * site containing all required public web files and excluding repo/CLI files.
 * Run with: node --test 'scripts/*.test.js'
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  buildSite,
  collectImportedModules,
  extractModuleSpecifiers,
  extractRelativeImports,
  parseCliArgs,
} = require("./build-site.js");

const ROOT = path.join(__dirname, "..");

/**
 * Runs `buildSite` into a fresh temporary directory and removes it afterwards.
 * @param {'landing'|'depsview'|'brewview'} site
 * @param {(files: string[], outDir: string) => void} fn
 * @returns {void}
 */
function withTempBuild(site, fn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `yoda-build-${site}-`));
  const outDir = path.join(tmpRoot, "dist");
  try {
    const { files } = buildSite(site, { outDir });
    fn(files, outDir);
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
      import fs from "node:fs";
    `;
    assert.deepEqual(extractRelativeImports(src).sort(), [
      "../shared/b.js",
      "./a.js",
      "./compact.js",
      "./lazy.js",
      "./side.js",
    ]);
    assert.ok(extractModuleSpecifiers(src).includes("node:fs"));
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
  it("builds landing/dist without repo metadata or local test.html", () => {
    const scratchHtml = path.join(ROOT, "landing/test.html");
    const existed = fs.existsSync(scratchHtml);
    if (!existed) fs.writeFileSync(scratchHtml, "<p>local scratch</p>\n");
    try {
      withTempBuild("landing", (files, outDir) => {
        for (const required of [
          "index.html",
          "404.html",
          "style.css",
          "favicon.svg",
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

        for (const forbidden of ["package.json", "README.md", ".npmrc", "test.html"]) {
          assert.ok(!files.includes(forbidden), `must not publish ${forbidden}`);
          assert.ok(!fs.existsSync(path.join(outDir, forbidden)), `${forbidden} must not exist`);
        }
      });
    } finally {
      if (!existed) fs.rmSync(scratchHtml, { force: true });
    }
  });

  it("builds depsview/dist with only browser-imported JS and no Node CLI files", () => {
    withTempBuild("depsview", (files, outDir) => {
      for (const required of [
        "index.html",
        "404.html",
        "style.css",
        "favicon.svg",
        "robots.txt",
        "sitemap.xml",
        "_headers",
        ".well-known/security.txt",
        "app.js",
        "src/depsdev/client.js",
        "src/github/url.js",
      ]) {
        assert.ok(files.includes(required), `missing ${required}`);
        assert.ok(
          fs.lstatSync(path.join(outDir, required)).isFile(),
          `${required} must be a real file`,
        );
      }

      for (const forbidden of [
        "package.json",
        "README.md",
        "CLAUDE.md",
        "logo.svg",
        "src/main.js",
        "src/orchestrator.js",
        "src/output/formatter.js",
        "src/output/reportGenerator.js",
        "src/npm/parser.js",
        "src/python/parser.js",
        "src/go/parser.js",
        "src/rust/parser.js",
      ]) {
        assert.ok(!files.includes(forbidden), `must not publish ${forbidden}`);
        assert.ok(!fs.existsSync(path.join(outDir, forbidden)), `${forbidden} must not exist`);
      }
    });
  });

  it("builds brewview/dist with only public web assets and browser JS", () => {
    withTempBuild("brewview", (files, outDir) => {
      for (const required of [
        "index.html",
        "404.html",
        "style.css",
        "favicon.svg",
        "robots.txt",
        "sitemap.xml",
        "_headers",
        ".well-known/security.txt",
        "app.js",
        "src/homebrew/resolver.js",
        "src/homebrew/client.js",
      ]) {
        assert.ok(files.includes(required), `missing ${required}`);
        assert.ok(
          fs.lstatSync(path.join(outDir, required)).isFile(),
          `${required} must be a real file`,
        );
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
    assert.throws(
      () => buildSite("depsview", { outDir: ROOT }),
      /protected directory/,
    );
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
