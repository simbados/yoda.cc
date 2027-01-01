#!/usr/bin/env node
/**
 * depsview — CLI entry point.
 *
 * Supports Python, npm, Go, and Rust projects. Auto-detects every ecosystem
 * present in the project directory or GitHub URL and renders one section per
 * ecosystem (npm → python → go → rust). Pass `--npm`, `--python`, `--go`,
 * and/or `--rust` to filter.
 *
 * Usage:
 *   node src/main.js <path-or-github-url> [--npm] [--python] [--go] [--rust]
 *                    [--json] [--debug] [--include-tests] [--download-stats|--ds]
 *                    [--yes|-y] [--no-cache]
 *                    [--deps-dev] [--report[=<file>]]
 *   node src/main.js --package|-p <name> --npm|--python|--go|--rust
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { ECOSYSTEM_ORDER, detectEcosystems } from "./ecosystems.js";
import { orchestrate } from "./orchestrator.js";
import { print, printError } from "./output/terminal.js";
import { formatMulti, formatJson, printNonStandardSources } from "./output/formatter.js";
import { generateReport } from "./output/reportGenerator.js";
import { countUnchecked, packagesForDepsDev, fetchDepsDevFindings } from "./depsdev/client.js";
import { cleanLine, cleanStrings } from "./util/text.js";
import { setDebug } from "./util/debugging.js";
import { setResponseStore } from "./util/http.js";
import { getCacheDir, openResponseCache } from "./responseCache.js";
import { isGithubUrl, parseGithubUrl } from "./github/url.js";
import { listDirectory, rememberListings } from "./github/client.js";
import { parsePackageInput } from "./packageInput.js";

/**
 * Parses CLI arguments from process.argv.
 *
 * Ecosystem flags (`--npm`, `--python`, `--go`, `--rust`) act as filters: any combination
 * restricts the run to those ecosystems. With no flags, every ecosystem detected
 * at the project root is included.
 *
 * `--package <name>` / `-p <name>` bypasses file detection entirely and resolves
 * a single package by name. Requires exactly one ecosystem flag.
 *
 * `--deps-dev` opts in to deps.dev findings (malicious / pulled / vulnerable / …),
 * which sends package names and versions to api.deps.dev.
 *
 * `--no-cache` asks the registries again instead of reusing answers of earlier runs.
 *
 * `--yes` / `-y` answers privacy questions with yes, for scripts and CI.
 *
 * @returns {{
 *   projectPath: string|null,
 *   packageName: string|null,
 *   json: boolean,
 *   debug: boolean,
 *   includeTests: boolean,
 *   downloadStats: boolean,
 *   requestedEcosystems: Set<'npm'|'python'|'go'|'rust'>,
 *   depsDev: boolean,
 *   reportPath: string|null,
 *   yes: boolean,
 *   useCache: boolean,
 * }}
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const has = (...flags) => flags.some((flag) => args.includes(flag));
  const requestedEcosystems = new Set(ECOSYSTEM_ORDER.filter((eco) => has(`--${eco}`)));

  // --package <name> or -p <name> or --package=<name> or -p=<name>
  let packageName = null;
  const pkgEqArg = args.find((a) => /^(--package|-p)=/.test(a));
  if (pkgEqArg) {
    packageName = pkgEqArg.slice(pkgEqArg.indexOf("=") + 1);
  } else {
    const pkgFlagIdx = args.findIndex((a) => a === "--package" || a === "-p");
    if (pkgFlagIdx !== -1) packageName = args[pkgFlagIdx + 1] ?? null;
  }

  // Collect positional args, skipping all flags and the value consumed by -p/--package.
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-p" || a === "--package") {
      i++;
      continue;
    } // skip flag + value
    if (a.startsWith("-")) continue; // skip all other flags
    positional.push(a);
  }

  // --report              → write to depsview-report.html
  // --report=custom.html  → write to custom.html
  const reportArg = args.find((a) => a === "--report" || a.startsWith("--report="));
  const reportPath =
    reportArg === undefined
      ? null
      : reportArg === "--report"
        ? "depsview-report.html"
        : reportArg.slice("--report=".length);

  if (!packageName && positional.length === 0) {
    printError(
      "Usage: depsview <path-to-project|github-url> [--npm] [--python] [--go] [--rust] [--json] [--debug] [--include-tests] [--yes]",
    );
    printError(
      "       [--download-stats|--ds] [--deps-dev] [--report[=<file>]] [--no-cache]",
    );
    printError("       depsview --package|-p <name> --npm|--python|--go|--rust");
    printError("");
    printError(
      "Ecosystem flags act as filters; with none, every detected ecosystem is included.",
    );
    printError(
      "--package / -p: resolve a single package by name (requires exactly one ecosystem flag).",
    );
    printError("  npm examples:    eslint   eslint@8   @babel/core@7");
    printError("  python examples: requests   requests>=2.0   requests==2.31.0");
    printError("  go examples:     github.com/gin-gonic/gin   github.com/gin-gonic/gin@v1.9.1");
    printError("  rust examples:   serde   tokio@1   clap@^4.5");
    process.exit(1);
  }

  return {
    projectPath: positional[0] ?? null,
    packageName,
    json: has("--json"),
    yes: has("--yes", "-y"),
    useCache: !has("--no-cache"),
    debug: has("--debug"),
    includeTests: has("--include-tests"),
    downloadStats: has("--download-stats", "--ds"),
    requestedEcosystems,
    depsDev: has("--deps-dev"),
    reportPath,
  };
}

/**
 * Resolves the set of ecosystems to actually run for this invocation.
 * If the user passed ecosystem flags, those win (intersected with what's
 * sensible). Otherwise, fall back to detection. When detection finds nothing
 * we still try Python so that HA-style nested manifest.json files (which can
 * only be discovered via the depth-2 GitHub traversal) get a chance.
 *
 * @param {Set<'npm'|'python'|'go'|'rust'>} requested
 * @param {Set<'npm'|'python'|'go'|'rust'>} detected
 * @returns {Set<'npm'|'python'|'go'|'rust'>}
 */
function resolveEcosystems(requested, detected) {
  if (requested.size > 0) return requested;
  if (detected.size > 0) return detected;
  return new Set(["python"]);
}

/**
 * Prints a ⚠ warning to stderr and asks the user to confirm before proceeding.
 * When stdin is not a TTY (CI, piped output) the warning is still printed but
 * execution is aborted — the user must re-run interactively or with --yes.
 * @param {string} warning
 * @param {boolean} yes - true when the user already agreed with --yes
 * @returns {Promise<boolean>} true = continue, false = abort
 */
async function confirmWarning(warning, yes) {
  printError(`\n⚠  WARNING\n${cleanLine(warning)}\n`);
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    printError(
      "Non-interactive session detected — aborting. Re-run in a terminal to confirm, or pass --yes to continue without asking.\n",
    );
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question("Continue anyway? [y/N] ", (answer) => {
      resolve(/^y(es)?$/i.test(answer.trim()));
      rl.close();
    });
    // Ctrl+C and Ctrl+D close the question without an answer.
    rl.on("close", () => resolve(false));
  });
}

/**
 * Waits until everything written to a stream has been passed on, because pipes are slow.
 * @param {NodeJS.WriteStream} stream
 * @returns {Promise<void>}
 */
function flushStream(stream) {
  return new Promise((resolve) => {
    // The reader may have closed the pipe, for example `head`.
    stream.once("error", resolve);
    stream.write("", () => resolve());
  });
}

/**
 * Main entry point.
 * @returns {Promise<void>}
 */
async function main() {
  const {
    projectPath,
    packageName,
    json,
    debug,
    includeTests,
    downloadStats,
    requestedEcosystems,
    depsDev,
    reportPath,
    yes,
    useCache,
  } = parseArgs();
  if (debug) setDebug(true);
  const cache = useCache ? openResponseCache(getCacheDir()) : null;
  setResponseStore(cache);
  rememberListings(true);

  // ── Package-search mode ───────────────────────────────────────────────────
  let ctx;
  let ecosystems;

  if (packageName) {
    if (requestedEcosystems.size !== 1) {
      printError(
        "Error: --package / -p requires exactly one ecosystem flag (--npm, --python, --go, or --rust).",
      );
      process.exit(1);
    }
    const ecosystem = [...requestedEcosystems][0];
    const packageDep = parsePackageInput(packageName, ecosystem);
    ctx = { isPackage: true, packageDep };
    ecosystems = requestedEcosystems;

    if (!json) print(`Resolving ${ecosystem} package: ${cleanLine(packageDep.name)}…\n`);

    // ── Normal path (local dir or GitHub URL) ─────────────────────────────────
  } else {
    const isGithub = isGithubUrl(projectPath);
    const githubRef = isGithub ? parseGithubUrl(projectPath) : null;
    const absolutePath = isGithub ? null : path.resolve(projectPath);

    let detected;
    if (isGithub) {
      const listing = await listDirectory(
        githubRef.owner,
        githubRef.repo,
        githubRef.subpath,
        githubRef.ref,
      );
      detected = detectEcosystems((file) => (listing ?? []).some((entry) => entry.name === file));
    } else {
      detected = detectEcosystems((file) => fs.existsSync(path.join(absolutePath, file)));
    }

    ecosystems = resolveEcosystems(requestedEcosystems, detected);
    ctx = { isGithub, githubRef, absolutePath };

    if (!json) {
      const list = [...ecosystems].join(", ") || "(none)";
      print(`Resolving ecosystems: ${list}…\n`);
    }
  }

  // Other ecosystems keep running during a question; their progress waits for the answer.
  let heldLines = null;
  const showProgress = (msg) => {
    if (heldLines) heldLines.push(msg);
    else printError(`${msg.startsWith("\n") ? "\n" : ""}${cleanLine(msg.replace(/^\n/, ""))}`);
  };
  const askBeforeLookup = async (warning) => {
    heldLines = [];
    const isConfirmed = await confirmWarning(warning, yes);
    const lines = heldLines;
    heldLines = null;
    lines.forEach(showProgress);
    return isConfirmed;
  };

  // ── Orchestrate parse + resolve in parallel ───────────────────────────────
  const sections = cleanStrings(await orchestrate(ctx, {
    ecosystems,
    includeTests,
    downloadStats,
    onProgress: json ? undefined : showProgress,
    onWarning: askBeforeLookup,
  }));

  // ── Surface per-ecosystem failures to stderr ──────────────────────────────
  for (const ecosystem of ECOSYSTEM_ORDER) {
    const section = sections.get(ecosystem);
    if (!section) continue;
    // A cancelled check must not look like a passed one to a script.
    if (section.aborted) process.exitCode = 1;
    if (section.error) {
      printError(`[${ecosystem}] ${section.aborted ? "not checked" : "failed"}: ${section.error}`);
    }
  }
  if ([...sections.values()].every((s) => !s.results?.size)) {
    printError("No dependencies resolved in any ecosystem.");
    for (const { note, dangerousDeps, privatePkgs } of sections.values()) {
      if (note) printError(`[note] ${note}`);
      printNonStandardSources(dangerousDeps ?? [], privatePkgs ?? [], json ? printError : undefined);
    }
    const isIncomplete = (s) => s.error || s.dangerousDeps?.length || s.privatePkgs?.length;
    if (json && [...sections.values()].some(isIncomplete)) formatJson(sections);
    if (reportPath) printError("No report was written.");
    process.exit();
  }

  if (!json) printError();

  // ── Single deps.dev findings call across all ecosystems (opt-in) ──────────
  let depsDevFindings = null;
  if (depsDev) {
    if (!json) printError("Checking packages against deps.dev…");
    const packages = packagesForDepsDev(sections.values());
    depsDevFindings = await fetchDepsDevFindings(packages);
    const unchecked = countUnchecked(packages, depsDevFindings);
    if (unchecked > 0) {
      printError(
        `[warn] deps.dev lookup failed for ${unchecked} of ${packages.length} packages. They were not checked for known problems.`,
      );
    }
    if (!json) printError();
  }

  // ── Output ────────────────────────────────────────────────────────────────
  const outputOpts = { downloadStats, depsDevFindings };

  if (json) {
    // The other output formats show notes and unchecked packages themselves.
    for (const [ecosystem, { note, dangerousDeps = [], privatePkgs = [] }] of sections) {
      if (note) printError(`[note] ${ecosystem}: ${note}`);
      printNonStandardSources(dangerousDeps, privatePkgs, printError);
    }
    formatJson(sections, outputOpts);
  } else {
    formatMulti(sections, outputOpts);
  }

  if (reportPath) {
    const html = generateReport(sections, outputOpts);
    const resolvedReport = path.resolve(reportPath);
    fs.writeFileSync(resolvedReport, html, "utf8");
    printError(`Report written to ${cleanLine(resolvedReport)}`);
  }
  await cache?.close();
  // Packages requested ahead may turn out not to be needed. Nobody should wait for them.
  await Promise.all([process.stdout, process.stderr].map(flushStream));
  process.exit();
}

main().catch((err) => {
  printError(`Error: ${cleanLine(err?.message ?? err)}`);
  process.exit(1);
});
