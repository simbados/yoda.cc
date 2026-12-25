import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePackageInput } from "../src/packageInput.js";

// ── npm ────────────────────────────────────────────────────────────────────────

describe("parsePackageInput — npm", () => {
  it("bare name returns latest", () => {
    assert.deepEqual(parsePackageInput("eslint", "npm"), { name: "eslint", version: "latest" });
  });

  it("name@version splits correctly", () => {
    assert.deepEqual(parsePackageInput("eslint@8", "npm"), { name: "eslint", version: "8" });
  });

  it("name@full semver splits correctly", () => {
    assert.deepEqual(parsePackageInput("eslint@8.57.0", "npm"), {
      name: "eslint",
      version: "8.57.0",
    });
  });

  it("scoped package without version returns latest", () => {
    assert.deepEqual(parsePackageInput("@babel/core", "npm"), {
      name: "@babel/core",
      version: "latest",
    });
  });

  it("scoped package with version splits correctly", () => {
    assert.deepEqual(parsePackageInput("@babel/core@7.24", "npm"), {
      name: "@babel/core",
      version: "7.24",
    });
  });

  it("trims surrounding whitespace", () => {
    assert.deepEqual(parsePackageInput("  eslint  ", "npm"), { name: "eslint", version: "latest" });
  });

  it("empty version after @ falls back to latest", () => {
    assert.deepEqual(parsePackageInput("eslint@", "npm"), { name: "eslint", version: "latest" });
  });
});

// ── python ─────────────────────────────────────────────────────────────────────

describe("parsePackageInput — python", () => {
  it("bare name returns null version", () => {
    assert.deepEqual(parsePackageInput("requests", "python"), { name: "requests", version: null });
  });

  it("== specifier", () => {
    assert.deepEqual(parsePackageInput("requests==2.31.0", "python"), {
      name: "requests",
      version: "==2.31.0",
    });
  });

  it(">= specifier", () => {
    assert.deepEqual(parsePackageInput("requests>=2.0", "python"), {
      name: "requests",
      version: ">=2.0",
    });
  });

  it("<= specifier", () => {
    assert.deepEqual(parsePackageInput("requests<=3.0", "python"), {
      name: "requests",
      version: "<=3.0",
    });
  });

  it("!= specifier", () => {
    assert.deepEqual(parsePackageInput("requests!=2.0", "python"), {
      name: "requests",
      version: "!=2.0",
    });
  });

  it("~= specifier", () => {
    assert.deepEqual(parsePackageInput("requests~=2.28", "python"), {
      name: "requests",
      version: "~=2.28",
    });
  });

  it("> specifier", () => {
    assert.deepEqual(parsePackageInput("requests>2.0", "python"), {
      name: "requests",
      version: ">2.0",
    });
  });

  it("< specifier", () => {
    assert.deepEqual(parsePackageInput("requests<3", "python"), {
      name: "requests",
      version: "<3",
    });
  });

  it("strips whitespace around operator", () => {
    assert.deepEqual(parsePackageInput("requests >= 2.0", "python"), {
      name: "requests",
      version: ">=2.0",
    });
  });

  it("trims surrounding whitespace", () => {
    assert.deepEqual(parsePackageInput("  requests  ", "python"), {
      name: "requests",
      version: null,
    });
  });

  it("hyphenated package name", () => {
    assert.deepEqual(parsePackageInput("my-package==1.0", "python"), {
      name: "my-package",
      version: "==1.0",
    });
  });
});

// ── go ─────────────────────────────────────────────────────────────────────────

describe("parsePackageInput — go", () => {
  it("bare module path returns latest", () => {
    assert.deepEqual(parsePackageInput("github.com/gin-gonic/gin", "go"), {
      name: "github.com/gin-gonic/gin",
      version: "latest",
    });
  });

  it("module path with exact version", () => {
    assert.deepEqual(parsePackageInput("github.com/gin-gonic/gin@v1.9.1", "go"), {
      name: "github.com/gin-gonic/gin",
      version: "v1.9.1",
    });
  });

  it("module path with explicit @latest", () => {
    assert.deepEqual(parsePackageInput("github.com/gin-gonic/gin@latest", "go"), {
      name: "github.com/gin-gonic/gin",
      version: "latest",
    });
  });

  it("trims surrounding whitespace", () => {
    assert.deepEqual(parsePackageInput("  github.com/pkg/errors  ", "go"), {
      name: "github.com/pkg/errors",
      version: "latest",
    });
  });

  it("empty version after @ falls back to latest", () => {
    assert.deepEqual(parsePackageInput("github.com/pkg/errors@", "go"), {
      name: "github.com/pkg/errors",
      version: "latest",
    });
  });

  it("splits a go.mod line into module path and version", () => {
    assert.deepEqual(parsePackageInput("github.com/caddyserver/caddy/v2 v2.11.9", "go"), {
      name: "github.com/caddyserver/caddy/v2",
      version: "v2.11.9",
    });
  });

  it("splits a go.mod line separated by a tab", () => {
    assert.deepEqual(parsePackageInput("go.uber.org/zap\tv1.28.0", "go"), {
      name: "go.uber.org/zap",
      version: "v1.28.0",
    });
  });

  it("ignores a leading require keyword", () => {
    assert.deepEqual(parsePackageInput("require github.com/miekg/dns v1.1.73", "go"), {
      name: "github.com/miekg/dns",
      version: "v1.1.73",
    });
  });

  it("ignores a leading require keyword before a bare module path", () => {
    assert.deepEqual(parsePackageInput("require github.com/miekg/dns", "go"), {
      name: "github.com/miekg/dns",
      version: "latest",
    });
  });

  it("ignores a trailing // indirect comment", () => {
    assert.deepEqual(parsePackageInput("github.com/miekg/dns v1.1.73 // indirect", "go"), {
      name: "github.com/miekg/dns",
      version: "v1.1.73",
    });
  });

  it("ignores a leading require and a trailing // indirect together", () => {
    assert.deepEqual(parsePackageInput("require github.com/miekg/dns v1.1.73 // indirect", "go"), {
      name: "github.com/miekg/dns",
      version: "v1.1.73",
    });
  });

  it("keeps a pseudo-version in a go.mod line intact", () => {
    assert.deepEqual(parsePackageInput("golang.org/x/sys v0.0.0-20210921155107-089bfa567519", "go"), {
      name: "golang.org/x/sys",
      version: "v0.0.0-20210921155107-089bfa567519",
    });
  });

  it("keeps a pseudo-version after @ intact", () => {
    assert.deepEqual(parsePackageInput("golang.org/x/sys@v0.0.0-20210921155107-089bfa567519", "go"), {
      name: "golang.org/x/sys",
      version: "v0.0.0-20210921155107-089bfa567519",
    });
  });

  it("keeps a +incompatible suffix", () => {
    assert.deepEqual(parsePackageInput("github.com/docker/docker v24.0.7+incompatible", "go"), {
      name: "github.com/docker/docker",
      version: "v24.0.7+incompatible",
    });
  });

  it("accepts latest separated by a space", () => {
    assert.deepEqual(parsePackageInput("github.com/miekg/dns latest", "go"), {
      name: "github.com/miekg/dns",
      version: "latest",
    });
  });

  it("ignores a leading require before an @version", () => {
    assert.deepEqual(parsePackageInput("require github.com/miekg/dns@v1.1.73", "go"), {
      name: "github.com/miekg/dns",
      version: "v1.1.73",
    });
  });
});
