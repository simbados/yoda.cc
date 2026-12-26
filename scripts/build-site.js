#!/usr/bin/env node
/**
 * Builds a clean, production-optimised `dist/` directory for one site
 * (`landing`, `depsview` or `brewview`), copying only public web files and
 * browser-imported JS modules so repository metadata, build configs and
 * Node-only CLI source files are never published.
 *
 * Production optimisations applied into `dist/` (source files stay untouched):
 *   - Tree-shakes and minifies `shared/style.css` per HTML page so no page
 *     ships CSS rules for other pages or other tools.
 *   - Inlines each page's pruned minified CSS into `index.html` (and
 *     `security.html` on landing) and adds its exact `'sha256-…'` hash to
 *     `dist/_headers` `style-src` (no `'unsafe-inline'`).
 *   - Minifies `<script type="application/ld+json">` and updates its exact
 *     `'sha256-…'` hash in `dist/_headers` `script-src`.
 *   - Minifies HTML and inline SVGs while preserving `<script>`, `<style>`,
 *     `<pre>`, `<textarea>` and inline tag spacing.
 *   - Minifies all browser-loaded JS modules (stripping comments and extra
 *     whitespace with a lexer that preserves strings, template literals,
 *     regex literals and newlines for ASI safety).
 *   - Places CSS (`404.html`) and JS modules under separate content-hashed
 *     `/v/css-<hash>/` and `/v/js-<hash>/` directories with 1-year `immutable`
 *     caching and `<link rel="modulepreload">` hints for eager static modules.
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

/** JS keywords after which `/` begins a regex literal rather than division. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do",
]);

/** HTML void elements whose trailing ` /` is optional in HTML5. */
const HTML_VOID_TAGS = new Set(["meta", "link", "input", "br", "hr", "img"]);

/** Block-level HTML tags where inter-tag newlines never create visible word spaces. */
const BLOCK_TAG_RE =
  /^(?:!doctype|html|head|title|meta|link|style|script|body|header|footer|main|nav|section|article|aside|form|div|figure|figcaption|ul|ol|li|dl|dt|dd|p|h[1-6]|details|summary|table|thead|tbody|tr|th|td|pre|svg)$/i;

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
 * Strips CSS block comments while keeping quoted strings intact.
 * @param {string} css
 * @returns {string}
 */
function stripCssComments(css) {
  const string = /("(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')/;
  const stringOrComment = new RegExp(`${string.source}|/\\*[^]*?\\*/`, "g");
  return css.replace(stringOrComment, (_, text = "") => text);
}

/**
 * Splits a CSS stylesheet or `@media` body into top-level `{ header, body }` blocks,
 * respecting quoted strings and nested `{ … }` blocks.
 * @param {string} css - comment-free CSS text
 * @returns {Array<{ header: string, body: string }>}
 */
function parseCssBlocks(css) {
  const blocks = [];
  let i = 0;
  const len = css.length;

  while (i < len) {
    while (i < len && /\s/.test(css[i])) i++;
    if (i >= len) break;

    const headerStart = i;
    let quote = null;
    while (i < len && (quote || css[i] !== "{")) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\" && i + 1 < len) i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      }
      i++;
    }
    if (i >= len) break;

    const header = css.slice(headerStart, i).trim();
    const bodyStart = ++i;
    let depth = 1;
    quote = null;
    while (i < len && depth > 0) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\" && i + 1 < len) i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      }
      i++;
    }
    const body = css.slice(bodyStart, i - 1).trim();
    blocks.push({ header, body });
  }
  return blocks;
}

/**
 * Splits a CSS selector list on top-level commas (outside `(...)` and `[...]`).
 * @param {string} selectorList
 * @returns {string[]}
 */
function splitSelectorList(selectorList) {
  const out = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote = null;

  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i];
    if (quote) {
      if (ch === "\\" && i + 1 < selectorList.length) i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      paren++;
    } else if (ch === ")") {
      paren--;
    } else if (ch === "[") {
      bracket++;
    } else if (ch === "]") {
      bracket--;
    } else if (ch === "," && paren === 0 && bracket === 0) {
      out.push(selectorList.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = selectorList.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Extracts all `.class`, `#id` and tag-name identifiers referenced by a single
 * CSS selector, ignoring quoted strings, attribute selectors and pseudo-classes.
 * @param {string} selector
 * @returns {{ classes: string[], ids: string[], tags: string[] }}
 */
function selectorTokens(selector) {
  const stripped = selector
    .replace(/"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'/g, "")
    .replace(/\[[^\]]*\]/g, "");
  const classes = [];
  const ids = [];
  for (const match of stripped.matchAll(/(?<![0-9a-zA-Z_-])([.#])([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
    if (match[1] === ".") classes.push(match[2]);
    else ids.push(match[2]);
  }
  // Extract element tag names outside pseudo-classes/elements (`:hover`, `::before`, `:not(...)`).
  const noPseudos = stripped
    .replace(/:{1,2}[a-zA-Z-]+/g, " ")
    .replace(/[.#][a-zA-Z0-9_-]+/g, " ");
  const tags = [];
  for (const match of noPseudos.matchAll(/\b([a-z][a-z0-9]*)\b/gi)) {
    tags.push(match[1].toLowerCase());
  }
  return { classes, ids, tags };
}

/**
 * Collects every class name, id and tag name present in an HTML document and
 * (optionally) every CSS-like identifier token appearing inside string literals
 * of JS modules.
 * @param {string} html
 * @param {string[]} [jsSources] - JS source texts reachable from this HTML page
 * @returns {{ classes: Set<string>, ids: Set<string>, tags: Set<string>, hasJs: boolean }}
 */
function collectUsedTokens(html, jsSources = []) {
  const classes = new Set();
  const ids = new Set();
  const tags = new Set();

  for (const m of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b/g)) {
    tags.add(m[1].toLowerCase());
  }
  for (const m of html.matchAll(/\bclass="([^"]*)"/gi)) {
    for (const cls of m[1].split(/\s+/)) if (cls) classes.add(cls);
  }
  for (const m of html.matchAll(/\bid="([^"]*)"/gi)) {
    if (m[1]) ids.add(m[1]);
  }

  // Conservatively include every CSS-like identifier token found inside JS string/template literals.
  const stringLitRe = /"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|`(?:\\[^]|[^`\\])*`/g;
  for (const src of jsSources) {
    for (const m of src.matchAll(stringLitRe)) {
      const inner = m[0].slice(1, -1);
      for (const tok of inner.matchAll(/[a-zA-Z_-][a-zA-Z0-9_-]*/g)) {
        classes.add(tok[0]);
        ids.add(tok[0]);
      }
    }
  }

  return { classes, ids, tags, hasJs: jsSources.length > 0 };
}

/**
 * Removes unreferenced `--custom-property: …` declarations from a CSS string
 * iteratively until every remaining custom property is referenced by `var(--…)`.
 * @param {string} css
 * @returns {string}
 */
function pruneUnusedCssVars(css) {
  let current = css;
  for (let pass = 0; pass < 4; pass++) {
    const referenced = new Set();
    for (const m of current.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      referenced.add(m[1]);
    }
    const next = current.replace(
      /(?<=^|[{;])\s*(--[a-zA-Z0-9_-]+)\s*:[^;}]+;?/g,
      (full, name) => (referenced.has(name) ? full : ""),
    );
    if (next === current) break;
    current = next;
  }
  // Drop any rules that became empty after removing unused custom properties.
  return current.replace(/[^{}@]+\{\s*\}/g, "").replace(/@media[^{]+\{\s*\}/g, "");
}

/**
 * Tree-shakes CSS rules for a single HTML page, removing any selector whose
 * `.class`, `#id` (or tag on script-free pages) does not appear in `used`,
 * dropping empty `@media` blocks, unreferenced `@keyframes`, and unused `--vars`.
 * @param {string} css
 * @param {{ classes: Set<string>, ids: Set<string>, tags?: Set<string>, hasJs?: boolean }} used
 * @returns {string}
 */
function pruneCssForPage(css, used) {
  const clean = stripCssComments(css);
  const blocks = parseCssBlocks(clean);

  const keepSelector = (sel) => {
    const { classes, ids, tags } = selectorTokens(sel);
    if (!classes.every((c) => used.classes.has(c))) return false;
    if (!ids.every((id) => used.ids.has(id))) return false;
    if (!used.hasJs && used.tags && used.tags.size > 0) {
      if (!tags.every((t) => used.tags.has(t))) return false;
    }
    return true;
  };

  const pruneBlocks = (list) => {
    const kept = [];
    for (const block of list) {
      if (block.header.startsWith("@keyframes")) {
        kept.push(block);
      } else if (block.header.startsWith("@media") || block.header.startsWith("@supports")) {
        const inner = pruneBlocks(parseCssBlocks(block.body));
        if (inner.length > 0) {
          kept.push({ header: block.header, body: inner.map((b) => `${b.header}{${b.body}}`).join("") });
        }
      } else if (block.header.startsWith("@")) {
        kept.push(block);
      } else {
        const selectors = splitSelectorList(block.header).filter(keepSelector);
        if (selectors.length > 0) {
          kept.push({ header: selectors.join(","), body: block.body });
        }
      }
    }
    return kept;
  };

  const pruned = pruneBlocks(blocks);
  const nonKeyframesText = pruned
    .filter((b) => !b.header.startsWith("@keyframes"))
    .map((b) => b.body)
    .join(" ");

  const keptCss = pruned
    .filter((b) => {
      if (!b.header.startsWith("@keyframes")) return true;
      const name = b.header.replace(/^@keyframes\s+/, "").trim();
      return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(nonKeyframesText);
    })
    .map((b) => `${b.header}{${b.body}}`)
    .join("");

  return pruneUnusedCssVars(keptCss);
}

/**
 * Minifies CSS without third-party dependencies while preserving quoted strings,
 * `calc()` operator spacing, media-query keywords and descendant pseudo-selectors.
 * @param {string} css
 * @returns {string}
 */
function minifyCss(css) {
  const string = /("(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')/;
  return stripCssComments(css)
    .split(string)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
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
 * Safely minifies HTML while preserving `<script>`, `<style>`, `<pre>` and
 * `<textarea>` blocks byte-for-byte. Compacts `<svg>` completely, removes
 * redundant ` /` on HTML5 void tags, collapses multi-line opening tags, and
 * removes inter-tag newlines between block-level tags while preserving spaces
 * around inline elements (`<code>`, `<a>`, `<span>`, etc.).
 * @param {string} html
 * @returns {string}
 */
function minifyHtml(html) {
  const preserveRe =
    /(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<pre\b[^>]*>[\s\S]*?<\/pre>|<textarea\b[^>]*>[\s\S]*?<\/textarea>)/gi;
  const segments = html.split(preserveRe);

  return (
    segments
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg; // preserved verbatim
        const noComments = seg.replace(/<!--[\s\S]*?-->/g, "");
        const svgParts = noComments.split(/(<svg\b[\s\S]*?<\/svg>)/gi);
        return svgParts
          .map((part) => {
            if (/^<svg\b/i.test(part)) {
              return part
                .replace(/>\s+</g, "><")
                .replace(/\s+\/>/g, "/>")
                .replace(/[ \t]{2,}/g, " ")
                .trim();
            }
            // Collapse multi-line attributes inside HTML tags and drop ` /` on void tags.
            let out = part.replace(/<([a-zA-Z!][a-zA-Z0-9-]*)(\s[^>]*)?>/g, (full, tag, attrs = "") => {
              const collapsed = attrs.replace(/\s+/g, " ").replace(/\s+\/$/, "");
              const isVoid = HTML_VOID_TAGS.has(tag.toLowerCase());
              if (!collapsed) return `<${tag}>`;
              return isVoid ? `<${tag}${collapsed}>` : `<${tag}${collapsed.replace(/\s+\/$/, " /")}>`;
            });
            out = out
              .replace(/[ \t]*\n[ \t]*/g, "\n")
              .replace(/\n{2,}/g, "\n")
              .replace(/[ \t]{2,}/g, " ");
            // Strip newlines between adjacent tags when either side is a block-level tag.
            out = out.replace(
              /(<\/?([a-zA-Z!][a-zA-Z0-9-]*)\b[^>]*>)\n(?=<\/?([a-zA-Z!][a-zA-Z0-9-]*)\b[^>]*>)/g,
              (full, left, leftTag, rightTag) =>
                BLOCK_TAG_RE.test(leftTag) || BLOCK_TAG_RE.test(rightTag) ? left : full,
            );
            return out;
          })
          .join("");
      })
      .join("")
      .trim() + "\n"
  );
}

/**
 * Minifies JavaScript source by stripping comments, blank lines, redundant
 * indentation, and unnecessary horizontal whitespace & post-punctuation newlines
 * using a state-machine lexer that preserves strings, nested template literals,
 * regex literals, token boundaries and ASI-significant newlines.
 * @param {string} code
 * @returns {string}
 */
function minifyJs(code) {
  let out = "";
  let i = 0;
  const len = code.length;
  const templateBraceStack = [];
  let lastTokType = "start"; // 'start' | 'ident' | 'num' | 'str' | 'punct' | 'close'
  let lastTokText = "";
  let pendingSpace = false;
  let pendingNewline = false;

  const canStartRegex = () => {
    if (lastTokType === "start" || lastTokType === "punct") return true;
    if (lastTokType === "ident" && REGEX_PRECEDING_KEYWORDS.has(lastTokText)) return true;
    return false;
  };

  const isIdentStart = (ch) => /[a-zA-Z_$]/.test(ch);
  const isIdentPart = (ch) => /[a-zA-Z0-9_$]/.test(ch);
  const isWordChar = (ch) => /[a-zA-Z0-9_$]/.test(ch);
  const NO_ASI_AFTER = new Set([";", "{", "(", "[", ","]);

  const flushSep = (nextFirstChar) => {
    if (!out.length) {
      pendingSpace = false;
      pendingNewline = false;
      return;
    }
    const prevLast = out[out.length - 1];
    if (pendingNewline && !NO_ASI_AFTER.has(prevLast)) {
      out += "\n";
    } else if (pendingSpace || pendingNewline) {
      const mustSeparate =
        (isWordChar(prevLast) && isWordChar(nextFirstChar)) ||
        (prevLast === "+" && nextFirstChar === "+") ||
        (prevLast === "-" && nextFirstChar === "-") ||
        (prevLast === "/" && (nextFirstChar === "/" || nextFirstChar === "*"));
      if (mustSeparate) out += " ";
    }
    pendingSpace = false;
    pendingNewline = false;
  };

  const scanTemplateChunk = () => {
    while (i < len) {
      const ch = code[i];
      out += ch;
      i++;
      if (ch === "\\" && i < len) {
        out += code[i++];
        continue;
      }
      if (ch === "`") {
        lastTokType = "str";
        lastTokText = "`";
        return;
      }
      if (ch === "$" && code[i] === "{") {
        out += code[i++];
        templateBraceStack.push(0);
        lastTokType = "punct";
        lastTokText = "${";
        return;
      }
    }
  };

  while (i < len) {
    const ch = code[i];

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && code[i + 1] === "\n") i++;
      i++;
      pendingNewline = true;
      continue;
    }

    if (ch === " " || ch === "\t") {
      while (i < len && (code[i] === " " || code[i] === "\t")) i++;
      pendingSpace = true;
      continue;
    }

    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") i++;
      continue;
    }

    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      let hadNewline = false;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n" || code[i] === "\r") hadNewline = true;
        i++;
      }
      i += 2;
      if (hadNewline) pendingNewline = true;
      else pendingSpace = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      flushSep(ch);
      const quote = ch;
      out += code[i++];
      while (i < len) {
        const c = code[i++];
        out += c;
        if (c === "\\" && i < len) out += code[i++];
        else if (c === quote) break;
      }
      lastTokType = "str";
      lastTokText = quote;
      continue;
    }

    if (ch === "`") {
      flushSep(ch);
      out += code[i++];
      scanTemplateChunk();
      continue;
    }

    if (ch === "/" && canStartRegex()) {
      flushSep(ch);
      out += code[i++];
      let inClass = false;
      while (i < len) {
        const c = code[i++];
        out += c;
        if (c === "\\" && i < len) out += code[i++];
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          while (i < len && /[a-z]/i.test(code[i])) out += code[i++];
          break;
        }
      }
      lastTokType = "str";
      lastTokText = "/";
      continue;
    }

    if (ch === "{" && templateBraceStack.length > 0) {
      flushSep(ch);
      templateBraceStack[templateBraceStack.length - 1]++;
      out += code[i++];
      lastTokType = "punct";
      lastTokText = "{";
      continue;
    }
    if (ch === "}" && templateBraceStack.length > 0) {
      flushSep(ch);
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        out += code[i++];
        scanTemplateChunk();
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1]--;
      out += code[i++];
      lastTokType = "punct";
      lastTokText = "}";
      continue;
    }

    if (isIdentStart(ch)) {
      flushSep(ch);
      const start = i++;
      while (i < len && isIdentPart(code[i])) i++;
      const word = code.slice(start, i);
      out += word;
      lastTokType = "ident";
      lastTokText = word;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(code[i + 1] ?? ""))) {
      flushSep(ch);
      const start = i++;
      while (i < len && /[0-9a-fA-FxXoObBn._eE]/.test(code[i])) {
        if ((code[i] === "e" || code[i] === "E") && (code[i + 1] === "+" || code[i + 1] === "-")) {
          i += 2;
        } else {
          i++;
        }
      }
      out += code.slice(start, i);
      lastTokType = "num";
      lastTokText = "";
      continue;
    }

    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      flushSep(ch);
      out += code.slice(i, i + 2);
      i += 2;
      lastTokType = "close";
      lastTokText = ch + ch;
      continue;
    }

    flushSep(ch);
    out += code[i++];
    if (ch === ")" || ch === "]") {
      lastTokType = "close";
      lastTokText = ch;
    } else {
      lastTokType = "punct";
      lastTokText = ch;
    }
  }

  return `${out.trim()}\n`;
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
 * Builds the production `_headers` file by injecting inline `<style>` SHA-256
 * hashes into `style-src`, replacing any minified JSON-LD `script-src` hashes,
 * and appending per-route `Cache-Control` rules.
 * @param {string} sourceHeaders - source `_headers` text
 * @param {{ styleHashes: string[], scriptHashReplacements?: Map<string, string>, cachedHtmlRoutes: string[], htmlCacheControl: string, cachedStaticRoutes: string[] }} opts
 * @returns {string}
 */
function buildProductionHeaders(
  sourceHeaders,
  { styleHashes, scriptHashReplacements = new Map(), cachedHtmlRoutes, htmlCacheControl, cachedStaticRoutes },
) {
  const uniqueStyleHashes = [...new Set(styleHashes)];
  const styleTokens = uniqueStyleHashes.map((h) => `'sha256-${h}'`).join(" ");
  let updated = sourceHeaders.replace(/\bstyle-src\s+'self'/, `style-src 'self' ${styleTokens}`);
  if (updated === sourceHeaders) {
    throw new Error("Could not find `style-src 'self'` in _headers to inject inline style hash");
  }

  for (const [oldHash, newHash] of scriptHashReplacements) {
    const before = updated;
    updated = updated.replace(`'sha256-${oldHash}'`, `'sha256-${newHash}'`);
    if (updated === before) {
      throw new Error(`Could not find script-src hash 'sha256-${oldHash}' in _headers`);
    }
  }

  const blocks = [updated.trimEnd()];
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
 * Computes a deterministic short content hash for a map of minified JS module texts.
 * @param {Map<string, string>} minifiedModules - map of web-relative path → minified JS source
 * @returns {string|null} 8-char hex hash, or null when empty
 */
function hashModules(minifiedModules) {
  if (minifiedModules.size === 0) return null;
  const hasher = crypto.createHash("sha256");
  for (const rel of [...minifiedModules.keys()].sort()) {
    hasher.update(`\0${rel}\0`);
    hasher.update(minifiedModules.get(rel), "utf8");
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

  const sharedCssRaw = fs.readFileSync(path.join(ROOT, "shared/style.css"), "utf8");
  const siteCssRaw = splitCssForSite(sharedCssRaw, cfg.cssSlice);

  // Collect & minify all browser-reachable JS modules.
  const modulePaths = cfg.entryJs
    ? collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs })
    : new Map();
  const eagerModules = cfg.entryJs
    ? [...collectImportedModules(cfg.entryJs, { webDirAbs, sharedSrcAbs }, { staticOnly: true }).keys()]
    : [];

  const minifiedModules = new Map();
  const allJsSources = [];
  for (const [rel, srcAbs] of modulePaths) {
    const raw = fs.readFileSync(srcAbs, "utf8");
    const min = minifyJs(raw);
    minifiedModules.set(rel, min);
    allJsSources.push(min);
  }

  const jsHash = hashModules(minifiedModules);
  const jsPrefix = jsHash ? `v/js-${jsHash}` : null;

  for (const [rel, minJs] of minifiedModules) {
    const destRel = `${jsPrefix}/${rel}`;
    writeText(path.join(outDir, destRel), minJs);
    written.push(destRel);
  }

  // Prune 404.html's external stylesheet specifically to what 404.html uses.
  const notFoundSrc = path.join(webDirAbs, "404.html");
  const notFoundHtmlRaw = fs.existsSync(notFoundSrc) ? fs.readFileSync(notFoundSrc, "utf8") : "";
  const externalCss = minifyCss(
    notFoundHtmlRaw ? pruneCssForPage(siteCssRaw, collectUsedTokens(notFoundHtmlRaw)) : siteCssRaw,
  );
  const cssHash = crypto.createHash("sha256").update(externalCss, "utf8").digest("hex").slice(0, 8);
  const versionedCssRel = `v/css-${cssHash}/style.css`;
  writeText(path.join(outDir, versionedCssRel), externalCss);
  written.push(versionedCssRel);

  const styleHashes = [];
  const scriptHashReplacements = new Map();

  // Emit public HTML pages with per-page pruned inlined CSS, minified JSON-LD, modulepreload & HTML minification.
  for (const htmlFile of cfg.htmlPages) {
    const srcAbs = path.join(webDirAbs, htmlFile);
    if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) continue;

    let html = fs.readFileSync(srcAbs, "utf8");

    // Minify inline JSON-LD and record CSP script-src hash update.
    html = html.replace(
      /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/,
      (_, open, body, close) => {
        const minJson = JSON.stringify(JSON.parse(body));
        const oldHash = sha256Base64(body);
        const newHash = sha256Base64(minJson);
        if (oldHash !== newHash) scriptHashReplacements.set(oldHash, newHash);
        return `${open}${minJson}${close}`;
      },
    );

    const cssLinkRe = /<link\s+rel="stylesheet"\s+href="\/?style\.css"\s*\/?>/;
    if (!cssLinkRe.test(html)) {
      throw new Error(`Expected stylesheet link in ${siteName}/${htmlFile}`);
    }
    if (cfg.inlineCssPages.has(htmlFile)) {
      const used = collectUsedTokens(html, htmlFile === "index.html" ? allJsSources : []);
      const pageCss = minifyCss(pruneCssForPage(siteCssRaw, used));
      styleHashes.push(sha256Base64(pageCss));
      html = html.replace(cssLinkRe, `<style>${pageCss}</style>`);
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

  // Build production _headers with inline style/JSON-LD CSP hashes and per-route caching rules.
  const headersSrc = fs.readFileSync(path.join(webDirAbs, "_headers"), "utf8");
  const prodHeaders = buildProductionHeaders(headersSrc, {
    styleHashes,
    scriptHashReplacements,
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
  pruneCssForPage,
  collectUsedTokens,
  minifyCss,
  minifyHtml,
  minifyJs,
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
