/** Tests for src/util/toml.js. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseToml } from "../../src/util/toml.js";

/** Turns tables without a prototype into plain objects for comparison. */
const plain = (value) => JSON.parse(JSON.stringify(value));

describe("parseToml", () => {
  it("reads tables, dotted keys and arrays of tables", () => {
    const text = 'a.b = "1"\r\n[t."x.y"] # comment\nc = true\n[[p]]\nn = 1\n[p.q]\nm = 2\n[[p]]\nn = 3';
    assert.deepEqual(plain(parseToml(text)), {
      a: { b: "1" },
      t: { "x.y": { c: true } },
      p: [{ n: "1", q: { m: "2" } }, { n: "3" }],
    });
  });

  it("reads all string kinds", () => {
    const text = `a = "q\\"\\u00e9\\n"\nb = 'c:\\d "x"'\nc = """\none \\\n   two "quoted" """\nd = '''\n'x' '''`;
    assert.deepEqual(plain(parseToml(text)), {
      a: 'q"é\n',
      b: 'c:\\d "x"',
      c: 'one two "quoted" ',
      d: "'x' ",
    });
  });

  it("reads arrays over several lines, inline tables and dates", () => {
    const text = 'a = [ # one\n  "x]", # two\n  { b = [1, 2], c.d = "e" },\n]\nt = 2024-01-02 03:04:05Z\nf = -1.5e3';
    assert.deepEqual(plain(parseToml(text)), {
      a: ["x]", { b: ["1", "2"], c: { d: "e" } }],
      t: "2024-01-02 03:04:05Z",
      f: "-1.5e3",
    });
  });

  it("keeps __proto__ as an ordinary key", () => {
    const data = parseToml('[__proto__]\npolluted = "yes"\n[constructor.prototype]\nx = "y"');
    assert.equal(data.__proto__.polluted, "yes");
    assert.equal({}.polluted, undefined);
    assert.equal({}.x, undefined);
  });

  it("names the line of a mistake", () => {
    for (const [text, line] of [
      ['a = "b', 1],
      ["\na = [1", 2],
      ["a = 1\na = 2", 2],
      ["[a", 1],
      ["a = b", 1],
      ["a = 1 2", 1],
      ['a = "\\q"', 1],
      ["a = {{ x }}", 1],
    ])
      assert.throws(() => parseToml(text), new RegExp(`Invalid TOML in line ${line}`), text);
  });

  it("stops at deep nesting instead of exhausting the stack", () => {
    assert.throws(() => parseToml(`a = ${"[".repeat(1e5)}`), /too many nested/);
  });
});
