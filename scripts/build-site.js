#!/usr/bin/env node
/**
 * Builds a clean, production-optimised `dist/` directory for one site
 * (`landing`, `depsview` or `brewview`), copying only public web files and
 * browser-imported JS modules so repository metadata, build configs and
 * Node-only CLI source files are never published.
 *
 * Production optimisations applied into `dist/` (source files stay untouched):
 *   - Splits `shared/style.css` into landing-only vs tool-only CSS and minifies it.
 *   - Inlines the site's minified CSS into `index.html` (and `security.html` on
 *     landing) to eliminate render-blocking external CSS requests, and adds its
 *     exact `'sha256-…'` hash to `dist/_headers` `style-src` (no `'unsafe-inline'`).
 *   - Minifies HTML and inline SVGs while preserving `<script>`, `<style>`, `<pre>`,
 *     `<code>` and `<textarea>` contents byte-for-byte.
 *   - Places JS modules and `404.html`'s stylesheet under a content-hashed
 *     `/v/<hash>/` directory with 1-year `immutable` caching and `<link rel="modulepreload">`
 *     hints for eagerly-loaded modules.
 *
 * Usage:
 *   node scripts/build-site.js <landing|depsview|brewview> [--out <dir>]
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

/** Public top-level files copied verbatim when present in a site's web directory. */
const STATIC_FILES = [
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
    cssSlice: "landing",
    inlineCssPages: new Set(["index.html", "security.html"]),
    htmlPages: ["index.html", "404.html", "security.html"],
    cachedHtmlRoutes: ["/", "/security"],
    htmlCacheControl: "public, max-age=300, stale-while-revalidate=86400",
    cachedStaticRoutes: ["/favicon.svg", "/og-image.png"],
  },
  depsview: {
    siteDir: "depsview",
    webDir: "depsview/web",
    sharedSrcDir: "depsview/src",
    entryJs: "app.js",
    cssSlice: "tool",
    inlineCssPages: new Set(["index.html"]),
    htmlPages: ["index.html", "404.html"],
    cachedHtmlRoutes: ["/"],
    htmlCacheControl: "public, max-age=60, must-revalidate",
    cachedStaticRoutes: ["/favicon.svg"],
  },
  brewview: {
    siteDir: "brewview",
    webDir: "brewview/web",
    sharedSrcDir: null,
    entryJs: "app.js",
    cssSlice: "tool",
    inlineCssPages: new Set(["index.html"]),
    htmlPages: ["index.html", "404.html"],
    cachedHtmlRoutes: ["/"],
    htmlCacheControl: "public, max-age=60, must-revalidate",
    cachedStaticRoutes: ["/favicon.svg"],
  },
};

const LANDING_SPLIT_MARKER = "/* @site-split:landing-start */";
const TOOL_SPLIT_MARKER = "/* @site-split:tool-start */";

/**
 * Computes base64-encoded SHA-256 for CSP hash sources.
 * @param {string} text
 * @returns {string}
 */
function sha256Base64(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("base64");
}

/**
 * Splits `shared/style.css` into the subset needed by one site (`landing` vs `tool`),
 * always keeping the shared base rules before `LANDING_SPLIT_MARKER`.
 * @param {string} css - full contents of `shared/style.css`
 * @param {'landing'|'tool'} slice - target slice
 * @returns {string}
 */
function splitCssForSite(css, slice) {
  const landingIdx = css.indexOf(LANDING_SPLIT_MARKER);
  const toolIdx = css.indexOf(TOOL_SPLIT_MARKER);
  if (landingIdx === -1 || toolIdx === -1 || toolIdx < landingIdx) return css;

  const base = css.slice(0, landingIdx);
  if (slice === "landing") return base + css.slice(landingIdx, toolIdx);
  if (slice === "tool") return base + css.slice(toolIdx);
  return css;
}

/**
 * Minifies CSS without third-party dependencies while preserving quoted strings,
 * `calc()` operator spacing, media-query keywords and selector combinators.
 * @param {string} css
 * @returns {string}
 */
function minifyCss(css) {
  // Pass 1: strip /* ... */ comments while leaving quoted strings intact.
  let out = "";
  let i = 0;
  let quote = null;
  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }

  // Pass 2: minify whitespace outside quoted strings.
  const parts = [];
  let tokenStart = 0;
  let inQuote = null;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inQuote) {
      if (ch === "\\" && j + 1 < out.length) {
        j++;
        continue;
      }
      if (ch === inQuote) {
        parts.push({ str: true, text: out.slice(tokenStart, j + 1) });
        tokenStart = j + 1;
        inQuote = null;
      }
    } else if (ch === '"' || ch === "'") {
      if (j > tokenStart) parts.push({ str: false, text: out.slice(tokenStart, j) });
      tokenStart = j;
      inQuote = ch;
    }
  }
  if (tokenStart < out.length) {
    parts.push({ str: Boolean(inQuote), text: out.slice(tokenStart) });
  }

  const compact = parts
    .map(({ str, text }) => {
      if (str) return text;
      return text
        .replace(/\s+/g, " ")
        .replace(/\s*([{};,])\s*/g, "$1")
        .replace(/:\s+/g, ":")
        .replace(/;}/g, "}");
    })
    .join("")
    .trim();

  return compact;
}

/**
 * Safely minifies HTML while preserving `<script>`, `<style>`, `<pre>` and
 * `<textarea>` blocks byte-for-byte. Collapses inter-tag indentation inside
 * `<svg>` completely and trims line indentation elsewhere without removing
 * meaningful spaces around inline tags like `<code>` or `<a>`.
 * @param {string} html
 * @returns {string}
 */
function minifyHtml(html) {
  const preserveRe =
    /(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<pre\b[^>]*>[\s\S]*?<\/pre>|<textarea\b[^>]*>[\s\S]*?<\/textarea>)/gi;
  const segments = html.split(preserveRe);

  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg; // preserved verbatim
      const noComments = seg.replace(/<!--[\s\S]*?-->/g, "");
      // Compact <svg>...</svg> chunks aggressively (XML inter-tag whitespace has no effect).
      const svgParts = noComments.split(/(<svg\b[\s\S]*?<\/svg>)/gi);
      return svgParts
        .map((part) => {
          if (/^<svg\b/i.test(part)) {
            return part
              .replace(/>\s+</g, "><")
              .replace(/[ \t]{2,}/g, " ")
              .trim();
          }
          return part
            .replace(/[ \t]*\n[ \t]*/g, "\n")
            .replace(/\n{2,}/g, "\n")
            .replace(/[ \t]{2,}/g, " ");
        })
        .join("");
    })
    .join("")
    .trim() + "\n";
}

/**
 * Extracts static (`import`/`export … from`) ES module specifiers from JS source text.
 * @param {string} source - JavaScript module source text
 * @returns {string[]} deduplicated static module specifiers
 */
function extractStaticSpecifiers(source) {
  const found = new Set();
  const staticRe =
    /\b(?:import|export)(?:\s+[^;"'`]*?\bfrom|\s*\{[^;"'`]*?\}\s*from|\s*\*[^;"'`]*?\bfrom)?\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(staticRe)) {
    found.add(match[1]);
  }
  return [...found];
}

/**
 * Extracts all ES module specifiers from JS source text (static `import`,
 * `export … from`, side-effect `import`, and string-literal dynamic `import()`).
 * Handles compact spacing such as `import{x}from"./y.js"`.
 * @param {string} source - JavaScript module source text
 * @returns {string[]} deduplicated module specifiers
 */
function extractModuleSpecifiers(source) {
  const found = new Set(extractStaticSpecifiers(source));
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(dynamicRe)) {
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
 * @param {{ staticOnly?: boolean }} [opts] - when true, follows only static imports (for modulepreload)
 * @returns {Map<string, string>} map of web-relative POSIX path → absolute source path
 */
function collectImportedModules(entryRel, paths, opts = {}) {
  const { staticOnly = false } = opts;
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
    const specifiers = staticOnly ? extractStaticSpecifiers(source) : extractModuleSpecifiers(source);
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
 * Writes UTF-8 text to `destAbs`, creating parent directories as needed.
 * @param {string} destAbs
 * @param {string} content
 * @returns {void}
 */
function writeText(destAbs, content) {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.writeFileSync(destAbs, content, "utf8");
}

/**
 * Builds the production `_headers` file by injecting the inline `<style>` SHA-256
 * hash into `style-src` and appending per-route `Cache-Control` rules for HTML
 * and immutable versioned assets (`/v/*`).
 * @param {string} sourceHeaders - source `_headers` text
 * @param {{ styleHash: string, cachedHtmlRoutes: string[], htmlCacheControl: string, cachedStaticRoutes: string[] }} opts
 * @returns {string}
 */
function buildProductionHeaders(
  sourceHeaders,
  { styleHash, cachedHtmlRoutes, htmlCacheControl, cachedStaticRoutes },
) {
  const withStyleHash = sourceHeaders.replace(
    /\bstyle-src\s+'self'/,
    `style-src 'self' 'sha256-${styleHash}'`,
  );
  if (withStyleHash === sourceHeaders) {
    throw new Error("Could not find `style-src 'self'` in _headers to inject inline style hash");
  }

  const blocks = [withStyleHash.trimEnd()];
  for (const route of cachedHtmlRoutes) {
    blocks.push(`${route}\n  Cache-Control: ${htmlCacheControl}`);
  }
  blocks.push("/v/*\n  Cache-Control: public, max-age=31536000, immutable");
  for (const route of cachedStaticRoutes) {
    blocks.push(`${route}\n  Cache-Control: public, max-age=86400, stale-while-revalidate=604800`);
  }
  return `${blocks.join("\n\n")}\n`;
}

/**
 * Computes a deterministic short content hash for a map of JS modules so CSS or
 * HTML edits never invalidate JS module URLs.
 * @param {Map<string, string>} modules - map of web-relative path → absolute source path
 * @returns {string|null} 8-char hex hash, or null when `modules` is empty
 */
function hashModules(modules) {
  if (modules.size === 0) return null;
  const hasher = crypto.createHash("sha256");
  for (const rel of [...modules.keys()].sort()) {
    hasher.update(`\0${rel}\0`);
    hasher.update(fs.readFileSync(modules.get(rel)));
  }
  return hasher.digest("hex").slice(0, 8);
}

/**
 * Builds a clean, production-optimised static output directory for one site.
 * @param {'landing'|'depsview'|'brewview'} siteName
 * @param {{ outDir?: string }} [opts]
 * @returns {{ outDir: string, cssHash: string, jsHash: string|null, files: string[] }}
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

  // Split & minify CSS for this site.
  const sharedCssRaw = fs.readFileSync(path.join(ROOT, "shared/style.css"), "utf8");
  const siteCss = minifyCss(splitCssForSite(sharedCssRaw, cfg.cssSlice));
  const styleHash = sha256Base64(siteCss);
  const cssHash = crypto.createHash("sha256").update(siteCss, "utf8").digest("hex").slice(0, 8);

  // Collect all browser-reachable JS modules (plus static-only list for modulepreload).
  const modules = cfg.entryJs
    ? collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs })
    : new Map();
  const eagerModules = cfg.entryJs
    ? [...collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs }, { staticOnly: true }).keys()]
    : [];
  const jsHash = hashModules(modules);
  const jsPrefix = jsHash ? `v/js-${jsHash}` : null;

  // Emit minified CSS under /v/css-<hash>/style.css (used by 404.html with immutable cache).
  const versionedCssRel = `v/css-${cssHash}/style.css`;
  writeText(path.join(outDir, versionedCssRel), siteCss);
  written.push(versionedCssRel);

  // Emit browser-reachable JS modules under /v/js-<hash>/ (independent of CSS hash).
  for (const [rel, srcAbs] of modules) {
    const destRel = `${jsPrefix}/${rel}`;
    copyFile(srcAbs, path.join(outDir, destRel));
    written.push(destRel);
  }

  // Copy explicitly allowlisted public HTML pages with CSS inlining, modulepreload & HTML minification.
  for (const htmlFile of cfg.htmlPages) {
    const srcAbs = path.join(webDirAbs, htmlFile);
    if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) continue;

    let html = fs.readFileSync(srcAbs, "utf8");

    const cssLinkRe = /<link\s+rel="stylesheet"\s+href="\/?style\.css"\s*\/?>/;
    if (!cssLinkRe.test(html)) {
      throw new Error(`Expected stylesheet link in ${siteName}/${htmlFile}`);
    }
    if (cfg.inlineCssPages.has(htmlFile)) {
      html = html.replace(cssLinkRe, `<style>${siteCss}</style>`);
    } else {
      html = html.replace(cssLinkRe, `<link rel="stylesheet" href="/${versionedCssRel}" />`);
    }

    if (htmlFile === "index.html" && cfg.entryJs) {
      const preloadTags = eagerModules
        .map((rel) => `<link rel="modulepreload" href="${jsPrefix}/${rel}" />`)
        .join("\n");
      const entryScriptTag = `<script type="module" src="${cfg.entryJs}"></script>`;
      if (!html.includes(entryScriptTag)) {
        throw new Error(`Expected entry script tag ${entryScriptTag} in ${siteName}/${htmlFile}`);
      }
      html = html.replace("</head>", `${preloadTags}\n</head>`);
      html = html.replace(
        entryScriptTag,
        `<script type="module" src="${jsPrefix}/${cfg.entryJs}"></script>`,
      );
    }

    html = minifyHtml(html);
    writeText(path.join(outDir, htmlFile), html);
    written.push(htmlFile);
  }

  // Build production _headers with inline style CSP hash and per-route caching rules.
  const headersSrc = fs.readFileSync(path.join(webDirAbs, "_headers"), "utf8");
  const prodHeaders = buildProductionHeaders(headersSrc, {
    styleHash,
    cachedHtmlRoutes: cfg.cachedHtmlRoutes,
    htmlCacheControl: cfg.htmlCacheControl,
    cachedStaticRoutes: cfg.cachedStaticRoutes,
  });
  writeText(path.join(outDir, "_headers"), prodHeaders);
  written.push("_headers");

  // Copy remaining explicitly allowlisted static site files when present.
  for (const rel of STATIC_FILES) {
    const srcAbs = path.join(webDirAbs, rel);
    if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
      copyFile(srcAbs, path.join(outDir, rel));
      written.push(rel);
    }
  }

  written.sort();
  return { outDir, cssHash, jsHash, files: written };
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
    const { outDir: builtDir, cssHash, jsHash, files } = buildSite(siteName, { outDir });
    const tag = jsHash ? `css-${cssHash}, js-${jsHash}` : `css-${cssHash}`;
    console.log(`[build-site] ${siteName}: wrote ${files.length} files (${tag}) to ${builtDir}`);
  } catch (err) {
    console.error(`[build-site] ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  SITE_CONFIGS,
  splitCssForSite,
  minifyCss,
  minifyHtml,
  buildProductionHeaders,
  hashModules,
  extractStaticSpecifiers,
  extractModuleSpecifiers,
  extractRelativeImports,
  collectImportedModules,
  assertSafeOutDir,
  parseCliArgs,
  buildSite,
};
