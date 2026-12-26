/**
 * Pure string parsers for Go dependency files.
 * No filesystem or network access — safe to use in browser environments too.
 */

/**
 * Lowercases a Go module path for use as a Map key.
 * Go module paths are case-sensitive, but lowercase comparison is sufficient
 * for deduplication and result lookup since the proxy handles canonical encoding.
 * @param {string} name
 * @returns {string}
 */
export function normalizeGoModulePath(name) {
  return name.toLowerCase();
}

/**
 * Parses a go.sum file into a deduplicated list of module + version pairs.
 *
 * Each module version in go.sum appears as up to two lines:
 *   <module> <version> <hash>          — hash of the module zip (kept)
 *   <module> <version>/go.mod <hash>   — hash of just the go.mod file (skipped)
 *
 * Only the zip-hash entries correspond to modules actually present in the build;
 * the `/go.mod`-suffixed entries can include modules referenced only via
 * lazy-loading go.mod traversal that never made it into the final build graph.
 *
 * @param {string} content
 * @returns {Array<{ name: string, version: string }>}
 */
export function parseGoSum(content) {
  const seen = new Set();
  const deps = [];

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;

    const [name, versionField] = parts;
    if (versionField.endsWith("/go.mod")) continue;

    const key = `${name}@${versionField}`;
    if (seen.has(key)) continue;
    seen.add(key);

    deps.push({ name, version: versionField });
  }

  return deps;
}

/**
 * Removes the double quotes around a go.mod word.
 * @param {string} s
 * @returns {string}
 */
function unquote(s) {
  return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
}

/**
 * Parses `replace` directives from a go.mod file.
 *
 * Local-path replacements (`=> ./path` or `=> ../path`) are returned as
 * `dangerousDeps` because they substitute a module with a local directory —
 * acceptable in development, but a red flag in production or third-party code.
 *
 * Fork/alias replacements (`=> other/module version`) redirect one module path
 * to another published module; these are common and intentional, so they are
 * returned separately as `redirectDeps` for informational display only.
 *
 * @param {string} content - raw go.mod file content
 * @returns {{
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>,
 *   redirectDeps:  Array<{ name: string, replacement: string }>
 * }}
 */
export function parseGoModReplaces(content) {
  const dangerousDeps = [];
  const redirectDeps = [];
  let inReplaceBlock = false;

  const parseLine = (line) => {
    // go.mod replace syntax: module [version] => replacement [version]
    // replacement can be a local path (./... or ../...) or another module path
    const m = line.match(/^(\S+)(?:\s+\S+)?\s+=>\s+(\S+)(?:\s+\S+)?$/);
    if (!m) return;
    const original = unquote(m[1]);
    const replacement = unquote(m[2]);
    if (/^\.\.?[/\\]/.test(replacement)) {
      dangerousDeps.push({
        name: original,
        spec: `${original} => ${replacement}`,
        reason: "local path replace",
      });
    } else {
      redirectDeps.push({ name: original, replacement });
    }
  };

  for (const rawLine of content.split("\n")) {
    const commentIdx = rawLine.indexOf("//");
    const line = (commentIdx !== -1 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;

    if (inReplaceBlock) {
      if (line === ")") {
        inReplaceBlock = false;
        continue;
      }
      parseLine(line);
      continue;
    }

    if (/^replace\s*\(/.test(line)) {
      inReplaceBlock = true;
      continue;
    }
    if (/^replace\s+\S/.test(line)) parseLine(line.replace(/^replace\s+/, ""));
  }

  return { dangerousDeps, redirectDeps };
}

/** Longer import paths in a `tool` directive are ignored. */
const MAX_TOOL_PATH_LENGTH = 1000;

/**
 * Finds the modules that provide the tools of a go.mod. Go marks them `// indirect`
 * although the project asks for them itself.
 * @param {string} content - raw go.mod file content
 * @param {Set<string>} moduleNames - required modules
 * @returns {Set<string>} module names
 */
function findToolModules(content, moduleNames) {
  const ownName = unquote(content.match(/^[ \t]*module[ \t]+(\S+)/m)?.[1] ?? "");
  const found = new Set();
  let inToolBlock = false;
  for (const rawLine of content.split("\n")) {
    const [first, second] = rawLine.split("//", 1)[0].trim().split(/\s+/, 2);
    let toolPath = null;
    if (inToolBlock) {
      if (first === ")") inToolBlock = false;
      else toolPath = first;
    } else if (first === "tool(" || (first === "tool" && second === "(")) inToolBlock = true;
    else if (first === "tool") toolPath = second;
    if (!toolPath || toolPath.length > MAX_TOOL_PATH_LENGTH) continue;

    // Tools of the project itself belong to no required module.
    let name = unquote(toolPath);
    while (name && name !== ownName && !moduleNames.has(name))
      name = name.slice(0, Math.max(0, name.lastIndexOf("/")));
    if (name && name !== ownName) found.add(name);
  }
  return found;
}

/**
 * Lists the modules a project uses according to its go.mod, after `replace` directives
 * that point to another version or module. Replacements by a local folder are ignored.
 * @param {string} content - raw go.mod file content
 * @returns {Array<{ name: string, version: string, indirect: boolean }>}
 */
export function parseUsedModules(content) {
  const replacements = new Map();
  let inReplaceBlock = false;
  for (const rawLine of content.split("\n")) {
    const words = rawLine.split("//", 1)[0].trim().split(/\s+/);
    if (/^replace(\($|$)/.test(words[0]) && (words[0] !== "replace" || words[1] === "(")) {
      inReplaceBlock = true;
      continue;
    }
    if (words[0] === ")") inReplaceBlock = false;
    if (!inReplaceBlock && words[0] !== "replace") continue;
    const parts = (inReplaceBlock ? words : words.slice(1)).map(unquote);
    const arrow = parts.indexOf("=>");
    const [name, version] = parts.slice(arrow + 1);
    if (arrow > 0 && version) replacements.set(parts.slice(0, arrow).join(" "), { name, version });
  }
  return parseGoMod(content).map((dep) => ({
    ...dep,
    ...(replacements.get(`${dep.name} ${dep.version}`) ?? replacements.get(dep.name)),
  }));
}

/**
 * Parses a go.mod file into a list of required module dependencies.
 *
 * Handles both block-form (`require ( ... )`) and single-line (`require x v1`)
 * directives. Lines marked with `// indirect` are flagged on the returned entry
 * so the caller can distinguish direct deps from those managed by the Go toolchain;
 * modules named by a `tool` directive count as direct.
 * Skips module, go, toolchain, replace, exclude, and retract directives.
 *
 * @param {string} content
 * @returns {Array<{ name: string, version: string, indirect: boolean }>}
 */
export function parseGoMod(content) {
  const deps = [];
  let inRequireBlock = false;

  for (const rawLine of content.split("\n")) {
    // Detect indirect annotation before stripping comments
    const commentIdx = rawLine.indexOf("//");
    const isIndirect = commentIdx !== -1 && /\bindirect\b/.test(rawLine.slice(commentIdx));
    const line = (commentIdx !== -1 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;

    if (inRequireBlock) {
      if (line === ")") {
        inRequireBlock = false;
        continue;
      }
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        deps.push({ name: unquote(parts[0]), version: unquote(parts[1]), indirect: isIndirect });
      }
      continue;
    }

    if (/^require\s*\(/.test(line)) {
      inRequireBlock = true;
      continue;
    }

    if (/^require\s+\S/.test(line)) {
      const rest = line.replace(/^require\s+/, "");
      const parts = rest.split(/\s+/);
      if (parts.length >= 2) {
        deps.push({ name: unquote(parts[0]), version: unquote(parts[1]), indirect: isIndirect });
      }
    }
  }

  const tools = findToolModules(content, new Set(deps.map((dep) => dep.name)));
  return deps.map((dep) => (tools.has(dep.name) ? { ...dep, indirect: false } : dep));
}

/**
 * Extracts the Go version from a go.mod file's `go` directive.
 * @param {string} content - raw go.mod file content
 * @returns {{ major: number, minor: number }|null} null when there is no directive
 */
function parseGoDirective(content) {
  const m = content.match(/^[ \t]*go[ \t]+(\d+)\.(\d+)/m);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/**
 * Returns true when a go.mod lists every module needed to build its packages.
 * The Go toolchain records all indirect requirements from Go 1.17 onwards;
 * older files, and files without a `go` directive, may omit some.
 * @param {string} content - raw go.mod file content
 * @returns {boolean}
 */
export function listsAllRequirements(content) {
  const version = parseGoDirective(content);
  if (!version) return false;
  return version.major > 1 || (version.major === 1 && version.minor >= 17);
}

/**
 * Builds the note shown when a go.mod may not list every indirect dependency.
 * @param {string} content - raw go.mod file content
 * @returns {string|null} null when the file is known to be complete
 */
export function getGoModNote(content) {
  if (listsAllRequirements(content)) return null;
  const version = parseGoDirective(content);
  return version
    ? `This go.mod targets Go ${version.major}.${version.minor}. Before Go 1.17, go.mod does not list every indirect dependency, so this list may be incomplete.`
    : "No Go version found in this go.mod content, so this list may not include every indirect dependency.";
}
