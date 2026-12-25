import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  readBunLockGraph,
  readPackageLockGraph,
  readPnpmLockGraph,
  readYarnLockGraph,
} from "../../src/npm/lockGraph.js";
import { readLockGraph } from "../../src/npm/lockRegistry.js";

/** Turns a graph into plain sorted arrays that are easy to compare. */
function plain({ edges, direct, devDirect }) {
  return {
    edges: Object.fromEntries([...edges].map(([id, needs]) => [id, [...needs].sort()])),
    direct: direct && [...direct].sort(),
    dev: [...devDirect].sort(),
  };
}

describe("package-lock.json", () => {
  const packages = {
    "": {
      workspaces: ["packages/*"],
      dependencies: { a: "^1", ri: "npm:react-is@19" },
      devDependencies: { t: "^1" },
      optionalDependencies: { missing: "^1" },
    },
    "packages/web": { name: "web", version: "1.0.0", dependencies: { b: "^2" } },
    "node_modules/web": { resolved: "packages/web", link: true },
    "node_modules/a": {
      version: "1.0.0",
      dependencies: { b: "^1", web: "*" },
      peerDependencies: { t: "*", ri: "*" },
      peerDependenciesMeta: { t: { optional: true } },
    },
    "node_modules/a/node_modules/b": { version: "1.0.0", dependencies: { c: "*" } },
    "node_modules/b": { version: "2.0.0" },
    "node_modules/c": { version: "1.0.0", dependencies: { b: "^2" } },
    "node_modules/ri": { name: "react-is", version: "19.0.0" },
    "node_modules/t": { version: "1.0.0", dev: true },
  };
  const content = JSON.stringify({ lockfileVersion: 3, packages });

  it("resolves nested copies, aliases, workspaces and required peers", () => {
    assert.deepEqual(plain(readPackageLockGraph(content)), {
      edges: {
        "a@1.0.0": ["b@1.0.0", "react-is@19.0.0"],
        "b@1.0.0": ["c@1.0.0"],
        "b@2.0.0": [],
        "c@1.0.0": ["b@2.0.0"],
        "react-is@19.0.0": [],
        "t@1.0.0": [],
      },
      direct: ["a@1.0.0", "b@2.0.0", "react-is@19.0.0"],
      dev: ["t@1.0.0"],
    });
  });

  it("counts development dependencies as direct when they are listed", () => {
    const { direct, dev } = plain(readPackageLockGraph(content, true));
    assert.ok(direct.includes("t@1.0.0"));
    assert.deepEqual(dev, []);
  });

  it("reads v1, which does not mark direct dependencies", () => {
    const dependencies = {
      a: {
        version: "1.0.0",
        requires: { b: "^1", c: "*" },
        dependencies: { b: { version: "1.0.0", requires: { c: "*" } } },
      },
      b: { version: "2.0.0" },
      c: { version: "npm:real-c@3.0.0", requires: { b: "^2" } },
    };
    const graph = plain(readPackageLockGraph(JSON.stringify({ lockfileVersion: 1, dependencies })));
    assert.equal(graph.direct, null);
    assert.deepEqual(graph.edges, {
      "a@1.0.0": ["b@1.0.0", "real-c@3.0.0"],
      "b@1.0.0": ["real-c@3.0.0"],
      "b@2.0.0": [],
      "real-c@3.0.0": ["b@2.0.0"],
    });
  });

  it("ignores absurdly long install locations", () => {
    const deep = "node_modules/a/".repeat(20_000) + "node_modules/b";
    const lock = { lockfileVersion: 3, packages: { ...packages, [deep]: { version: "9.0.0" } } };
    assert.equal(readPackageLockGraph(JSON.stringify(lock)).edges.has("b@9.0.0"), false);
  });
});

describe("pnpm-lock.yaml", () => {
  const expected = {
    edges: { "@s/a@1.0.0": ["b@2.0.0", "react-is@19.0.0"], "b@2.0.0": [], "react-is@19.0.0": [] },
    direct: ["@s/a@1.0.0"],
    dev: ["b@2.0.0"],
  };

  it("reads v9 with importers, peer suffixes, aliases and workspace links", () => {
    const lock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@s/a':
        specifier: ^1
        version: 1.0.0(b@2.0.0)
      web:
        specifier: workspace:*
        version: link:packages/web
    devDependencies:
      b:
        specifier: ^2
        version: 2.0.0

packages:

  '@s/a@1.0.0':
    resolution: {integrity: sha512-a}
    peerDependencies:
      ignored: '*'

snapshots:

  '@s/a@1.0.0(b@2.0.0)':
    dependencies:
      b: 2.0.0
    optionalDependencies:
      ri: react-is@19.0.0

  b@2.0.0: {}

  react-is@19.0.0: {}
`;
    assert.deepEqual(plain(readPnpmLockGraph(lock)), expected);
  });

  it("reads v6 without importers", () => {
    const lock = `lockfileVersion: '6.0'

dependencies:
  '@s/a':
    specifier: ^1
    version: 1.0.0(b@2.0.0)

devDependencies:
  b:
    specifier: ^2
    version: 2.0.0

packages:

  /@s/a@1.0.0(b@2.0.0):
    resolution: {integrity: sha512-a}
    peerDependencies:
      ignored: '*'
    dependencies:
      b: 2.0.0
      ri: /react-is@19.0.0
    dev: false

  /b@2.0.0:
    resolution: {integrity: sha512-b}

  /react-is@19.0.0:
    resolution: {integrity: sha512-c}
`;
    assert.deepEqual(plain(readPnpmLockGraph(lock)), expected);
  });

  it("reads v5 with importers", () => {
    const lock = `lockfileVersion: 5.4

importers:

  .:
    specifiers:
      '@s/a': ^1
    dependencies:
      '@s/a': 1.0.0
    devDependencies:
      b: 2.0.0

packages:

  /@s/a/1.0.0:
    dependencies:
      b: 2.0.0
      ri: /react-is/19.0.0

  /b/2.0.0:
    dev: true

  /react-is/19.0.0:
    dev: false
`;
    assert.deepEqual(plain(readPnpmLockGraph(lock)), expected);
  });
});

describe("bun.lock", () => {
  it("resolves nested locations, scoped parents, aliases and workspaces", () => {
    const lock = {
      workspaces: {
        "": { name: "app", dependencies: { "@s/a": "^1", web: "workspace:*" }, devDependencies: { t: "1" } },
        "packages/web": { name: "web", dependencies: { b: "^1" } },
      },
      packages: {
        "@s/a": ["@s/a@1.0.0", "", { dependencies: { b: "^2" }, peerDependencies: { t: "*" }, optionalPeers: ["t"] }, "x"],
        b: ["b@1.0.0", "", {}, "x"],
        "@s/a/b": ["b@2.0.0", "", { dependencies: { ri: "*" } }, "x"],
        ri: ["ri@npm:react-is@19.0.0", "", {}, "x"],
        t: ["t@1.0.0", "", {}, "x"],
        web: ["web@workspace:packages/web"],
      },
    };
    assert.deepEqual(plain(readBunLockGraph(JSON.stringify(lock))), {
      edges: {
        "@s/a@1.0.0": ["b@2.0.0"],
        "b@1.0.0": [],
        "b@2.0.0": ["react-is@19.0.0"],
        "react-is@19.0.0": [],
        "t@1.0.0": [],
      },
      direct: ["@s/a@1.0.0", "b@1.0.0"],
      dev: ["t@1.0.0"],
    });
  });
});

describe("yarn.lock", () => {
  it("reads Classic, where direct dependencies are unknown", () => {
    const lock = `# yarn lockfile v1


"@s/a@^1.0.0", "@s/a@^1.1.0":
  version "1.1.0"
  dependencies:
    b "^2.0.0"
    "ri" "npm:react-is@^19"
    replaced "^1.0.0"

b@^2.0.0:
  version "2.0.0"

replaced@5.0.0:
  version "5.0.0"

"ri@npm:react-is@^19":
  version "19.0.0"
`;
    assert.deepEqual(plain(readYarnLockGraph(lock)), {
      edges: {
        "@s/a@1.1.0": ["b@2.0.0", "react-is@19.0.0", "replaced@5.0.0"],
        "b@2.0.0": [],
        "replaced@5.0.0": [],
        "react-is@19.0.0": [],
      },
      direct: null,
      dev: [],
    });
  });

  it("reads Berry, using workspaces as the source of direct dependencies", () => {
    const lock = `__metadata:
  version: 8

"@s/a@npm:^1.0.0, @s/a@npm:^1.1.0":
  version: 1.1.0
  resolution: "@s/a@npm:1.1.0"
  dependencies:
    b: "npm:^2.0.0"
  peerDependencies:
    c: "*"
  languageName: node
  linkType: hard

"b@npm:^2.0.0":
  version: 2.0.0
  resolution: "b@npm:2.0.0"
  linkType: hard

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    "@s/a": "npm:^1.0.0"
  linkType: soft
`;
    assert.deepEqual(plain(readYarnLockGraph(lock)), {
      edges: { "@s/a@1.1.0": ["b@2.0.0"], "b@2.0.0": [] },
      direct: ["@s/a@1.1.0"],
      dev: [],
    });
  });
});

describe("readLockGraph", () => {
  it("returns null instead of failing on unusable input", () => {
    assert.equal(readLockGraph("package-lock.json", "{", false), null);
    assert.equal(readLockGraph("unknown.lock", "{}", false), null);
  });
});

describe("local, git and patched packages", () => {
  it("does not count the dependencies of a file: package as direct", () => {
    const packages = {
      "": { dependencies: { foo: "file:../foo" } },
      "../foo": { version: "1.0.0", dependencies: { b: "*" } },
      "../foo/node_modules/b": { version: "2.0.0" },
      "node_modules/foo": { resolved: "../foo", link: true },
    };
    const graph = plain(readPackageLockGraph(JSON.stringify({ lockfileVersion: 3, packages })));
    assert.deepEqual(graph.direct, ["foo@1.0.0"]);
    assert.deepEqual(graph.edges["foo@1.0.0"], ["b@2.0.0"]);
  });

  it("tells a file: package from a workspace in the same repository", () => {
    const packages = {
      "": { workspaces: ["packages/*"], dependencies: { foo: "file:libs/foo" } },
      "libs/foo": { version: "1.0.0", dependencies: { b: "*" } },
      "packages/web": { version: "1.0.0", dependencies: { c: "*" } },
      "node_modules/foo": { resolved: "libs/foo", link: true },
      "node_modules/web": { resolved: "packages/web", link: true },
      "node_modules/b": { version: "2.0.0" },
      "node_modules/c": { version: "3.0.0" },
    };
    const graph = plain(readPackageLockGraph(JSON.stringify({ lockfileVersion: 3, packages })));
    assert.deepEqual(graph.direct, ["c@3.0.0", "foo@1.0.0"]);
    assert.deepEqual(graph.edges["foo@1.0.0"], ["b@2.0.0"]);
  });

  it("does not count the dependencies of a Yarn Berry portal as direct", () => {
    const lock = `__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    foo: "portal:../foo"
  linkType: soft

"b@npm:^1.0.0":
  version: 1.0.0
  resolution: "b@npm:1.0.0"
  linkType: hard

"foo@portal:../foo::locator=app%40workspace%3A.":
  version: 0.0.0-use.local
  resolution: "foo@portal:../foo::locator=app%40workspace%3A."
  dependencies:
    b: "npm:^1.0.0"
  linkType: soft
`;
    const graph = plain(readYarnLockGraph(lock));
    assert.deepEqual(graph.direct, ["foo@0.0.0-use.local"]);
    assert.deepEqual(graph.edges["foo@0.0.0-use.local"], ["b@1.0.0"]);
  });

  it("reads very long pnpm keys, which YAML writes on a line of their own", () => {
    const lock = `lockfileVersion: '9.0'

snapshots:

  a@1.0.0: {}

  ? z@1.0.0(peer@1.0.0)
  : dependencies:
      b: 1.0.0
    optionalDependencies:
      c: 1.0.0

  b@1.0.0: {}
`;
    const { edges } = plain(readPnpmLockGraph(lock));
    assert.deepEqual(edges, { "a@1.0.0": [], "b@1.0.0": [], "z@1.0.0": ["b@1.0.0", "c@1.0.0"] });
  });

  it("does not confuse a project with a package of the same name in bun.lock", () => {
    const lock = {
      workspaces: { "": { name: "eslint", dependencies: { eslint: "^9", debug: "^2" } } },
      packages: {
        eslint: ["eslint@9.0.0", "", { dependencies: { debug: "^4" } }, "x"],
        debug: ["debug@2.0.0", "", {}, "x"],
        "eslint/debug": ["debug@4.0.0", "", {}, "x"],
      },
    };
    const { direct } = plain(readBunLockGraph(JSON.stringify(lock)));
    assert.deepEqual(direct, ["debug@2.0.0", "eslint@9.0.0"]);
  });

  for (const [version, bar] of [["5.4", "/bar/1.0.0"], ["'6.0'", "/bar@1.0.0"]]) {
    for (const key of ["github.com/acme/foo/abc123", "file:foo"]) {
      it(`keeps links below ${key} in pnpm v${version}`, () => {
        const lock = `lockfileVersion: ${version}

dependencies:
  foo: ${key}

packages:

  ${key}:
    resolution: {tarball: https://x.invalid/a}
    dependencies:
      bar: 1.0.0

  ${bar}:
    dev: false
`;
        const { direct, edges } = plain(readPnpmLockGraph(lock));
        assert.equal(direct.length, 1);
        assert.deepEqual(edges[direct[0]], ["bar@1.0.0"]);
      });
    }
  }

  it("finds a local Yarn Berry patch next to another version", () => {
    const lock = `__metadata:
  version: 8

"a@npm:^1.0.0":
  version: 1.0.0
  resolution: "a@npm:1.0.0"
  linkType: hard

"a@patch:a@npm%3A2.0.0#~/a.patch::locator=app%40workspace%3A.":
  version: 2.0.0
  resolution: "a@patch:a@npm%3A2.0.0#~/a.patch::version=2.0.0&hash=1&locator=app%40workspace%3A."
  linkType: hard

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    a: "patch:a@npm%3A2.0.0#~/a.patch"
  linkType: soft
`;
    assert.deepEqual(plain(readYarnLockGraph(lock)).direct, ["a@2.0.0"]);
  });

  it("leaves development packages of a v1 lock file out unless they are listed", () => {
    const dependencies = {
      lodash: { version: "4.0.0" },
      mocha: { version: "1.0.0", dev: true, requires: { lodash: "*" } },
    };
    const lock = JSON.stringify({ lockfileVersion: 1, dependencies });
    assert.deepEqual(plain(readPackageLockGraph(lock)).edges, { "lodash@4.0.0": [] });
    assert.deepEqual(plain(readPackageLockGraph(lock, true)).edges["mocha@1.0.0"], ["lodash@4.0.0"]);
  });
});

describe("crafted lock files", () => {
  const names = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, "*"]));
  const range = (n, entry) => Array.from({ length: n }, (_, i) => entry(i));
  const lockV3 = (packages) => JSON.stringify({ lockfileVersion: 3, packages });
  const nestedV1 = range(500, () => 0).reduce((inner) => ({ a: { version: "1.0.0", dependencies: inner } }), {
    z: { version: "1.0.0", requires: names(20_000) },
  });

  const cases = {
    "bun.lock with one very deep location": () =>
      readBunLockGraph(
        JSON.stringify({ packages: { ["a/".repeat(999) + "a"]: ["a@1.0.0", "", { dependencies: names(20_000) }] } }),
      ),
    "bun.lock with a very long workspace name": () =>
      readBunLockGraph(
        JSON.stringify({ workspaces: { w: { name: "a/".repeat(500_000), dependencies: { a: "*" } } }, packages: {} }),
      ),
    "package-lock with one deep location": () =>
      readPackageLockGraph(
        lockV3({ [range(130, () => "node_modules/a").join("/")]: { version: "1.0.0", dependencies: names(100_000) } }),
      ),
    "package-lock with many copies of one package": () =>
      readPackageLockGraph(
        lockV3(
          Object.fromEntries(
            range(20_000, (i) => [`node_modules/n${i}`, { name: "x", version: "1.0.0", dependencies: { [`n${i + 1}`]: "*" } }]).concat(
              range(20_000, (i) => [`node_modules/m${i}`, { name: "x", version: "1.0.0", dependencies: { [`m${i + 1}`]: "*" } }]),
            ),
          ),
        ),
      ),
    "package-lock v1 with very deep nesting": () =>
      readPackageLockGraph(JSON.stringify({ lockfileVersion: 1, dependencies: nestedV1 })),
    "yarn.lock with many equal entries": () =>
      readYarnLockGraph(
        "# yarn lockfile v1\n\n" +
          range(20_000, (i) => `a@${i}:\n  version "1.0.0"\n  dependencies:\n    b${i} "1"\n\nb${i}@1:\n  version "1.0.0"\n`).join("\n"),
      ),
  };
  for (const [name, read] of Object.entries(cases)) {
    it(`reads a ${name} quickly`, () => {
      const start = performance.now();
      read();
      assert.ok(performance.now() - start < 5000);
    });
  }
});
