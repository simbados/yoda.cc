#!/usr/bin/env node
/**
 * Builds a clean, production-optimised `dist/` directory for one site
 * (`landing`, `depsview` or `brewview`), publishing only public web files and
 * browser-imported JS modules.
 *
 * Usage:
 *   node scripts/build-site.js <landing|depsview|brewview> [--out <dir>]
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const STATIC_FILES = ["robots.txt", "sitemap.xml", "pages.xml", "favicon.svg", "og-image.png", ".well-known/security.txt"];

const SITE_CONFIGS = {
  landing: {
    siteDir: "landing",
    webDir: "landing",
    sharedSrcDir: null,
    entryJs: null,
    pageCss: { "index.html": ["base", "landing-common", "landing"], "security.html": ["base", "landing-common", "security"] },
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
    pageCss: { "index.html": ["base", "tool", "deps"] },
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
    pageCss: { "index.html": ["base", "tool"] },
    htmlPages: ["index.html", "404.html"],
    cachedHtmlRoutes: ["/"],
    htmlCacheControl: "public, max-age=60, must-revalidate",
    cachedStaticRoutes: ["/favicon.svg"],
  },
};

const REGEX_KEYWORDS = new Set(["return", "case", "throw", "in", "instanceof", "typeof", "void", "delete", "new", "yield", "await", "of", "else", "do"]);
const BLOCK_TAG_RE = /^(?:!doctype|html|head|title|meta|link|style|script|body|header|footer|main|nav|section|article|aside|form|div|figure|figcaption|ul|ol|li|dl|dt|dd|p|h[1-6]|details|summary|table|thead|tbody|tr|th|td|pre|svg)$/i;
const NO_ASI_AFTER = new Set([";", "{", "(", "[", ","]);

const sha256Base64 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("base64");
const shortHex = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);

/**
 * Slices `shared/style.css` by `/* @site-split:<name> *\/` markers and returns
 * only the requested sections concatenated in order.
 * @param {string} css
 * @param {string[]} slices
 * @returns {string}
 */
function splitCss(css, slices) {
  const parts = css.split(/\/\*\s*@site-split:([a-z0-9-]+)\s*\*\//i);
  const map = new Map([["base", parts[0]]]);
  for (let i = 1; i < parts.length; i += 2) map.set(parts[i], parts[i + 1] ?? "");
  return slices.map((name) => map.get(name) ?? "").join("\n");
}

/**
 * Minifies CSS while preserving quoted strings, `calc()` spacing and descendant pseudo-selectors.
 * @param {string} css
 * @returns {string}
 */
function minifyCss(css) {
  const str = /("(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')/;
  return css
    .replace(new RegExp(`${str.source}|/\\*[^]*?\\*/`, "g"), (_, s = "") => s)
    .split(str)
    .map((p, i) =>
      i % 2 === 1
        ? p
        : p
            .replace(/\s+/g, " ")
            .replace(/\s*([{};,>~])\s*/g, "$1")
            .replace(/:\s+/g, ":")
            .replace(/;}/g, "}")
            .replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, "#$1$2$3")
            .replace(/(^|[:\s,(])0(\.\d+)/g, "$1$2"),
    )
    .join("")
    .trim();
}

/**
 * Minifies HTML and inline SVGs while preserving `<script>`, `<style>`, `<pre>` and `<textarea>`.
 * @param {string} html
 * @returns {string}
 */
function minifyHtml(html) {
  const preserve = /(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<pre\b[^>]*>[\s\S]*?<\/pre>|<textarea\b[^>]*>[\s\S]*?<\/textarea>)/gi;
  return (
    html
      .split(preserve)
      .map((seg, i) => {
        if (i % 2 === 1) return seg;
        return seg
          .replace(/<!--[\s\S]*?-->/g, "")
          .split(/(<svg\b[\s\S]*?<\/svg>)/gi)
          .map((part) => {
            if (/^<svg\b/i.test(part)) {
              return part.replace(/>\s+</g, "><").replace(/\s+\/>/g, "/>").replace(/[ \t]{2,}/g, " ").trim();
            }
            return part
              .replace(/<([a-zA-Z!][a-zA-Z0-9-]*)(\s[^>]*)?>/g, (_, tag, attrs = "") => `<${tag}${attrs.replace(/\s+/g, " ").replace(/\s+\/$/, "")}>`)
              .replace(/[ \t]*\n[ \t]*/g, "\n")
              .replace(/\n{2,}/g, "\n")
              .replace(/[ \t]{2,}/g, " ")
              .replace(/(<\/?([a-zA-Z!][a-zA-Z0-9-]*)\b[^>]*>)\n(?=<\/?([a-zA-Z!][a-zA-Z0-9-]*)\b[^>]*>)/g, (m, l, lt, rt) =>
                BLOCK_TAG_RE.test(lt) || BLOCK_TAG_RE.test(rt) ? l : m,
              );
          })
          .join("");
      })
      .join("")
      .trim() + "\n"
  );
}

/**
 * Strips comments and redundant whitespace from JS while preserving strings,
 * nested template literals, regex literals, token boundaries and ASI newlines.
 * @param {string} code
 * @returns {string}
 */
function minifyJs(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  const tplDepths = [];
  let tokType = "start";
  let tokText = "";
  let sp = false;
  let nl = false;

  const isWord = (c) => /[a-zA-Z0-9_$]/.test(c);
  const flush = (next) => {
    if (out.length) {
      const prev = out[out.length - 1];
      if (nl && !NO_ASI_AFTER.has(prev)) out += "\n";
      else if ((sp || nl) && ((isWord(prev) && isWord(next)) || (tokType === "regex" && isWord(next)) || (prev === "+" && next === "+") || (prev === "-" && next === "-") || (prev === "/" && (next === "/" || next === "*")))) out += " ";
    }
    sp = nl = false;
  };
  const scanTpl = () => {
    while (i < len) {
      const c = code[i++];
      out += c;
      if (c === "\\" && i < len) out += code[i++];
      else if (c === "`") return ([tokType, tokText] = ["str", "`"]);
      else if (c === "$" && code[i] === "{") {
        out += code[i++];
        tplDepths.push(0);
        return ([tokType, tokText] = ["punct", "${"]);
      }
    }
  };

  while (i < len) {
    const ch = code[i];
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && code[i + 1] === "\n") i++;
      i++;
      nl = true;
    } else if (ch === " " || ch === "\t") {
      while (i < len && (code[i] === " " || code[i] === "\t")) i++;
      sp = true;
    } else if (ch === "/" && code[i + 1] === "/") {
      for (i += 2; i < len && code[i] !== "\n" && code[i] !== "\r"; i++);
    } else if (ch === "/" && code[i + 1] === "*") {
      let hasNl = false;
      for (i += 2; i < len && !(code[i] === "*" && code[i + 1] === "/"); i++) if (code[i] === "\n" || code[i] === "\r") hasNl = true;
      i += 2;
      if (hasNl) nl = true;
      else sp = true;
    } else if (ch === '"' || ch === "'") {
      flush(ch);
      out += code[i++];
      while (i < len) {
        const c = code[i++];
        out += c;
        if (c === "\\" && i < len) out += code[i++];
        else if (c === ch) break;
      }
      [tokType, tokText] = ["str", ch];
    } else if (ch === "`") {
      flush(ch);
      out += code[i++];
      scanTpl();
    } else if (ch === "/" && (tokType === "start" || tokType === "punct" || (tokType === "ident" && REGEX_KEYWORDS.has(tokText)))) {
      flush(ch);
      out += code[i++];
      for (let inCls = false; i < len; ) {
        const c = code[i++];
        out += c;
        if (c === "\\" && i < len) out += code[i++];
        else if (c === "[") inCls = true;
        else if (c === "]") inCls = false;
        else if (c === "/" && !inCls) {
          while (i < len && /[a-z]/i.test(code[i])) out += code[i++];
          break;
        }
      }
      [tokType, tokText] = ["regex", "/"];
    } else if ((ch === "{" || ch === "}") && tplDepths.length > 0) {
      flush(ch);
      if (ch === "{") {
        tplDepths[tplDepths.length - 1]++;
        out += code[i++];
        [tokType, tokText] = ["punct", "{"];
      } else if (tplDepths[tplDepths.length - 1] === 0) {
        tplDepths.pop();
        out += code[i++];
        scanTpl();
      } else {
        tplDepths[tplDepths.length - 1]--;
        out += code[i++];
        [tokType, tokText] = ["punct", "}"];
      }
    } else if (/[a-zA-Z_$]/.test(ch)) {
      flush(ch);
      const s = i++;
      while (i < len && isWord(code[i])) i++;
      tokText = code.slice(s, i);
      out += tokText;
      tokType = "ident";
    } else if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(code[i + 1] ?? ""))) {
      flush(ch);
      const s = i++;
      while (i < len && /[0-9a-fA-FxXoObBn._eE]/.test(code[i])) i += /[eE]/.test(code[i]) && /[+-]/.test(code[i + 1] ?? "") ? 2 : 1;
      out += code.slice(s, i);
      [tokType, tokText] = ["num", ""];
    } else if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      flush(ch);
      out += code.slice(i, (i += 2));
      [tokType, tokText] = ["close", ch + ch];
    } else {
      flush(ch);
      out += code[i++];
      [tokType, tokText] = [ch === ")" || ch === "]" ? "close" : "punct", ch];
    }
  }
  return `${out.trim()}\n`;
}

/**
 * Extracts static (`import`/`export … from`) ES module specifiers.
 * @param {string} source
 * @returns {string[]}
 */
function extractStaticSpecifiers(source) {
  const re = /\b(?:import|export)(?:\s+[^;"'`]*?\bfrom|\s*\{[^;"'`]*?\}\s*from|\s*\*[^;"'`]*?\bfrom)?\s*["']([^"']+)["']/g;
  return [...new Set([...source.matchAll(re)].map((m) => m[1]))];
}

/**
 * Extracts static and dynamic string-literal ES module specifiers.
 * @param {string} source
 * @returns {string[]}
 */
function extractModuleSpecifiers(source) {
  const dyn = [...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  return [...new Set([...extractStaticSpecifiers(source), ...dyn])];
}

/**
 * Extracts relative (`./…` or `../…`) ES module specifiers.
 * @param {string} source
 * @returns {string[]}
 */
const extractRelativeImports = (source) => extractModuleSpecifiers(source).filter((s) => s.startsWith("./") || s.startsWith("../"));

/**
 * Walks the browser ES module graph starting from `entryRel`.
 * @param {string} entryRel
 * @param {{ webDirAbs: string, sharedSrcAbs: string|null }} paths
 * @param {{ staticOnly?: boolean }} [opts]
 * @returns {Map<string, string>}
 */
function collectImportedModules(entryRel, { webDirAbs, sharedSrcAbs }, { staticOnly = false } = {}) {
  const modules = new Map();
  const queue = [entryRel];
  while (queue.length) {
    const rel = queue.shift();
    if (modules.has(rel)) continue;
    const abs = sharedSrcAbs && rel.startsWith("src/") ? path.join(sharedSrcAbs, rel.slice(4)) : path.join(webDirAbs, rel);
    if (!fs.existsSync(abs)) throw new Error(`Missing browser module: ${rel} (resolved to ${abs})`);

    const source = fs.readFileSync(abs, "utf8");
    const specs = staticOnly ? extractStaticSpecifiers(source) : extractModuleSpecifiers(source);
    modules.set(rel, abs);

    const dir = path.posix.dirname(rel);
    for (const spec of specs) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        throw new Error(`Browser-loaded module must not import bare/Node specifier "${spec}": ${rel}`);
      }
      const target = path.posix.normalize(path.posix.join(dir, spec));
      if (target.startsWith("..") || path.posix.isAbsolute(target)) throw new Error(`Import escapes web root: ${spec} in ${rel}`);
      if (!modules.has(target)) queue.push(target);
    }
  }
  return modules;
}

/**
 * Guards against `--out` wiping the repo root, any site directory or any source directory.
 * @param {string} outDir
 */
function assertSafeOutDir(outDir) {
  const resolvedOut = path.resolve(outDir);
  const protectedDirs = [ROOT, path.join(ROOT, "shared"), path.join(ROOT, "scripts")];
  const noNestInside = [path.join(ROOT, "shared"), path.join(ROOT, "scripts")];
  for (const cfg of Object.values(SITE_CONFIGS)) {
    protectedDirs.push(path.join(ROOT, cfg.siteDir), path.join(ROOT, cfg.webDir));
    if (cfg.webDir !== cfg.siteDir) noNestInside.push(path.join(ROOT, cfg.webDir));
    if (cfg.sharedSrcDir) {
      protectedDirs.push(path.join(ROOT, cfg.sharedSrcDir));
      noNestInside.push(path.join(ROOT, cfg.sharedSrcDir));
    }
  }
  const relIn = (parent, child) => {
    const r = path.relative(parent, child);
    return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
  };
  for (const dir of protectedDirs) {
    if (relIn(resolvedOut, dir)) throw new Error(`Refusing to overwrite protected directory: ${resolvedOut}`);
  }
  for (const dir of noNestInside) {
    if (resolvedOut !== dir && relIn(dir, resolvedOut)) throw new Error(`Refusing to write build output inside source directory: ${resolvedOut}`);
  }
}

const copyFile = (src, dest) => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
};
const writeText = (dest, content) => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content, "utf8");
};

/**
 * Builds production `_headers` with inline `<style>` and minified JSON-LD CSP hashes
 * plus per-route `Cache-Control` rules.
 * @param {string} sourceHeaders
 * @param {{ styleHashes: string[], scriptHashReplacements?: Map<string, string>, cachedHtmlRoutes: string[], htmlCacheControl: string, cachedStaticRoutes: string[] }} opts
 * @returns {string}
 */
function buildProductionHeaders(sourceHeaders, { styleHashes, scriptHashReplacements = new Map(), cachedHtmlRoutes, htmlCacheControl, cachedStaticRoutes }) {
  const styleTokens = [...new Set(styleHashes)].map((h) => `'sha256-${h}'`).join(" ");
  let updated = sourceHeaders.replace(/\bstyle-src\s+'self'/, `style-src 'self' ${styleTokens}`);
  if (updated === sourceHeaders) throw new Error("Could not find `style-src 'self'` in _headers to inject inline style hash");
  for (const [oldHash, newHash] of scriptHashReplacements) {
    const before = updated;
    updated = updated.replace(`'sha256-${oldHash}'`, `'sha256-${newHash}'`);
    if (updated === before) throw new Error(`Could not find script-src hash 'sha256-${oldHash}' in _headers`);
  }
  const blocks = [
    updated.trimEnd(),
    ...cachedHtmlRoutes.map((r) => `${r}\n  Cache-Control: ${htmlCacheControl}`),
    "/v/*\n  Cache-Control: public, max-age=31536000, immutable",
    ...cachedStaticRoutes.map((r) => `${r}\n  Cache-Control: public, max-age=86400, stale-while-revalidate=604800`),
  ];
  return `${blocks.join("\n\n")}\n`;
}

/**
 * Builds a clean, production-optimised static output directory for one site.
 * @param {'landing'|'depsview'|'brewview'} siteName
 * @param {{ outDir?: string }} [opts]
 * @returns {{ outDir: string, cssHash: string, jsHash: string|null, files: string[] }}
 */
function buildSite(siteName, opts = {}) {
  const cfg = SITE_CONFIGS[siteName];
  if (!cfg) throw new Error(`Unknown site "${siteName}". Expected one of: ${Object.keys(SITE_CONFIGS).join(", ")}`);

  const webDirAbs = path.join(ROOT, cfg.webDir);
  const sharedSrcAbs = cfg.sharedSrcDir ? path.join(ROOT, cfg.sharedSrcDir) : null;
  const outDir = opts.outDir ? path.resolve(opts.outDir) : path.join(ROOT, cfg.siteDir, "dist");
  assertSafeOutDir(outDir);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const written = [];
  const sharedCss = fs.readFileSync(path.join(ROOT, "shared/style.css"), "utf8");

  const modulePaths = cfg.entryJs ? collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs }) : new Map();
  const eagerModules = cfg.entryJs ? [...collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs }, { staticOnly: true }).keys()] : [];
  const minifiedJs = new Map([...modulePaths].map(([rel, abs]) => [rel, minifyJs(fs.readFileSync(abs, "utf8"))]));
  const jsHash = minifiedJs.size
    ? shortHex([...minifiedJs.keys()].sort().map((rel) => `\0${rel}\0${minifiedJs.get(rel)}`).join(""))
    : null;
  const jsPrefix = jsHash ? `v/js-${jsHash}` : null;

  for (const [rel, code] of minifiedJs) {
    const destRel = `${jsPrefix}/${rel}`;
    writeText(path.join(outDir, destRel), code);
    written.push(destRel);
  }

  const notFoundCss = minifyCss(splitCss(sharedCss, ["base", "notfound"]));
  const cssHash = shortHex(notFoundCss);
  const versionedCssRel = `v/css-${cssHash}/style.css`;
  writeText(path.join(outDir, versionedCssRel), notFoundCss);
  written.push(versionedCssRel);

  const styleHashes = [];
  const scriptHashReplacements = new Map();

  for (const htmlFile of cfg.htmlPages) {
    const srcAbs = path.join(webDirAbs, htmlFile);
    if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) continue;

    let html = fs.readFileSync(srcAbs, "utf8").replace(
      /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/,
      (_, open, body, close) => {
        const minJson = JSON.stringify(JSON.parse(body));
        const [oldH, newH] = [sha256Base64(body), sha256Base64(minJson)];
        if (oldH !== newH) scriptHashReplacements.set(oldH, newH);
        return `${open}${minJson}${close}`;
      },
    );

    const cssLinkRe = /<link\s+rel="stylesheet"\s+href="\/?style\.css"\s*\/?>/;
    if (!cssLinkRe.test(html)) throw new Error(`Expected stylesheet link in ${siteName}/${htmlFile}`);
    const slices = cfg.pageCss[htmlFile];
    if (slices) {
      const pageCss = minifyCss(splitCss(sharedCss, slices));
      styleHashes.push(sha256Base64(pageCss));
      html = html.replace(cssLinkRe, `<style>${pageCss}</style>`);
    } else {
      html = html.replace(cssLinkRe, `<link rel="stylesheet" href="/${versionedCssRel}" />`);
    }

    if (htmlFile === "index.html" && cfg.entryJs) {
      const preloads = eagerModules.map((rel) => `<link rel="modulepreload" href="${jsPrefix}/${rel}" />`).join("\n");
      const entryTag = `<script type="module" src="${cfg.entryJs}"></script>`;
      if (!html.includes(entryTag)) throw new Error(`Expected entry script tag ${entryTag} in ${siteName}/${htmlFile}`);
      html = html.replace("</head>", `${preloads}\n</head>`).replace(entryTag, `<script type="module" src="${jsPrefix}/${cfg.entryJs}"></script>`);
    }

    writeText(path.join(outDir, htmlFile), minifyHtml(html));
    written.push(htmlFile);
  }

  const headersSrc = fs.readFileSync(path.join(webDirAbs, "_headers"), "utf8");
  writeText(
    path.join(outDir, "_headers"),
    buildProductionHeaders(headersSrc, {
      styleHashes,
      scriptHashReplacements,
      cachedHtmlRoutes: cfg.cachedHtmlRoutes,
      htmlCacheControl: cfg.htmlCacheControl,
      cachedStaticRoutes: cfg.cachedStaticRoutes,
    }),
  );
  written.push("_headers");

  for (const rel of STATIC_FILES) {
    const srcAbs = path.join(webDirAbs, rel);
    if (fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
      copyFile(srcAbs, path.join(outDir, rel));
      written.push(rel);
    }
  }

  return { outDir, cssHash, jsHash, files: written.sort() };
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
      if (!argv[i + 1] || argv[i + 1].startsWith("-")) throw new Error("--out requires a directory path");
      outDir = argv[++i];
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice(6);
      if (!outDir) throw new Error("--out requires a directory path");
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else if (!siteName) siteName = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!siteName) throw new Error("Usage: node scripts/build-site.js <landing|depsview|brewview> [--out <dir>]");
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
  splitCss,
  minifyCss,
  minifyHtml,
  minifyJs,
  buildProductionHeaders,
  extractStaticSpecifiers,
  extractModuleSpecifiers,
  extractRelativeImports,
  collectImportedModules,
  assertSafeOutDir,
  parseCliArgs,
  buildSite,
};
