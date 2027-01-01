/**
 * Checks that nothing the command line prints can control the terminal or reorder text.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cleanLine, cleanStrings } from "../src/util/text.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Clears the screen, colours text, sets the title, starts a new line and reverses the text. */
const EVIL = "\u001b[2J\u001b[32m\u001b]0;title\u0007\r\n[32mfake\u202e\u2066\u009b\u200b\u00ad\u3164\u{e0100}";
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2066-\u2069\u3164]|\udb40/;

describe("command line output", () => {
  const folders = [];
  afterEach(() => folders.splice(0).forEach((folder) => fs.rmSync(folder, { recursive: true })));

  /** Runs the CLI on the given files. All servers answer with 500 and an unsafe text. */
  const run = (files, args = [], target = null) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "depsview-safe-"));
    folders.push(folder);
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, file), text);
    const preload = `globalThis.fetch = async (url) => {
      if (/deps\\.dev/.test(url)) return new Response("{}", { status: 404 });
      throw Object.assign(new Error(${JSON.stringify(EVIL)}), { name: "Evil" });
    };
    globalThis.setTimeout = ((original) => (run, ms, ...rest) => original(run, Math.min(ms, 1), ...rest))(setTimeout);`;
    return spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, "src/main.js", target ?? folder, "--no-cache", ...args],
      { cwd: ROOT, encoding: "utf8", timeout: 15000 },
    );
  };
  const isSafe = ({ stdout, stderr }) => {
    for (const text of [stdout, stderr]) assert.ok(!UNSAFE.test(text), JSON.stringify(text));
    assert.ok(!/^\[32mfake/m.test(stdout + stderr), "no line of its own");
  };

  const resolved = (name) => `https://registry.npmjs.org/${name}/-/x-1.0.0.tgz`;
  const files = {
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/a": { version: "1.0.0", resolved: resolved("a") },
        "node_modules/b": { version: `1.0.0${EVIL}`, resolved: resolved("b") },
        [`node_modules/c${EVIL}`]: { version: "1.0.0", resolved: `https://corp.invalid/${EVIL}` },
        [`node_modules/d${EVIL}`]: { version: "1.0.0", resolved: resolved(`other${encodeURIComponent(EVIL)}`) },
        [`node_modules/e${EVIL}`]: { version: "1.0.0", resolved: `git+ssh://corp.invalid/${EVIL}` },
      },
    }),
    "Cargo.toml": `[dependencies]\nf = { git = "https://corp.invalid/\u001b[2J\u202e" }\n`,
  };

  for (const args of [[], ["--json"], ["--debug"], ["--deps-dev"]]) {
    it(`is safe with ${args[0] ?? "a table"}`, () => {
      const result = run(files, args);
      assert.match(result.stdout + result.stderr, /fake/);
      isSafe(result);
      if (args[0] === "--json") JSON.parse(result.stdout);
    });
  }

  it("is safe for questions, damaged files and wrong arguments", () => {
    isSafe(run({ "pnpm-lock.yaml": `lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: x}\n` }));
    isSafe(run({ "pyproject.toml": `a = "\u001b[2J\u202e` }));
    isSafe(run({}, [], `/nowhere/${EVIL}`));
    isSafe(run({}, ["--npm"], `https://github.com/o/${EVIL}`));
    isSafe(run({}, ["--npm", "--package", `x${EVIL}`]));
  });

  it("names swapped packages first", () => {
    const { stdout } = run({
      "package-lock.json": JSON.stringify({
        lockfileVersion: 3,
        packages: { "": {}, "node_modules/tool": { version: "1.0.0", resolved: "https://registry.npmjs.org/other/-/other-1.0.0.tgz" } },
      }),
    });
    assert.match(stdout, /SWAPPED PACKAGES[^\n]*\n {4}tool {2}https:\S+ {2}\[address belongs to another package: other\]/);
  });

  it("goes through terminal.js only", () => {
    const allowed = new Set(["output/terminal.js", "util/debugging.js"]);
    const files = fs.readdirSync(path.join(ROOT, "src"), { recursive: true }).filter((file) => file.endsWith(".js") && !allowed.has(file));
    for (const file of files) {
      const text = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      assert.doesNotMatch(text, /console\.\w+\(|std(?:out|err)\.write\(/, file);
    }
  });
});

describe("cleaning results", () => {
  it("replaces unsafe characters and keeps spacing", () => {
    assert.equal(cleanLine("  a\u001b[2J  b\u202e\u{e0041}é 日本"), "  a [2J  b  é 日本");
  });

  it("replaces characters that are not visible", () => {
    const hidden = [0xad, 0x34f, 0x115f, 0x180e, 0x200b, 0x2060, 0x2800, 0x3164, 0xfe0f, 0xffa0, 0xfff9, 0xe0001, 0xe0100, 0xe0400, 0x1d173, 0x1bca0, 0x13430];
    for (const code of hidden) assert.equal(cleanLine(`a${String.fromCodePoint(code)}b`).replace(/ +/, " "), "a b", code.toString(16));
  });

  it("reaches texts in lists, maps, sets and objects without changing the original", () => {
    const original = new Map([["k\u0007", { list: ["a\u0007"], set: new Set(["b\u0007"]), count: 1, none: null }]]);
    assert.deepEqual(cleanStrings(original), new Map([["k\u0007", { list: ["a "], set: new Set(["b "]), count: 1, none: null }]]));
    assert.equal(original.get("k\u0007").list[0], "a\u0007");
  });
});
