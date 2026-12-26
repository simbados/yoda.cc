/**
 * Small TOML reader for dependency files (pyproject.toml, Pipfile, uv.lock, poetry.lock).
 *
 * Reads tables, arrays of tables, dotted and quoted keys, all string kinds, arrays and
 * inline tables. Numbers and dates are returned as text, because no caller calculates
 * with them. Tables have no prototype, so keys such as "__proto__" are ordinary keys.
 *
 * Browser-safe: no Node.js imports.
 */

/** Deeper nesting than any real file, so that a crafted one cannot exhaust the stack. */
const MAX_DEPTH = 50;

const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };

/**
 * Tells whether a value is a table (and not an array or a plain value).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTable(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses TOML text.
 *
 * Example: parseToml('[a]\nb = ["c"]') → { a: { b: ["c"] } }
 *
 * @param {string} text
 * @returns {object}
 * @throws {Error} with the line number when the text is not valid TOML
 */
export function parseToml(text) {
  const root = Object.create(null);
  let table = root;
  let at = text.startsWith("\uFEFF") ? 1 : 0;

  /** Stops with the line number of the current position. */
  function fail(reason) {
    throw new Error(`Invalid TOML in line ${text.slice(0, at).split("\n").length}: ${reason}`);
  }

  /** Reads what a sticky pattern matches here, or returns null. */
  function read(pattern) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at = pattern.lastIndex;
    return match;
  }

  const skipSpaces = () => read(/[ \t]*/y);
  /** Skips spaces, line breaks and comments. */
  const skipBlank = () => {
    while (read(/[ \t\r\n]+/y) || read(/#[^\n]*/y));
  };

  /** Reads the text of a basic string up to its closing quotes. */
  function readBasicString(close) {
    let value = "";
    for (;;) {
      const plain = close === '"' ? read(/[^"\\\n]+/y) : read(/[^"\\]+/y);
      if (plain) value += plain[0];
      if (text.startsWith(close, at)) {
        at += close.length;
        // Up to two quotes may stand directly before the closing three.
        if (close === '"""') value += read(/"{0,2}/y)[0];
        return value;
      }
      if (text[at] === '"') {
        value += '"';
        at += 1;
      } else if (text[at] === "\\") {
        const escape = read(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|([btnfre"\\]))/y);
        if (escape) {
          const code = parseInt(escape[1] ?? escape[2] ?? escape[3] ?? "0", 16);
          if (code > 0x10ffff) fail("unknown character");
          value += escape[4] ? ESCAPES[escape[4]] : String.fromCodePoint(code);
        } else if (!(close === '"""' && read(/\\[ \t]*\r?\n[ \t\r\n]*/y))) {
          fail("unknown escape in a string");
        }
      } else {
        fail("string without an end");
      }
    }
  }

  /** Reads any string, or returns null when there is none here. */
  function readString() {
    if (read(/"""(?:\r?\n)?/y)) return readBasicString('"""');
    if (read(/"/y)) return readBasicString('"');
    if (read(/'''(?:\r?\n)?/y)) {
      const end = text.indexOf("'''", at);
      if (end === -1) fail("string without an end");
      const start = at;
      at = end + 3;
      const extra = read(/'{0,2}/y)[0];
      return text.slice(start, end) + extra;
    }
    const literal = read(/'([^'\n]*)'/y);
    if (literal) return literal[1];
    if (text[at] === "'") fail("string without an end");
    return null;
  }

  /** Reads a dotted key as a list of its parts. */
  function readKey() {
    const parts = [];
    do {
      skipSpaces();
      const part = read(/[A-Za-z0-9_-]+/y)?.[0] ?? readString();
      if (part === null) fail("expected a key");
      parts.push(part);
      skipSpaces();
    } while (read(/\./y));
    return parts;
  }

  /** Reads one value. */
  function readValue(depth) {
    if (depth > MAX_DEPTH) fail("too many nested values");
    skipSpaces();
    const string = readString();
    if (string !== null) return string;
    if (read(/\[/y)) {
      const items = [];
      for (;;) {
        skipBlank();
        if (read(/\]/y)) return items;
        items.push(readValue(depth + 1));
        skipBlank();
        if (!read(/,/y) && text[at] !== "]") fail("expected a comma or ] in an array");
      }
    }
    if (read(/\{/y)) {
      const inline = Object.create(null);
      for (;;) {
        skipBlank();
        if (read(/\}/y)) return inline;
        assign(inline, readKey(), depth);
        skipBlank();
        if (!read(/,/y) && text[at] !== "}") fail("expected a comma or } in a table");
      }
    }
    const word = read(/[^\s,#[\]{}="']+(?:(?<=\d{4}-\d\d-\d\d) \d[\d:.]*(?:Z|[+-][\d:]+)?)?/y)?.[0];
    if (word === undefined) fail("expected a value");
    if (word === "true" || word === "false") return word === "true";
    if (!/^[+-]?(?:\d|inf$|nan$)/.test(word)) fail("unknown value");
    return word;
  }

  /** Returns the table with this name inside another one, creating it when needed. */
  function childTable(parent, key) {
    parent[key] ??= Object.create(null);
    const child = Array.isArray(parent[key]) ? parent[key].at(-1) : parent[key];
    if (!isTable(child)) fail(`"${key}" is not a table`);
    return child;
  }

  /** Reads "= value" and stores it under a dotted key. */
  function assign(target, key, depth) {
    if (!read(/=/y)) fail("expected =");
    const owner = key.slice(0, -1).reduce(childTable, target);
    const name = key.at(-1);
    if (name in owner) fail(`"${name}" is defined twice`);
    owner[name] = readValue(depth + 1);
  }

  for (skipBlank(); at < text.length; skipBlank()) {
    const header = read(/\[\[?/y)?.[0];
    if (header) {
      const key = readKey();
      if (!read(header === "[[" ? /\]\]/y : /\]/y)) fail("table name without an end");
      const parent = key.slice(0, -1).reduce(childTable, root);
      const name = key.at(-1);
      if (header === "[[") {
        parent[name] ??= [];
        if (!Array.isArray(parent[name])) fail(`"${name}" is not a list of tables`);
        table = Object.create(null);
        parent[name].push(table);
      } else {
        table = childTable(parent, name);
      }
    } else {
      assign(table, readKey(), 0);
    }
    skipSpaces();
    read(/#[^\n]*/y);
    if (at < text.length && !read(/\r?\n/y)) fail("unexpected text at the end of the line");
  }
  return root;
}
