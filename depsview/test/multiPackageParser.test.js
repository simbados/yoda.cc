import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { splitPackageTokens, parseMultiPackageInput, parseGoPackageSearch } from "../src/multiPackageParser.js";

// ── splitPackageTokens ────────────────────────────────────────────────────────

describe("splitPackageTokens — comma separator", () => {
  it("splits two entries separated by comma without spaces", () => {
    assert.deepEqual(splitPackageTokens("eslint,eslint@9"), ["eslint", "eslint@9"]);
  });

  it("splits two entries separated by comma with space after", () => {
    assert.deepEqual(splitPackageTokens("eslint, eslint@9"), ["eslint", "eslint@9"]);
  });

  it("splits two entries separated by comma with spaces both sides", () => {
    assert.deepEqual(splitPackageTokens("eslint , eslint@9"), ["eslint", "eslint@9"]);
  });

  it("handles trailing comma gracefully", () => {
    assert.deepEqual(splitPackageTokens("eslint, eslint@9,"), ["eslint", "eslint@9"]);
  });

  it("handles leading comma gracefully", () => {
    assert.deepEqual(splitPackageTokens(",eslint"), ["eslint"]);
  });

  it("splits three comma-separated entries", () => {
    assert.deepEqual(splitPackageTokens("a, b, c"), ["a", "b", "c"]);
  });
});

describe("splitPackageTokens — newline separator", () => {
  it("splits entries on newlines", () => {
    assert.deepEqual(splitPackageTokens("eslint\neslint@9"), ["eslint", "eslint@9"]);
  });

  it("skips blank lines", () => {
    assert.deepEqual(splitPackageTokens("eslint\n\neslint@9"), ["eslint", "eslint@9"]);
  });

  it("handles Windows line endings", () => {
    assert.deepEqual(splitPackageTokens("eslint\r\neslint@9"), ["eslint", "eslint@9"]);
  });

  it("trims whitespace from each line", () => {
    assert.deepEqual(splitPackageTokens("  eslint  \n  eslint@9  "), ["eslint", "eslint@9"]);
  });
});

describe("splitPackageTokens — spaced separator", () => {
  it("splits on space-backslash-space", () => {
    assert.deepEqual(splitPackageTokens("eslint \\ eslint@8"), ["eslint", "eslint@8"]);
  });

  it("splits on space-pipe-space", () => {
    assert.deepEqual(splitPackageTokens("eslint | eslint@8"), ["eslint", "eslint@8"]);
  });

  it("splits on space-semicolon-space", () => {
    assert.deepEqual(splitPackageTokens("eslint ; eslint@8"), ["eslint", "eslint@8"]);
  });

  it("does not split on unspaced separator characters", () => {
    // Backslash without surrounding spaces is not treated as a separator
    assert.deepEqual(splitPackageTokens("eslint\\eslint@8"), ["eslint\\eslint@8"]);
  });

  it("does not split on one-sided space around separator", () => {
    // Needs space on BOTH sides
    assert.deepEqual(splitPackageTokens("eslint |eslint@8"), ["eslint |eslint@8"]);
  });
});

describe("splitPackageTokens — package chars not treated as separators", () => {
  it("does not split Go module paths on forward slash", () => {
    assert.deepEqual(splitPackageTokens("github.com/gin-gonic/gin"), ["github.com/gin-gonic/gin"]);
  });

  it("does not split Python version specifiers on =, >, <", () => {
    assert.deepEqual(splitPackageTokens("requests>=2.0"), ["requests>=2.0"]);
    assert.deepEqual(splitPackageTokens("requests<3.0"), ["requests<3.0"]);
    assert.deepEqual(splitPackageTokens("requests!=2.29.0"), ["requests!=2.29.0"]);
  });

  it("does not split scoped npm package names on @", () => {
    assert.deepEqual(splitPackageTokens("@babel/core"), ["@babel/core"]);
  });

  it("does not split scoped npm package with version on @", () => {
    assert.deepEqual(splitPackageTokens("@babel/core@7.24"), ["@babel/core@7.24"]);
  });
});

describe("splitPackageTokens — mixed separators", () => {
  it("comma and newline together", () => {
    assert.deepEqual(splitPackageTokens("eslint, eslint@9\n@babel/core"), [
      "eslint",
      "eslint@9",
      "@babel/core",
    ]);
  });

  it("comma then pipe", () => {
    assert.deepEqual(splitPackageTokens("a, b | c"), ["a", "b", "c"]);
  });

  it("three Go modules on separate lines", () => {
    const input = "github.com/gin-gonic/gin\ngithub.com/go-chi/chi\ngithub.com/pkg/errors";
    assert.deepEqual(splitPackageTokens(input), [
      "github.com/gin-gonic/gin",
      "github.com/go-chi/chi",
      "github.com/pkg/errors",
    ]);
  });
});

describe("splitPackageTokens — edge cases", () => {
  it("returns empty array for empty string", () => {
    assert.deepEqual(splitPackageTokens(""), []);
  });

  it("returns empty array for whitespace-only string", () => {
    assert.deepEqual(splitPackageTokens("   \n\n  "), []);
  });

  it("returns single entry for a single package", () => {
    assert.deepEqual(splitPackageTokens("eslint"), ["eslint"]);
  });

  it("handles comma-only string", () => {
    assert.deepEqual(splitPackageTokens(","), []);
  });
});

describe("splitPackageTokens — trailing non-package characters stripped", () => {
  it("strips trailing backslash from shell line-continuation syntax", () => {
    const input = "golang.org/x/tools/gopls@latest \\\nhonnef.co/go/tools/cmd/staticcheck@latest";
    assert.deepEqual(splitPackageTokens(input), [
      "golang.org/x/tools/gopls@latest",
      "honnef.co/go/tools/cmd/staticcheck@latest",
    ]);
  });

  it("strips trailing pipe character from a token", () => {
    assert.deepEqual(splitPackageTokens("eslint|\neslint@9"), ["eslint", "eslint@9"]);
  });

  it("strips leading pipe character from a token", () => {
    assert.deepEqual(splitPackageTokens("eslint\n|eslint@9"), ["eslint", "eslint@9"]);
  });

  it("strips trailing semicolon from a token", () => {
    assert.deepEqual(splitPackageTokens("eslint;\neslint@9"), ["eslint", "eslint@9"]);
  });

  it("does not strip backslash from the middle of a token", () => {
    assert.deepEqual(splitPackageTokens("eslint\\eslint@9"), ["eslint\\eslint@9"]);
  });
});

// ── parseMultiPackageInput ────────────────────────────────────────────────────

describe("parseMultiPackageInput — npm", () => {
  it("parses two comma-separated npm packages", () => {
    assert.deepEqual(parseMultiPackageInput("eslint, eslint@9", "npm"), [
      { name: "eslint", version: "latest" },
      { name: "eslint", version: "9" },
    ]);
  });

  it("parses scoped package on its own line", () => {
    assert.deepEqual(parseMultiPackageInput("@babel/core\n@babel/parser@7", "npm"), [
      { name: "@babel/core", version: "latest" },
      { name: "@babel/parser", version: "7" },
    ]);
  });
});

describe("parseMultiPackageInput — python", () => {
  it("parses two newline-separated python packages", () => {
    assert.deepEqual(parseMultiPackageInput("requests\nflask>=2.0", "python"), [
      { name: "requests", version: null },
      { name: "flask", version: ">=2.0" },
    ]);
  });

  it("parses comma-separated python packages with specifiers", () => {
    assert.deepEqual(parseMultiPackageInput("requests==2.31.0, flask<3", "python"), [
      { name: "requests", version: "==2.31.0" },
      { name: "flask", version: "<3" },
    ]);
  });
});

describe("parseMultiPackageInput — go", () => {
  it("parses two newline-separated go modules", () => {
    assert.deepEqual(
      parseMultiPackageInput("github.com/gin-gonic/gin\ngithub.com/pkg/errors@v0.9.0", "go"),
      [
        { name: "github.com/gin-gonic/gin", version: "latest" },
        { name: "github.com/pkg/errors", version: "v0.9.0" },
      ],
    );
  });

  it("parses pipe-separated go modules", () => {
    assert.deepEqual(
      parseMultiPackageInput("github.com/gin-gonic/gin | github.com/go-chi/chi", "go"),
      [
        { name: "github.com/gin-gonic/gin", version: "latest" },
        { name: "github.com/go-chi/chi", version: "latest" },
      ],
    );
  });
});

const GO_REQUIRE_LINES = [
  "\tgithub.com/caddy-dns/cloudflare v0.2.4",
  "\tgithub.com/caddyserver/caddy/v2 v2.11.9",
  "\tgithub.com/caddyserver/certmagic v0.25.6",
  "\tgithub.com/miekg/dns v1.1.73",
  "\tgo.uber.org/zap v1.28.0",
].join("\n");

const GO_REQUIRE_DEPS = [
  { name: "github.com/caddy-dns/cloudflare", version: "v0.2.4" },
  { name: "github.com/caddyserver/caddy/v2", version: "v2.11.9" },
  { name: "github.com/caddyserver/certmagic", version: "v0.25.6" },
  { name: "github.com/miekg/dns", version: "v1.1.73" },
  { name: "go.uber.org/zap", version: "v1.28.0" },
];

describe("parseMultiPackageInput — go.mod fragments", () => {
  it("parses five bare go.mod requirement lines to exact names and versions", () => {
    assert.deepEqual(parseMultiPackageInput(GO_REQUIRE_LINES, "go"), GO_REQUIRE_DEPS);
  });

  it("parses a require block without entries for its opening and closing lines", () => {
    assert.deepEqual(
      parseMultiPackageInput(`require (\n${GO_REQUIRE_LINES}\n)\n`, "go"),
      GO_REQUIRE_DEPS,
    );
  });

  it("parses a require block with Windows line endings", () => {
    const content = `require (\n${GO_REQUIRE_LINES}\n)\n`.replaceAll("\n", "\r\n");
    assert.deepEqual(parseMultiPackageInput(content, "go"), GO_REQUIRE_DEPS);
  });

  it("ignores // indirect comments on requirement lines", () => {
    const content = "github.com/miekg/dns v1.1.73 // indirect\ngo.uber.org/zap v1.28.0 // indirect";
    assert.deepEqual(parseMultiPackageInput(content, "go"), GO_REQUIRE_DEPS.slice(3));
  });

  it("keeps an npm package named require", () => {
    assert.deepEqual(parseMultiPackageInput("require\neslint", "npm"), [
      { name: "require", version: "latest" },
      { name: "eslint", version: "latest" },
    ]);
  });
});

describe("parseMultiPackageInput — edge cases", () => {
  it("returns empty array for blank input", () => {
    assert.deepEqual(parseMultiPackageInput("", "npm"), []);
  });

  it("returns single entry for one package", () => {
    assert.deepEqual(parseMultiPackageInput("eslint@8", "npm"), [{ name: "eslint", version: "8" }]);
  });
});

describe("parseMultiPackageInput — go comment lines", () => {
  it("drops comment-only lines", () => {
    assert.deepEqual(parseMultiPackageInput("// direct\ngithub.com/miekg/dns v1.1.73", "go"), [
      { name: "github.com/miekg/dns", version: "v1.1.73" },
    ]);
  });
});

describe("parseGoPackageSearch", () => {
  it("holds back private modules from pasted go.mod lines", () => {
    const text =
      "require (\n\tcorp.internal.invalid/secret/lib v1.2.3 // indirect\n\tgithub.com/miekg/dns v1.1.73\n)";
    assert.deepEqual(parseGoPackageSearch(text), {
      packages: [{ name: "github.com/miekg/dns", version: "v1.1.73" }],
      privatePkgs: [
        { name: "corp.internal.invalid/secret/lib", url: "corp.internal.invalid/secret/lib" },
      ],
    });
  });

  it("keeps deliberately typed modules on unknown hosts", () => {
    assert.deepEqual(parseGoPackageSearch("vanity.invalid/a, vanity.invalid/b@v1.0.0"), {
      packages: [
        { name: "vanity.invalid/a", version: "latest" },
        { name: "vanity.invalid/b", version: "v1.0.0" },
      ],
      privatePkgs: [],
    });
  });

  it("returns empty lists for blank input", () => {
    assert.deepEqual(parseGoPackageSearch(" "), { packages: [], privatePkgs: [] });
  });
});

describe("parseGoPackageSearch — pasted go.mod text", () => {
  it("never turns comment text after a comma into a module", () => {
    const text =
      "require git.corp.invalid/x v1.2.3 // pinned, git.corp.invalid/secret\ngithub.com/a/a v1.0.0 // indirect, needed";
    assert.deepEqual(parseGoPackageSearch(text), {
      packages: [{ name: "github.com/a/a", version: "v1.0.0" }],
      privatePkgs: [{ name: "git.corp.invalid/x", url: "git.corp.invalid/x" }],
    });
  });

  it("drops module, go and toolchain directives", () => {
    const text =
      "module gateway\n\ngo 1.27.5\ntoolchain go1.27.5\n\nrequire (\n\tgithub.com/a/a v1.0.0\n)\n";
    assert.deepEqual(parseGoPackageSearch(text).packages, [
      { name: "github.com/a/a", version: "v1.0.0" },
    ]);
  });
});

describe("parseMultiPackageInput — Python", () => {
  const show = (text) =>
    parseMultiPackageInput(text, "python").map((p) => [p.name, p.extras?.join() ?? "", p.version ?? ""].join("|"));
  for (const [text, expected] of [
    ["requests>=2, <3, flask", ["requests||>=2, <3", "flask||"]],
    ["celery[redis, SQS_x]>=5\nuvicorn[Standard]", ["celery|redis,sqs-x|>=5", "uvicorn|standard|"]],
    ['    "requests>=2",\n    \'flask\',', ["requests||>=2", "flask||"]],
    ["requests : flask | click", ["requests||", "flask||", "click||"]],
    ['tomli>=2; python_version < "3.11"', ["tomli||>=2"]],
    ['colorama ; sys_platform == "win32"\n"tomli; python_version<\'3.11\'", "flask"', ["colorama||", "tomli||", "flask||"]],
    ["requests==2.0 --hash=sha256:abc", ["requests||==2.0"]],
    ["requests (>=2.0)", ["requests||>=2.0"]],
    ["requests  # http, lib\n# only a comment", ["requests||"]],
  ])
    it(JSON.stringify(text), () => assert.deepEqual(show(text), expected.map((e) => e.replace(", <", ",<"))));
});
