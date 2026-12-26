import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readPnpmLockGraph } from "../../src/npm/lockGraph.js";
import {
  getPnpmNote,
  getPnpmWarning,
  parsePnpmDangerousDeps,
  parsePnpmLock,
} from "../../src/npm/pnpmLockParser.js";
import { nextDirectDependencies, splitPnpmLock } from "../../src/npm/pnpmNextLock.js";
import { detectPastedFormat, parsePastedDependencies } from "../../src/pastedDepsParser.js";

/** First document of a real file: pnpm pins its own version there. */
const ENV_DOCUMENT = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.30.1
        version: 12.30.1

packages:

  pnpm@12.30.1:
    resolution: {integrity: sha512-x}

snapshots:

  pnpm@12.30.1: {}

---
`;

/** Written the way pnpm 12 does it: tabs and trailing commas. */
const LOCK = `{
	"lockfileVersion": "13.0",

	"settings": {
		"catalogs": {
			"default": {
				"react": {
					"specifier": "^18.3.1",
					"version": "18.3.1",
				},
				"ri": {
					"specifier": "npm:react-is@^18.3.1",
					"version": "18.3.1",
				},
			},
			"old": {
				"scheduler": "0.20.2",
			},
		},
	},

	"projects": {
		".": {
			"dependencies": {
				"local": {
					"specifier": "file:./local",
					"version": "file:local",
				},
				"react": "catalog:",
				"ri": "catalog:",
				"ri17": "npm:react-is@17.0.2",
				"scheduler": "catalog:old",
			},
			"devDependencies": {
				"debug": "4.3.7",
				"glob": "10.4.5",
			},
		},

		"packages/app": {
			"dependencies": {
				"debug": "4.3.7",
				"lib": "workspace:*",
			},
		},

		"packages/lib": {
			"name": "lib",
			"optionalDependencies": {
				"plugin": {
					"specifier": "^1.0.0",
					"version": "1.0.0",
				},
			},
		},
	},

	"packages": {
		"debug@4.3.7": {
			"integrity": "sha512-x",
			"engines": {"node": ">=6.0"},
			"peerDependencies": {
				"supports-color": {
					"specifier": "*",
					"optional": true,
				},
			},
			"dependencies": {
				"ms": "2.1.3",
			},
		},

		"glob@10.4.5": {
			"integrity": "sha512-x",
		},

		"local@file:local": {
			"dependencies": {
				"ms": {
					"specifier": "^2.1.3",
					"version": "2.1.3",
				},
			},
		},

		"ms@2.1.3": {
			"integrity": "sha512-x",
		},

		"plugin@1.0.0(patch_hash=abc)": {
			"integrity": "sha512-x",
			"dependencies": {
				"width-cjs": "ms@2.1.3",
			},
			"snapshots": [
				{
					"peerDependencies": {
						"react": {
							"version": "18.3.1",
						},
						"scheduler": {
							"version": "0.20.2",
							"below": true,
						},
					},
				},
				{
					"optionalDependencies": {
						"react-is": {
							"version": "17.0.2",
							"with": {"react": "18.3.1"},
						},
					},
				},
			],
		},

		"react-is@17.0.2": {
			"integrity": "sha512-x",
		},

		"react-is@18.3.1": {
			"integrity": "sha512-x",
		},

		"react@18.3.1": {
			"integrity": "sha512-x",
		},

		"scheduler@0.20.2": {
			"integrity": "sha512-x",
		},
	},
}
`;

/**
 * @param {Array<{ name: string, version: string }>} deps
 * @returns {string[]} sorted package ids
 */
const ids = (deps) => deps.map((d) => `${d.name}@${d.version}`).sort();

/**
 * Writes a version 13 file with the given sections.
 * @param {object} sections
 * @returns {string}
 */
const lockOf = (sections) => JSON.stringify({ lockfileVersion: "13.0", ...sections });

describe("pnpm-lock.yaml v13 — package list", () => {
  it("lists all packages from the registry", () => {
    assert.deepEqual(ids(parsePnpmLock(LOCK, true)), [
      "debug@4.3.7",
      "glob@10.4.5",
      "ms@2.1.3",
      "plugin@1.0.0",
      "react-is@17.0.2",
      "react-is@18.3.1",
      "react@18.3.1",
      "scheduler@0.20.2",
    ]);
  });

  it("leaves out packages that are only development dependencies", () => {
    const names = parsePnpmLock(LOCK).map((d) => d.name);
    assert.ok(!names.includes("glob"));
    assert.ok(names.includes("debug"), "a production dependency of another project");
  });

  it("combines it with the YAML document before it", () => {
    const deps = ids(parsePnpmLock(ENV_DOCUMENT + LOCK, true));
    assert.equal(deps.length, 9);
    assert.ok(deps.includes("pnpm@12.30.1"));
  });

  it("reads files with Windows line endings", () => {
    const deps = parsePnpmLock((ENV_DOCUMENT + LOCK).replaceAll("\n", "\r\n"), true);
    assert.equal(deps.length, 9);
  });

  it("reads two JSON-style documents", () => {
    const env = lockOf({ packages: { "pnpm@13.0.0": { integrity: "sha512-x" } } });
    assert.equal(parsePnpmLock(`---\n${env}\n---\n${LOCK}`, true).length, 9);
  });

  it("gives an error for a partial copy instead of a partial list", () => {
    assert.throws(() => parsePnpmLock(LOCK.slice(0, 1500)), /incomplete or damaged/);
  });

  it("ignores values of the wrong type", () => {
    const lock = lockOf({
      settings: { catalogs: [1] },
      projects: { ".": null, a: { dependencies: { x: 1, y: null, z: "catalog:" } } },
      packages: { "a@1.0.0": null, "b@1.0.0": { snapshots: [null], dependencies: { c: 5 } }, d: {} },
    });
    assert.deepEqual(ids(parsePnpmLock(lock)), ["a@1.0.0", "b@1.0.0"]);
    assert.equal(readPnpmLockGraph(lock).direct.size, 0);
    assert.deepEqual(ids(parsePnpmLock("{}")), []);
  });
});

describe("pnpm-lock.yaml — sources other than the public registry", () => {
  const lock = lockOf({
    packages: {
      "@corp/x@corp:1.2.3": { integrity: "sha512-x" },
      "node@tool:24.1.0": { resolution: { type: "variations", variants: [] } },
      "jq@aqua:jqlang/jq@1.8.2": {},
      "local@file:local": {},
      "from-git@https://git.invalid/a.git#abc": { resolution: { type: "git", commit: "abc" } },
      "from-url@https://files.invalid/a.tgz": {
        resolution: { tarball: "https://files.invalid/a.tgz" },
      },
      "odd@1.0.0": { resolution: { type: "something-new" } },
      "ok@1.0.0": { integrity: "sha512-x" },
    },
  });

  it("reports them and does not look them up", async () => {
    const result = await parsePastedDependencies(lock, "npm");
    assert.deepEqual(ids(result.deps), ["ok@1.0.0"]);
    assert.deepEqual(result.privatePkgs, [
      { name: "from-url", url: "https://files.invalid/a.tgz" },
    ]);
    assert.deepEqual(
      Object.fromEntries(result.dangerousDeps.map((d) => [d.name, d.reason])),
      {
        "@corp/x": 'other registry ("corp")',
        node: "tool installed by pnpm (tool)",
        jq: "tool installed by pnpm (aqua)",
        local: "local folder (resolution.type: directory)",
        "from-git": "git source (resolution.type: git)",
        odd: "other source (resolution.type: something-new)",
      },
    );
  });

  it("does the same for YAML files (v12)", () => {
    const yaml = `lockfileVersion: '12.0'

packages:

  '@corp/x@corp:1.2.3':
    resolution: {integrity: sha512-x}

  node@runtime:24.1.0:
    resolution: {type: variations, variants: []}

  ok@1.0.0:
    resolution: {integrity: sha512-x}
`;
    assert.deepEqual(ids(parsePnpmLock(yaml)), ["ok@1.0.0"]);
    assert.deepEqual(parsePnpmDangerousDeps(yaml), [
      { name: "@corp/x", spec: "corp:1.2.3", reason: 'other registry ("corp")' },
      { name: "node", spec: "runtime:24.1.0", reason: "tool installed by pnpm (runtime)" },
    ]);
  });
});

describe("pnpm-lock.yaml — unusual spellings", () => {
  const yaml = (head, details) =>
    `${head}\n\npackages:\n\n  '@corp/x@corp:1.2.3':\n${details}\n  ok@1.0.0:\n    resolution: {integrity: sha512-x}\n`;
  const plain = "    resolution: {integrity: sha512-x}\n";

  for (const [label, content] of [
    ["no resolution", yaml("lockfileVersion: '12.0'", "    integrity: sha512-x\n")],
    ["no details at all", yaml("lockfileVersion: '12.0'", "")],
    ["a byte order mark", yaml("\uFEFFlockfileVersion: '12.0'", plain)],
    ["a quoted version key", yaml(`"lockfileVersion": '12.0'`, plain)],
    ["no version", yaml("settings:", plain)],
    ["an npm tarball", yaml("lockfileVersion: '12.0'", "    resolution: {tarball: https://registry.npmjs.org/x.tgz}\n")],
    ["a comment before it", yaml("lockfileVersion: '12.0'", plain).replace("packages:\n", "packages:\n# note\n")],
    ["quoted section names", yaml("lockfileVersion: '12.0'", plain).replace("packages:", '"packages":')],
  ]) {
    it(`never looks up a package from a named registry: ${label}`, async () => {
      assert.deepEqual(ids(parsePnpmLock(content, true)), ["ok@1.0.0"]);
      assert.deepEqual(
        parsePnpmDangerousDeps(content).map((d) => d.name),
        ["@corp/x"],
      );
    });
  }

  it("reads a resolution written over several lines", () => {
    const lock = `lockfileVersion: '9.0'

packages:

  a@https://files.invalid/a.tgz:
    resolution:
      integrity: sha512-x
      tarball: https://files.invalid/a.tgz

  b@1.0.0:
    resolution:
      type: git
      commit: abc
`;
    assert.deepEqual(parsePnpmLock(lock), [
      {
        name: "a",
        version: "https://files.invalid/a.tgz",
        resolved: "https://files.invalid/a.tgz",
      },
    ]);
    assert.equal(parsePnpmDangerousDeps(lock)[0].reason, "git source (resolution.type: git)");
  });

  it("reads a resolution in braces below its key", async () => {
    const lock = `lockfileVersion: '9.0'

packages:

  "@corp/x@1.2.3":
    resolution:
      { tarball: https://npm.corp.invalid/@corp/x/-/x-1.2.3.tgz }

  g@1.0.0:
    resolution:
      {
        commit: abc,
        "type": git,
      }
`;
    const { deps, privatePkgs, dangerousDeps } = await parsePastedDependencies(lock, "npm");
    assert.deepEqual(deps, []);
    assert.deepEqual(
      privatePkgs.map((p) => p.name),
      ["@corp/x"],
    );
    assert.equal(dangerousDeps[0].reason, "git source (resolution.type: git)");
  });

  for (const [version, key] of [
    ["5.4", "npm.corp.invalid/@corp/x/1.2.3"],
    ["'6.0'", "npm.corp.invalid/@corp/x@1.2.3"],
  ]) {
    it(`does not look up packages with a registry host in the key: v${version}`, () => {
      const lock = `lockfileVersion: ${version}\n\npackages:\n\n  ${key}:\n    resolution: {integrity: sha512-x}\n`;
      assert.deepEqual(parsePnpmLock(lock), []);
      assert.equal(parsePnpmDangerousDeps(lock)[0].reason, 'other registry ("npm.corp.invalid")');
    });
  }

  it("keeps a v6 version that only some peer variants need for development", () => {
    const entry = (peer, dev) =>
      `  /a@1.0.0(${peer}):\n    resolution: {integrity: sha512-x}\n    dev: ${dev}\n\n`;
    const head = "lockfileVersion: '6.0'\n\npackages:\n\n";
    assert.equal(parsePnpmLock(head + entry("p@1.0.0", true) + entry("p@2.0.0", false)).length, 1);
    assert.equal(parsePnpmLock(head + entry("p@1.0.0", true)).length, 0);
  });

  it("reads version 13 after a comment", () => {
    assert.equal(parsePnpmLock(`# generated\n\n# twice\n${LOCK}`, true).length, 8);
    assert.equal(parsePnpmLock(`--- # main\n${LOCK}`, true).length, 8);
  });

  it("does not call a direct URL a registry", () => {
    const lock = lockOf({ packages: { "a@https://files.invalid/a.tgz": {} } });
    assert.equal(parsePnpmDangerousDeps(lock)[0].reason, "direct URL");
  });

  it("reads version 13 with a byte order mark or text after the separator", () => {
    assert.equal(parsePnpmLock(`\uFEFF${LOCK}`, true).length, 8);
    assert.equal(parsePnpmLock(`--- ${LOCK}`, true).length, 8);
    assert.equal(parsePnpmLock(`${LOCK}---`, true).length, 8);
    assert.equal(detectPastedFormat(`\uFEFF${LOCK}`, "npm"), "pnpm-lock.yaml");
  });
});

describe("pnpm-lock.yaml v13 — links", () => {
  const { edges, direct, devDirect } = readPnpmLockGraph(LOCK);

  it("finds direct dependencies through catalogs, aliases and local folders", () => {
    assert.deepEqual([...direct].sort(), [
      "debug@4.3.7",
      "local@file:local",
      "plugin@1.0.0",
      "react-is@17.0.2",
      "react-is@18.3.1",
      "react@18.3.1",
      "scheduler@0.20.2",
    ]);
    assert.deepEqual([...devDirect].sort(), ["debug@4.3.7", "glob@10.4.5"]);
  });

  it("combines the links of all installed copies and skips peers from further down", () => {
    assert.deepEqual([...edges.get("plugin@1.0.0")].sort(), [
      "ms@2.1.3",
      "react-is@17.0.2",
      "react@18.3.1",
    ]);
  });

  it("leaves out optional peers that are not installed", () => {
    assert.deepEqual([...edges.get("debug@4.3.7")], ["ms@2.1.3"]);
  });

  it("follows links of local folders", () => {
    assert.deepEqual([...edges.get("local@file:local")], ["ms@2.1.3"]);
  });

  it("finds workspace packages that are installed as copies", () => {
    const projects = { app: { dependencies: { inj: { specifier: "workspace:*", injected: true } } } };
    const packages = { "inj@file:packages/inj": {} };
    const [found] = nextDirectDependencies({ projects, packages });
    assert.equal(found.reference, "inj@file:packages/inj");
    const linked = { projects: { ...projects, "packages/inj": { name: "inj" } }, packages };
    assert.equal(nextDirectDependencies(linked)[0].reference, null);
    const several = { projects, packages: { ...packages, "inj@file:other/inj": {} } };
    assert.equal(nextDirectDependencies(several)[0].reference, null);
  });

  it("counts pnpm itself as a direct dependency", () => {
    const lock = lockOf({ projects: { ".": { packageManagerDependencies: { pnpm: "13.0.0" } } } });
    assert.deepEqual([...readPnpmLockGraph(lock).direct], ["pnpm@13.0.0"]);
  });

  it("stays fast with crafted names", () => {
    const start = performance.now();
    const key = `a@file:${"(".repeat(200_000)}\n`;
    readPnpmLockGraph(lockOf({ projects: {}, packages: { [key]: {} } }));
    assert.ok(performance.now() - start < 1000);
  });
});

describe("pnpm-lock.yaml — unknown versions", () => {
  const warning = /does not know pnpm lock file version/;

  it("warns about versions it does not know", () => {
    assert.match(getPnpmNote("lockfileVersion: '10.0'\n"), /version 10\.0\. Packages may be missing/);
    assert.match(getPnpmNote(LOCK.replace("13.0", "14.0")), /version 14\.0/);
    assert.doesNotMatch(getPnpmNote(LOCK.replace("13.0", "14.0")), /dev-only/);
    assert.match(getPnpmNote(ENV_DOCUMENT + LOCK.replace("13.0", "14.0")), /version 14\.0/);
  });

  it("shows only plain version numbers", () => {
    for (const lockfileVersion of ["\u001b[2J99", { toString: 1, valueOf: 1 }, null, 13]) {
      assert.equal(
        getPnpmNote(JSON.stringify({ lockfileVersion, packages: {} })),
        "depsview does not know pnpm lock file version unknown. Packages may be missing from this list.",
      );
    }
  });

  it("does not warn about versions it knows", () => {
    assert.equal(getPnpmNote("lockfileVersion: 5.4\n"), null);
    for (const content of ["lockfileVersion: '9.0'\n", "lockfileVersion: '12.0'\n", LOCK]) {
      assert.doesNotMatch(getPnpmNote(content), warning);
    }
    assert.match(getPnpmNote(ENV_DOCUMENT + LOCK), /^pnpm-lock\.yaml v13 does not flag/);
  });
});

describe("pnpm-lock.yaml — question before looking packages up", () => {
  it("is asked when a package has no recorded source", async () => {
    assert.match(getPnpmWarning(LOCK), /private registry/);
    const result = await parsePastedDependencies(LOCK, "npm");
    assert.equal(result.warning, getPnpmWarning(LOCK));
    const yaml = "lockfileVersion: 5.4\n\npackages:\n\n  /a/1.0.0:\n    dev: true\n";
    assert.match(getPnpmWarning(yaml, true), /private registry/);
    assert.equal(getPnpmWarning(yaml), null, "development packages are not looked up");
  });

  it("is not asked when every source is known or nothing is looked up", () => {
    const tarball = "https://registry.npmjs.org/a/-/a-1.0.0.tgz";
    const known = { "a@1.0.0": { resolution: { tarball } }, "b@corp:1.0.0": {} };
    assert.equal(getPnpmWarning(lockOf({ packages: known })), null);
    assert.equal(getPnpmWarning(lockOf({ packages: {} })), null);
  });
});

describe("pnpm-lock.yaml v13 — pasted text", () => {
  it("is recognised with and without a document before it", () => {
    for (const content of [LOCK, `---\n${LOCK}`, ENV_DOCUMENT + LOCK, `${LOCK}---\n${LOCK}`]) {
      assert.equal(detectPastedFormat(content, "npm"), "pnpm-lock.yaml");
    }
  });

  it("is recognised when it is cut off, so that the error can say so", () => {
    assert.equal(detectPastedFormat(LOCK.slice(0, 900), "npm"), "pnpm-lock.yaml");
  });

  it("does not claim a package.json with an unrelated version field", () => {
    const content = JSON.stringify({ lockfileVersion: "1", dependencies: { lodash: "^4" } });
    assert.equal(detectPastedFormat(content, "npm"), "package.json");
  });

  it("keeps the documents apart", () => {
    const { yaml, next } = splitPnpmLock(ENV_DOCUMENT + LOCK);
    assert.match(yaml, /pnpm@12\.30\.1/);
    assert.equal(next.length, 1);
  });
});
