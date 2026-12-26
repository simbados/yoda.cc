import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { resolveDependencies } from "../../src/go/depResolver.js";

/**
 * Builds a minimal Response-shaped object for fetch mocking.
 * @param {number} status
 * @param {string} body
 */
function mockResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

/**
 * Builds a mocked Go proxy that serves the given modules and logs every URL.
 * @param {Record<string, string>} mods - "module@version" → go.mod text
 * @param {Record<string, string>} [latest] - module → version served by /@latest
 * @returns {{ urls: string[], fetch: (url: string) => Promise<object> }}
 */
function mockProxy(mods, latest = {}) {
  const urls = [];
  const base = "https://proxy.golang.org/";
  const info = (version) =>
    mockResponse(200, JSON.stringify({ Version: version, Time: "2024-01-01T00:00:00Z" }));
  const fetch = async (url) => {
    urls.push(url);
    const latestMatch = url.slice(base.length).match(/^(.+)\/@latest$/);
    if (latestMatch) {
      const version = latest[latestMatch[1]];
      return version ? info(version) : mockResponse(404, "");
    }
    const [name, file] = url.slice(base.length).split("/@v/");
    if (file === "list") return mockResponse(200, "v1.0.0\n");
    const [, version, kind] = file.match(/^(.*)\.(info|mod)$/);
    const mod = mods[`${name}@${version}`];
    if (mod === undefined) return mockResponse(404, "");
    return kind === "info" ? info(version) : mockResponse(200, mod);
  };
  return { urls, fetch };
}

/**
 * Builds go.mod text for a module.
 * @param {string} name
 * @param {string|null} goVersion - null omits the `go` directive
 * @param {string[]} [requires] - "module version" strings
 * @returns {string}
 */
function goMod(name, goVersion, requires = []) {
  const directive = goVersion ? `go ${goVersion}\n\n` : "";
  return `module ${name}\n\n${directive}${requires.map((r) => `require ${r}\n`).join("")}`;
}

describe("go resolveDependencies", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("returns release metadata for a known module", async () => {
    globalThis.fetch = async (url) => {
      if (url.endsWith("/@v/v1.9.1.info")) {
        return mockResponse(
          200,
          JSON.stringify({ Version: "v1.9.1", Time: "2023-06-23T08:00:00Z" }),
        );
      }
      if (url.endsWith("/@v/list")) {
        return mockResponse(200, "v1.0.0\nv1.5.0\nv1.9.1\n");
      }
      return mockResponse(404, "");
    };

    const results = await resolveDependencies([
      { name: "github.com/gin-gonic/gin", version: "v1.9.1" },
    ]);

    const key = "github.com/gin-gonic/gin@v1.9.1";
    assert.equal(results.size, 1);
    const r = results.get(key);
    assert.equal(r.name, "github.com/gin-gonic/gin");
    assert.equal(r.version, "v1.9.1");
    assert.equal(r.releaseDate, "2023-06-23");
    assert.equal(r.releaseCount, 3);
    assert.equal(r.firstReleaseDate, "unknown");
    assert.equal(r.downloadsLastMonth, null);
    assert.equal(r.link, "https://pkg.go.dev/github.com/gin-gonic/gin@v1.9.1");
    assert.equal(r.error, undefined);
  });

  it("records an error entry when the module is not found", async () => {
    globalThis.fetch = async () => mockResponse(404, "");

    const results = await resolveDependencies([{ name: "example.com/missing", version: "v0.0.1" }]);

    const r = results.get("example.com/missing@v0.0.1");
    assert.equal(r.error, "Module not found on proxy.golang.org");
    assert.equal(r.releaseDate, "unknown");
    assert.equal(r.releaseCount, 0);
  });

  it("resolves multiple modules in a single call", async () => {
    globalThis.fetch = async (url) => {
      if (url.endsWith(".info")) {
        return mockResponse(
          200,
          JSON.stringify({ Version: "v1.0.0", Time: "2024-01-01T00:00:00Z" }),
        );
      }
      if (url.endsWith("/@v/list")) {
        return mockResponse(200, "v0.9.0\nv1.0.0\n");
      }
      return mockResponse(404, "");
    };

    const results = await resolveDependencies([
      { name: "golang.org/x/crypto", version: "v1.0.0" },
      { name: "github.com/stretchr/testify", version: "v1.0.0" },
    ]);
    assert.equal(results.size, 2);
  });

  it("uses the literal module path in the pkg.go.dev link (preserves case)", async () => {
    globalThis.fetch = async (url) => {
      if (url.endsWith(".info"))
        return mockResponse(200, JSON.stringify({ Time: "2023-01-01T00:00:00Z" }));
      if (url.endsWith("/@v/list")) return mockResponse(200, "v1.3.2\n");
      return mockResponse(404, "");
    };

    const results = await resolveDependencies([
      { name: "github.com/BurntSushi/toml", version: "v1.3.2" },
    ]);
    const r = results.get("github.com/burntsushi/toml@v1.3.2");
    assert.equal(r.link, "https://pkg.go.dev/github.com/BurntSushi/toml@v1.3.2");
  });

  it("resolves transitive dependencies declared in a module go.mod", async () => {
    const ginMod =
      "module github.com/gin-gonic/gin\n\ngo 1.21\n\nrequire golang.org/x/net v0.17.0\n";
    const netMod = "module golang.org/x/net\n\ngo 1.21\n";

    globalThis.fetch = async (url) => {
      if (url.includes("gin-gonic/gin") && url.endsWith(".info")) {
        return mockResponse(
          200,
          JSON.stringify({ Version: "v1.9.1", Time: "2023-06-23T08:00:00Z" }),
        );
      }
      if (url.includes("gin-gonic/gin") && url.endsWith("/@v/list")) {
        return mockResponse(200, "v1.9.1\n");
      }
      if (url.includes("gin-gonic/gin") && url.endsWith(".mod")) {
        return mockResponse(200, ginMod);
      }
      if (url.includes("golang.org/x/net") && url.endsWith(".info")) {
        return mockResponse(
          200,
          JSON.stringify({ Version: "v0.17.0", Time: "2023-10-11T00:00:00Z" }),
        );
      }
      if (url.includes("golang.org/x/net") && url.endsWith("/@v/list")) {
        return mockResponse(200, "v0.17.0\n");
      }
      if (url.includes("golang.org/x/net") && url.endsWith(".mod")) {
        return mockResponse(200, netMod);
      }
      return mockResponse(404, "");
    };

    const results = await resolveDependencies([
      { name: "github.com/gin-gonic/gin", version: "v1.9.1" },
    ]);

    assert.equal(results.size, 2);
    assert.ok(results.has("github.com/gin-gonic/gin@v1.9.1"));
    assert.ok(results.has("golang.org/x/net@v0.17.0"));
    assert.equal(results.get("golang.org/x/net@v0.17.0").releaseDate, "2023-10-11");
  });

  it("does not re-resolve a module that appears in multiple go.mod files (cycle guard)", async () => {
    const modA = "module example.com/a\n\ngo 1.21\n\nrequire example.com/b v1.0.0\n";
    const modB = "module example.com/b\n\ngo 1.21\n\nrequire example.com/a v1.0.0\n";
    let fetchCount = 0;

    globalThis.fetch = async (url) => {
      fetchCount++;
      if (url.includes("example.com/a") && url.endsWith(".info")) {
        return mockResponse(
          200,
          JSON.stringify({ Version: "v1.0.0", Time: "2024-01-01T00:00:00Z" }),
        );
      }
      if (url.includes("example.com/a") && url.endsWith("/@v/list")) {
        return mockResponse(200, "v1.0.0\n");
      }
      if (url.includes("example.com/a") && url.endsWith(".mod")) {
        return mockResponse(200, modA);
      }
      if (url.includes("example.com/b") && url.endsWith(".info")) {
        return mockResponse(
          200,
          JSON.stringify({ Version: "v1.0.0", Time: "2024-01-01T00:00:00Z" }),
        );
      }
      if (url.includes("example.com/b") && url.endsWith("/@v/list")) {
        return mockResponse(200, "v1.0.0\n");
      }
      if (url.includes("example.com/b") && url.endsWith(".mod")) {
        return mockResponse(200, modB);
      }
      return mockResponse(404, "");
    };

    const results = await resolveDependencies([{ name: "example.com/a", version: "v1.0.0" }]);

    assert.equal(results.size, 2);
    assert.ok(results.has("example.com/a@v1.0.0"));
    assert.ok(results.has("example.com/b@v1.0.0"));
    assert.ok(fetchCount <= 6, `expected at most 6 fetches (3 per module), got ${fetchCount}`);
  });

  it("resolves a package path to its containing module root when the full path returns 404", async () => {
    globalThis.fetch = async (url) => {
      if (url.includes("golang.org/x/lint/golint")) {
        return mockResponse(404, "");
      }
      if (
        url.includes("golang.org/x/lint") &&
        (url.endsWith("/@latest") || url.endsWith(".info"))
      ) {
        return mockResponse(
          200,
          JSON.stringify({
            Version: "v0.0.0-20210508222113-6edffad5e616",
            Time: "2021-05-08T00:00:00Z",
          }),
        );
      }
      if (url.includes("golang.org/x/lint") && url.endsWith("/@v/list")) {
        return mockResponse(200, "v0.0.0-20210508222113-6edffad5e616\n");
      }
      return mockResponse(404, "");
    };

    const results = await resolveDependencies([
      { name: "golang.org/x/lint/golint", version: "latest" },
    ]);

    assert.equal(results.size, 1);
    assert.ok(results.has("golang.org/x/lint@v0.0.0-20210508222113-6edffad5e616"));
    const r = results.get("golang.org/x/lint@v0.0.0-20210508222113-6edffad5e616");
    assert.equal(r.name, "golang.org/x/lint");
    assert.equal(r.error, undefined);
  });

  it("records an error when no parent path resolves either", async () => {
    globalThis.fetch = async () => mockResponse(404, "");

    const results = await resolveDependencies([
      { name: "example.com/totally/unknown/pkg", version: "latest" },
    ]);

    assert.equal(results.size, 1);
    const r = [...results.values()][0];
    assert.ok(r.error);
  });

  describe("followTransitive: false", () => {
    it("returns only the input modules and never fetches a .mod URL", async () => {
      const proxy = mockProxy({
        "example.com/a@v1.0.0": goMod("example.com/a", "1.16", ["example.com/c v1.0.0"]),
        "example.com/b@v1.0.0": goMod("example.com/b", "1.21", ["example.com/c v1.0.0"]),
        "example.com/c@v1.0.0": goMod("example.com/c", "1.21"),
      });
      globalThis.fetch = proxy.fetch;

      const results = await resolveDependencies(
        [
          { name: "example.com/a", version: "v1.0.0" },
          { name: "example.com/b", version: "v1.0.0" },
        ],
        { followTransitive: false },
      );

      assert.deepEqual([...results.keys()].sort(), ["example.com/a@v1.0.0", "example.com/b@v1.0.0"]);
      assert.equal(results.get("example.com/a@v1.0.0").releaseDate, "2024-01-01");
      assert.deepEqual(
        proxy.urls.filter((url) => url.endsWith(".mod")),
        [],
      );
    });
  });

  describe("transitive expansion by go directive", () => {
    /**
     * Resolves example.com/root, whose go.mod requires child, which requires grandchild.
     * @param {string|null} rootGoVersion - go directive of the root module
     * @returns {Promise<{ keys: string[], urls: string[] }>}
     */
    async function resolveChain(rootGoVersion) {
      const proxy = mockProxy({
        "example.com/root@v1.0.0": goMod("example.com/root", rootGoVersion, [
          "example.com/child v1.0.0",
        ]),
        "example.com/child@v1.0.0": goMod("example.com/child", "1.21", [
          "example.com/grandchild v1.0.0",
        ]),
        "example.com/grandchild@v1.0.0": goMod("example.com/grandchild", "1.21"),
      });
      globalThis.fetch = proxy.fetch;
      const results = await resolveDependencies([{ name: "example.com/root", version: "v1.0.0" }]);
      return { keys: [...results.keys()].sort(), urls: proxy.urls };
    }

    const ALL = ["example.com/child@v1.0.0", "example.com/grandchild@v1.0.0", "example.com/root@v1.0.0"];

    it("records the requires of a Go 1.17 module without expanding them", async () => {
      const { keys, urls } = await resolveChain("1.17");
      assert.deepEqual(keys, ["example.com/child@v1.0.0", "example.com/root@v1.0.0"]);
      assert.deepEqual(
        urls.filter((url) => url.endsWith(".mod")),
        ["https://proxy.golang.org/example.com/root/@v/v1.0.0.mod"],
      );
    });

    it("follows the requires of a Go 1.16 module deeper", async () => {
      const { keys } = await resolveChain("1.16");
      assert.deepEqual(keys, ALL);
    });

    it("follows the requires of a go.mod with no go directive deeper", async () => {
      const { keys } = await resolveChain(null);
      assert.deepEqual(keys, ALL);
    });

    it("terminates when two pre-1.17 modules require each other", async () => {
      const proxy = mockProxy({
        "example.com/a@v1.0.0": goMod("example.com/a", "1.16", ["example.com/b v1.0.0"]),
        "example.com/b@v1.0.0": goMod("example.com/b", "1.16", ["example.com/a v1.0.0"]),
      });
      globalThis.fetch = proxy.fetch;
      const results = await resolveDependencies([{ name: "example.com/a", version: "v1.0.0" }]);
      assert.equal(results.size, 2);
      assert.equal(proxy.urls.length, 6);
      assert.equal(new Set(proxy.urls).size, 6);
    });
  });

  describe("module reached both as a leaf and as an expandable dependency", () => {
    const MODS = {
      "example.com/modern@v1.0.0": goMod("example.com/modern", "1.21", ["example.com/shared v1.0.0"]),
      "example.com/legacy@v1.0.0": goMod("example.com/legacy", "1.16", ["example.com/shared v1.0.0"]),
      "example.com/shared@v1.0.0": goMod("example.com/shared", "1.21", ["example.com/deep v1.0.0"]),
      "example.com/deep@v1.0.0": goMod("example.com/deep", "1.21"),
    };
    const modern = { name: "example.com/modern", version: "v1.0.0" };
    const legacy = { name: "example.com/legacy", version: "v1.0.0" };
    const shared = { name: "example.com/shared", version: "v1.0.0" };

    for (const [label, deps] of [
      ["after", [modern, shared]],
      ["before", [shared, modern]],
    ]) {
      it(`expands a direct dep listed ${label} the module that has it as a leaf`, async () => {
        const proxy = mockProxy(MODS);
        globalThis.fetch = proxy.fetch;
        const results = await resolveDependencies(deps);
        assert.deepEqual([...results.keys()].sort(), [
          "example.com/deep@v1.0.0",
          "example.com/modern@v1.0.0",
          "example.com/shared@v1.0.0",
        ]);
        assert.equal(new Set(proxy.urls).size, proxy.urls.length);
      });
    }

    it("expands a module whose leaf lookup finished before the expandable path reached it", async () => {
      const proxy = mockProxy(MODS);
      let sharedLookedUp;
      const leafDone = new Promise((resolve) => {
        sharedLookedUp = resolve;
      });
      globalThis.fetch = async (url) => {
        if (url.endsWith("/example.com/legacy/@v/v1.0.0.mod")) await leafDone;
        return proxy.fetch(url);
      };
      const results = await resolveDependencies([modern, legacy], {
        onProgress: (msg) => {
          if (msg.includes("example.com/shared")) sharedLookedUp();
        },
      });
      assert.ok(results.has("example.com/deep@v1.0.0"));
      assert.equal(results.size, 4);
    });
  });

  describe("invalid module path", () => {
    it("returns an error row without fetching or matching a parent module when the name contains whitespace", async () => {
      const proxy = mockProxy(
        { "github.com/caddyserver/caddy@v1.0.5": goMod("github.com/caddyserver/caddy", "1.13") },
        { "github.com/caddyserver/caddy": "v1.0.5" },
      );
      globalThis.fetch = proxy.fetch;
      const name = "github.com/caddyserver/caddy/v2 v2.11.9";
      const messages = [];

      const results = await resolveDependencies([{ name, version: "latest" }], {
        onProgress: (msg) => messages.push(msg),
      });

      assert.deepEqual([...results.keys()], [`${name}@latest`]);
      const row = results.get(`${name}@latest`);
      assert.equal(row.error, "Invalid Go module path");
      assert.equal(row.name, name);
      assert.equal(row.version, "latest");
      assert.equal(row.releaseDate, "unknown");
      assert.equal(row.releaseCount, 0);
      assert.deepEqual(proxy.urls, []);
      assert.deepEqual(messages, [`  [warn] Invalid Go module path: ${name}`]);
    });

    it("still resolves the valid modules in the same call", async () => {
      const proxy = mockProxy({ "example.com/ok@v1.0.0": goMod("example.com/ok", "1.21") });
      globalThis.fetch = proxy.fetch;
      const results = await resolveDependencies([
        { name: "example.com/bad name", version: "v1.0.0" },
        { name: "example.com/ok", version: "v1.0.0" },
      ]);
      assert.equal(results.size, 2);
      assert.equal(results.get("example.com/bad name@v1.0.0").error, "Invalid Go module path");
      assert.equal(results.get("example.com/ok@v1.0.0").error, undefined);
    });
  });
});

describe("go resolveDependencies — interrupted go.mod download", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("keeps the module row when reading the .mod body fails", async () => {
    globalThis.fetch = async (url) => {
      if (url.endsWith(".mod")) {
        return {
          ...mockResponse(200, ""),
          text: async () => {
            throw new Error("terminated");
          },
        };
      }
      if (url.endsWith(".info")) {
        return mockResponse(200, JSON.stringify({ Version: "v1.0.0", Time: "2024-01-01T00:00:00Z" }));
      }
      return mockResponse(200, "v1.0.0\n");
    };
    const results = await resolveDependencies([{ name: "github.com/a/b", version: "v1.0.0" }]);
    assert.equal(results.get("github.com/a/b@v1.0.0").error, undefined);
  });
});

describe("go resolveDependencies — withRequirements", () => {
  afterEach(() => {
    delete globalThis.fetch;
  });

  it("reports what each module requires without listing more modules", async () => {
    const proxy = mockProxy({
      "example.com/a@v1.0.0": goMod("example.com/a", "1.21", [
        "example.com/b v1.0.0",
        "example.com/unlisted v1.0.0 // indirect",
      ]),
      "example.com/b@v1.0.0": goMod("example.com/b", "1.21"),
    });
    globalThis.fetch = proxy.fetch;
    const results = await resolveDependencies(
      [
        { name: "example.com/a", version: "v1.0.0", indirect: false },
        { name: "example.com/b", version: "v1.0.0", indirect: true },
        { name: "example.com/gone", version: "v1.0.0", indirect: true },
      ],
      { followTransitive: false, withRequirements: true },
    );
    assert.equal(results.size, 3);
    const a = results.get("example.com/a@v1.0.0");
    assert.equal(a.direct, true);
    assert.deepEqual(a.requirements, [
      { name: "example.com/b", version: "v1.0.0", indirect: false },
      { name: "example.com/unlisted", version: "v1.0.0", indirect: true },
    ]);
    assert.equal(results.get("example.com/b@v1.0.0").direct, false);
    assert.equal(results.get("example.com/gone@v1.0.0").requirements, null);
    assert.ok(!proxy.urls.some((url) => url.includes("unlisted")));
  });

  it("marks the module a package path belongs to, and reads each go.mod once", async () => {
    const proxy = mockProxy(
      { "example.com/x/tool@v1.0.0": goMod("example.com/x/tool", "1.21") },
      { "example.com/x/tool": "v1.0.0" },
    );
    globalThis.fetch = proxy.fetch;
    const results = await resolveDependencies(
      [{ name: "example.com/x/tool/cmd", version: "latest" }],
      { withRequirements: true },
    );
    assert.equal(results.get("example.com/x/tool@v1.0.0").direct, true);
    assert.equal(proxy.urls.filter((url) => url.endsWith(".mod")).length, 1);
  });

  it("does not fetch go.mod files unless asked to", async () => {
    const proxy = mockProxy({ "example.com/a@v1.0.0": goMod("example.com/a", "1.21") });
    globalThis.fetch = proxy.fetch;
    await resolveDependencies([{ name: "example.com/a", version: "v1.0.0" }], {
      followTransitive: false,
    });
    assert.ok(!proxy.urls.some((url) => url.endsWith(".mod")));
  });

  it("stops trying after many failed go.mod downloads and still lists all modules", async () => {
    let modRequests = 0;
    globalThis.fetch = async (url) => {
      if (url.endsWith(".mod")) {
        modRequests++;
        return mockResponse(404, "");
      }
      if (url.endsWith("/list")) return mockResponse(200, "v1.0.0\n");
      return mockResponse(200, JSON.stringify({ Version: "v1.0.0", Time: "2024-01-01T00:00:00Z" }));
    };
    const modules = Array.from({ length: 200 }, (_, i) => ({
      name: `example.com/m${i}`,
      version: "v1.0.0",
    }));
    const results = await resolveDependencies(modules, {
      followTransitive: false,
      withRequirements: true,
    });
    assert.equal(results.size, 200);
    assert.ok([...results.values()].every((r) => !r.error && r.requirements === null));
    assert.ok(modRequests < 30, `${modRequests} requests`);
  });
});
