/**
 * Utilities for filtering Go modules by whether they are publicly accessible
 * through the Go module proxy (proxy.golang.org).
 *
 * Private modules — those whose paths start with an internal hostname not listed
 * in the public allowlist below — cannot be resolved by depsview and are silently
 * skipped. The allowlist covers all major public Go module hosting services.
 *
 * A module path is considered public when its first path segment (the hostname)
 * matches one of the known public hosts. Everything else — internal domains,
 * corporate hostnames, single-label hostnames — is treated as private.
 */

import { getGoModNote, parseGoMod, parseGoModReplaces, parseGoSum } from "./parserCore.js";

const PUBLIC_GO_HOSTS = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "golang.org",
  "gopkg.in",
  "k8s.io",
  "sigs.k8s.io",
  "go.uber.org",
  "google.golang.org",
  "cloud.google.com",
  "code.pfad.fr",
  "go.opencensus.io",
  "go.opentelemetry.io",
  "mvdan.cc",
  "honnef.co",
  "filippo.io",
  "mellium.im",
  "nhooyr.io",
  "cel.dev",
  "buf.build",
  "cuelang.org",
  "dario.cat",
  "go.etcd.io",
  "go.mongodb.org",
  "go.step.sm",
  "go.temporal.io",
  "go.yaml.in",
  "gocloud.dev",
  "gonum.org",
  "howett.net",
  "storj.io",
]);

/**
 * Returns true when a Go module path is publicly accessible via proxy.golang.org.
 * Extracts the hostname from the module path (the first slash-delimited segment)
 * and checks it against the known-public allowlist.
 * @param {string} modulePath - e.g. "github.com/gin-gonic/gin"
 * @returns {boolean}
 */
export function isPublicGoModule(modulePath) {
  if (!modulePath) return false;
  const host = modulePath.split("/")[0];
  return PUBLIC_GO_HOSTS.has(host);
}

/**
 * Splits modules into public and private ones.
 * @param {Array<{ name: string, version: string, indirect?: boolean }>} modules
 * @returns {{
 *   publicMods:   Array<{ name: string, version: string, indirect?: boolean }>,
 *   privateCount: number,
 *   privateMods:  Array<{ name: string, url: string }>
 * }} `url` is the module path
 */
export function partitionGoModules(modules) {
  const publicMods = [];
  const privateMods = [];
  for (const mod of modules) {
    if (isPublicGoModule(mod.name)) {
      publicMods.push(mod);
    } else {
      privateMods.push({ name: mod.name, url: mod.name });
    }
  }
  return { publicMods, privateCount: privateMods.length, privateMods };
}

/** Shown with the results, because go.mod and go.sum do not mark private modules. */
const PRIVATE_NOTE =
  "Go files do not say which modules are private. Modules on public hosts such as github.com were looked up, including any from private repositories.";

/**
 * Reads the content of a Go module file.
 * @param {string} filename - "go.sum" or "go.mod"
 * @param {string} content
 * @param {string|null} [modContent] - the go.mod next to a go.sum, which names replaced modules
 * @returns {{
 *   deps: Array<{ name: string, version: string, indirect?: boolean }>,
 *   source: string,
 *   note: string,
 *   privateCount: number,
 *   privatePkgs: Array<{ name: string, url: string }>,
 *   dangerousDeps: Array<{ name: string, spec: string, reason: string }>
 * }} `indirect` only for a go.mod
 */
export function readGoFile(filename, content, modContent = null) {
  const isMod = filename === "go.mod";
  const { dangerousDeps } = parseGoModReplaces((isMod ? content : modContent) ?? "");
  // A module that comes from a local folder may not exist anywhere else.
  const localNames = new Set(dangerousDeps.map((dep) => dep.name));
  const { publicMods, privateCount, privateMods } = partitionGoModules(
    (isMod ? parseGoMod(content) : parseGoSum(content)).filter((mod) => !localNames.has(mod.name)),
  );
  return {
    deps: publicMods,
    source: filename,
    note: [isMod && getGoModNote(content), publicMods.length > 0 && PRIVATE_NOTE].filter(Boolean).join(" "),
    privateCount,
    privatePkgs: privateMods,
    dangerousDeps,
  };
}
