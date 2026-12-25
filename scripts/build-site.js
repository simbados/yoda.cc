#!/usr/bin/env node
/**
 * Builds a clean `dist/` directory for one site (`landing`, `depsview` or `brewview`),
 * copying only public web files and browser-imported JS modules so repository metadata,
 * build configs and Node-only CLI source files are never published.
 *
 * Usage:
 *   node scripts/build-site.js <landing|depsview|brewview> [--out <dir>]
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

/** Public top-level files copied verbatim when present in a site's web directory. */
const STATIC_FILES = [
  "_headers",
  "robots.txt",
  "sitemap.xml",
  "pages.xml",
  "favicon.svg",
  "og-image.png",
  ".well-known/security.txt",
];

/** Per-site source, explicit public HTML pages and browser JS entry layout. */
const SITE_CONFIGS = {
  landing: {
    siteDir: "landing",
    webDir: "landing",
    sharedSrcDir: null,
    entryJs: null,
    htmlPages: ["index.html", "404.html", "security.html"],
  },
  depsview: {
    siteDir: "depsview",
    webDir: "depsview/web",
    sharedSrcDir: "depsview/src",
    entryJs: "app.js",
    htmlPages: ["index.html", "404.html"],
  },
  brewview: {
    siteDir: "brewview",
    webDir: "brewview/web",
    sharedSrcDir: null,
    entryJs: "app.js",
    htmlPages: ["index.html", "404.html"],
  },
};

/**
 * Extracts all ES module specifiers from JS source text (static `import`,
 * `export … from`, side-effect `import`, and string-literal dynamic `import()`).
 * Handles compact spacing such as `import{x}from"./y.js"`.
 * @param {string} source - JavaScript module source text
 * @returns {string[]} deduplicated module specifiers
 */
function extractModuleSpecifiers(source) {
  const found = new Set();
  const patterns = [
    /\b(?:import|export)\s*(?:[\s\S]*?\bfrom\s*)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  // Match statement-level static imports/exports line-by-line or per statement without
  // crossing semicolons so strings later in the file are not swept up.
  const staticRe = /\b(?:import|export)(?:\s+[^;"'`]*?\bfrom|\s*\{[^;"'`]*?\}\s*from|\s*\*[^;"'`]*?\bfrom)?\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(staticRe)) {
    found.add(match[1]);
  }
  for (const match of source.matchAll(patterns[1])) {
    found.add(match[1]);
  }
  return [...found];
}

/**
 * Extracts relative ES module specifiers (`./…` or `../…`) from JS source text.
 * @param {string} source - JavaScript module source text
 * @returns {string[]} deduplicated relative module specifiers
 */
function extractRelativeImports(source) {
  return extractModuleSpecifiers(source).filter((s) => s.startsWith("./") || s.startsWith("../"));
}

/**
 * Resolves a web-relative JS path (such as `app.js` or `src/github/url.js`) to its
 * real file path on disk, handling `depsview`'s `web/src → ../src` mapping without
 * requiring symlinks to exist on disk.
 * @param {string} webRelPath - POSIX-style path relative to the site's web root
 * @param {{ webDirAbs: string, sharedSrcAbs: string|null }} paths
 * @returns {string} absolute path on disk
 */
function resolveWebModulePath(webRelPath, { webDirAbs, sharedSrcAbs }) {
  if (sharedSrcAbs && webRelPath.startsWith("src/")) {
    return path.join(sharedSrcAbs, webRelPath.slice("src/".length));
  }
  return path.join(webDirAbs, webRelPath);
}

/**
 * Walks the ES module graph starting from `entryRel` and returns every reachable
 * module's web-relative path mapped to its absolute source path on disk.
 * Throws if a module is missing, escapes the web root, or imports a bare/`node:`
 * specifier that cannot load in the browser.
 * @param {string} entryRel - entry JS path relative to the site's web root (e.g. "app.js")
 * @param {{ webDirAbs: string, sharedSrcAbs: string|null }} paths
 * @returns {Map<string, string>} map of web-relative POSIX path → absolute source path
 */
function collectImportedModules(entryRel, paths) {
  const modules = new Map();
  const queue = [entryRel];

  while (queue.length > 0) {
    const rel = queue.shift();
    if (modules.has(rel)) continue;

    const abs = resolveWebModulePath(rel, paths);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing browser module: ${rel} (resolved to ${abs})`);
    }

    const source = fs.readFileSync(abs, "utf8");
    const specifiers = extractModuleSpecifiers(source);
    for (const spec of specifiers) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        throw new Error(`Browser-loaded module must not import bare/Node specifier "${spec}": ${rel}`);
      }
    }

    modules.set(rel, abs);

    const dir = path.posix.dirname(rel);
    for (const spec of specifiers) {
      const target = path.posix.normalize(path.posix.join(dir, spec));
      if (target.startsWith("..") || path.posix.isAbsolute(target)) {
        throw new Error(`Import escapes web root: ${spec} in ${rel}`);
      }
      if (!modules.has(target)) queue.push(target);
    }
  }

  return modules;
}

/**
 * Returns true if `candidate` equals `protectedDir` or is a parent/ancestor of it.
 * @param {string} candidate - resolved absolute path
 * @param {string} protectedDir - resolved absolute path
 * @returns {boolean}
 */
function isSameOrAncestor(candidate, protectedDir) {
  const rel = path.relative(candidate, protectedDir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Returns true if `candidate` is strictly inside `parentDir`.
 * @param {string} candidate - resolved absolute path
 * @param {string} parentDir - resolved absolute path
 * @returns {boolean}
 */
function isInside(candidate, parentDir) {
  const rel = path.relative(parentDir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Guards against `--out` wiping the repository root, any site directory or any
 * source/web directory.
 * @param {string} outDir - resolved absolute output directory
 * @returns {void}
 */
function assertSafeOutDir(outDir) {
  const resolvedOut = path.resolve(outDir);
  const protectedDirs = [ROOT, path.join(ROOT, "shared"), path.join(ROOT, "scripts")];
  const noNestInside = [path.join(ROOT, "shared"), path.join(ROOT, "scripts")];

  for (const cfg of Object.values(SITE_CONFIGS)) {
    const siteAbs = path.join(ROOT, cfg.siteDir);
    const webAbs = path.join(ROOT, cfg.webDir);
    protectedDirs.push(siteAbs, webAbs);
    if (cfg.webDir !== cfg.siteDir) noNestInside.push(webAbs);
    if (cfg.sharedSrcDir) {
      const srcAbs = path.join(ROOT, cfg.sharedSrcDir);
      protectedDirs.push(srcAbs);
      noNestInside.push(srcAbs);
    }
  }

  for (const dir of protectedDirs) {
    if (isSameOrAncestor(resolvedOut, dir)) {
      throw new Error(`Refusing to overwrite protected directory: ${resolvedOut}`);
    }
  }
  for (const dir of noNestInside) {
    if (isInside(resolvedOut, dir)) {
      throw new Error(`Refusing to write build output inside source directory: ${resolvedOut}`);
    }
  }
}

/**
 * Copies a single file to `destAbs`, creating parent directories as needed.
 * @param {string} srcAbs - source file path
 * @param {string} destAbs - destination file path
 * @returns {void}
 */
function copyFile(srcAbs, destAbs) {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.copyFileSync(srcAbs, destAbs);
}

/**
 * Builds a clean static output directory for one site.
 * @param {'landing'|'depsview'|'brewview'} siteName
 * @param {{ outDir?: string }} [opts]
 * @returns {{ outDir: string, files: string[] }}
 */
function buildSite(siteName, opts = {}) {
  const cfg = SITE_CONFIGS[siteName];
  if (!cfg) {
    throw new Error(
      `Unknown site "${siteName}". Expected one of: ${Object.keys(SITE_CONFIGS).join(", ")}`,
    );
  }

  const webDirAbs = path.join(ROOT, cfg.webDir);
  const sharedSrcAbs = cfg.sharedSrcDir ? path.join(ROOT, cfg.sharedSrcDir) : null;
  const outDir = opts.outDir ? path.resolve(opts.outDir) : path.join(ROOT, cfg.siteDir, "dist");

  assertSafeOutDir(outDir);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const written = [];

  // Copy explicitly allowlisted public HTML pages (never local scratch files like test.html).
  for (const htmlFile of cfg.htmlPages) {
    const srcAbs = path.join(webDirAbs, htmlFile);
    if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
      copyFile(srcAbs, path.join(outDir, htmlFile));
      written.push(htmlFile);
    }
  }

  // Copy explicitly allowlisted static site files when present.
  for (const rel of STATIC_FILES) {
    const srcAbs = path.join(webDirAbs, rel);
    if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
      copyFile(srcAbs, path.join(outDir, rel));
      written.push(rel);
    }
  }

  // Copy shared stylesheet directly rather than relying on symlinks.
  const sharedCss = path.join(ROOT, "shared/style.css");
  copyFile(sharedCss, path.join(outDir, "style.css"));
  written.push("style.css");

  // Copy only browser-reachable JS modules.
  if (cfg.entryJs) {
    const modules = collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs });
    for (const [rel, srcAbs] of modules) {
      copyFile(srcAbs, path.join(outDir, rel));
      written.push(rel);
    }
  }

  written.sort();
  return { outDir, files: written };
}

/**
 * Parses CLI arguments (`<site> [--out <dir>]` in any order).
 * @param {string[]} argv
 * @returns {{ siteName: string, outDir: string|undefined }}
 */
function parseCliArgs(argv) {
  let siteName;
  let outDir;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--out requires a directory path");
      }
      outDir = value;
      i++;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new Error("--out requires a directory path");
      outDir = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!siteName) {
      siteName = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!siteName) {
    throw new Error("Usage: node scripts/build-site.js <landing|depsview|brewview> [--out <dir>]");
  }
  return { siteName, outDir };
}

if (require.main === module) {
  try {
    const { siteName, outDir } = parseCliArgs(process.argv.slice(2));
    const { outDir: builtDir, files } = buildSite(siteName, { outDir });
    console.log(`[build-site] ${siteName}: wrote ${files.length} files to ${builtDir}`);
  } catch (err) {
    console.error(`[build-site] ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  SITE_CONFIGS,
  extractModuleSpecifiers,
  extractRelativeImports,
  collectImportedModules,
  assertSafeOutDir,
  parseCliArgs,
  buildSite,
};
