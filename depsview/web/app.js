/**
 * Minimal browser boot shell for depsview.
 * Handles form tabs, saved preferences, one-click examples and file drop/pick
 * with zero static imports; loads `./analysis.js` lazily on first submission.
 */

/**
 * Loads a lazy local ES module and converts browser chunk-fetch failures
 * (such as an open tab left across a JS deployment) into an actionable message.
 * @template T
 * @param {() => Promise<T>} loader - zero-arg wrapper around a static-string `import()`
 * @returns {Promise<T>}
 */
export async function importLocal(loader) {
  try {
    return await loader();
  } catch (err) {
    if (err instanceof TypeError) {
      throw new Error(
        "Could not load app module — a newer version may have been deployed. Reload the page and try again.",
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * One-click example presets shown below the input so first-time visitors can
 * inspect a live dependency tree without hunting for a repo or lock file.
 */
const EXAMPLE_PRESETS = Object.freeze({
  "express-npm": Object.freeze({
    mode: "packages",
    ecosystem: "npm",
    value: "express",
    depsDev: false,
  }),
  "minimist-vuln": Object.freeze({
    mode: "packages",
    ecosystem: "npm",
    value: "minimist@0.0.8",
    depsDev: true,
  }),
  "requests-pypi": Object.freeze({
    mode: "packages",
    ecosystem: "python",
    value: "requests",
    depsDev: false,
  }),
  "express-repo": Object.freeze({
    mode: "github",
    ecosystem: "all",
    value: "https://github.com/expressjs/express",
    depsDev: false,
  }),
});

/**
 * Returns a fresh copy of a named one-click example preset, or null if unknown.
 * @param {string} id - value from a button's `data-example` attribute
 * @returns {{ mode: 'github'|'packages', ecosystem: 'all'|'npm'|'python'|'go'|'rust', value: string, depsDev: boolean }|null}
 */
export function getExamplePreset(id) {
  const preset = Object.hasOwn(EXAMPLE_PRESETS, id) ? EXAMPLE_PRESETS[id] : null;
  return preset ? { ...preset } : null;
}

const MAX_PROGRESS_LINES = 200;

if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const form = $("form");
  const urlInput = $("url-input");
  const urlRow = $("url-row");
  const pkgInput = $("pkg-input");
  const pkgRow = $("pkg-row");
  const pkgSubmitBtn = $("pkg-submit-btn");
  const pasteInput = $("paste-input");
  const pasteRow = $("paste-row");
  const pasteSubmitBtn = $("paste-submit-btn");
  const pasteFileInput = $("paste-file");
  const pasteFileName = $("paste-file-name");
  const ecoAllOption = $("eco-all-option");
  const tokenInput = $("token-input");
  const rememberTokenCb = $("remember-token");
  const storageNote = $("storage-note");
  const depsDevEnableCb = $("depsdev-enable");
  const includeTestsCb = $("include-tests");
  const submitBtn = $("submit-btn");
  const errorDiv = $("error");
  const progressDiv = $("progress");
  const resultsDiv = $("results");
  const outputPane = $("output");

  const TOKEN_STORAGE_KEY = "depsview.github_token";
  const DEPSDEV_ENABLED_STORAGE_KEY = "depsview.depsdev_enabled";

  const PKG_PLACEHOLDERS = {
    npm: "eslint, eslint@9, @babel/core  or  https://github.com/owner/repo",
    python: "requests, flask>=2.0, django==4.2  or  https://github.com/owner/repo",
    go: "github.com/gin-gonic/gin, github.com/go-chi/chi  or  https://github.com/owner/repo",
    rust: "serde, tokio@1, clap@^4.5  or  https://github.com/owner/repo",
  };

  function applyRowVisibility() {
    const mode = form.elements["input-source"].value;
    const eco = form.elements["ecosystem"].value;
    urlRow.hidden = !(mode === "github" && eco === "all");
    pkgRow.hidden = !(mode !== "paste" && eco !== "all");
    pasteRow.hidden = mode !== "paste";
    if (eco !== "all") pkgInput.placeholder = PKG_PLACEHOLDERS[eco] ?? "";
  }

  function applyInputSource(mode) {
    ecoAllOption.hidden = mode !== "github";
    const ecoRadios = form.elements["ecosystem"];
    if (mode !== "github" && ecoRadios.value === "all") ecoRadios.value = "npm";
    applyRowVisibility();
  }

  document.querySelectorAll('[name="ecosystem"]').forEach((radio) => {
    radio.addEventListener("change", applyRowVisibility);
  });
  document.querySelectorAll('[name="input-source"]').forEach((radio) => {
    radio.addEventListener("change", () => applyInputSource(radio.value));
  });

  applyInputSource(form.elements["input-source"].value);

  let oneShotDepsDev = false;

  document.querySelectorAll("[data-example]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (submitBtn.disabled) return;
      const preset = getExamplePreset(btn.dataset.example);
      if (!preset) return;
      form.elements["input-source"].value = preset.mode;
      applyInputSource(preset.mode);
      form.elements["ecosystem"].value = preset.ecosystem;
      applyRowVisibility();
      if (preset.mode === "github" && preset.ecosystem === "all") urlInput.value = preset.value;
      else pkgInput.value = preset.value;
      oneShotDepsDev = preset.depsDev;
      form.requestSubmit();
    });
  });

  function setSubmitting(disabled) {
    submitBtn.disabled = disabled;
    pkgSubmitBtn.disabled = disabled;
    pasteSubmitBtn.disabled = disabled;
  }

  function syncStorageNote() {
    storageNote.hidden = !rememberTokenCb.checked;
  }

  const savedToken = localStorage.getItem(TOKEN_STORAGE_KEY);
  if (savedToken) {
    tokenInput.value = savedToken;
    rememberTokenCb.checked = true;
    syncStorageNote();
  }

  rememberTokenCb.addEventListener("change", () => {
    syncStorageNote();
    if (rememberTokenCb.checked) {
      const token = tokenInput.value.trim();
      if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  });

  // Socket.dev support was removed: delete any API key an earlier version saved.
  for (const key of ["depsview.socket_key", "depsview.socket_org", "depsview.socket_enabled"]) {
    localStorage.removeItem(key);
  }

  depsDevEnableCb.checked = localStorage.getItem(DEPSDEV_ENABLED_STORAGE_KEY) === "1";
  depsDevEnableCb.addEventListener("change", () => {
    if (depsDevEnableCb.checked) localStorage.setItem(DEPSDEV_ENABLED_STORAGE_KEY, "1");
    else localStorage.removeItem(DEPSDEV_ENABLED_STORAGE_KEY);
  });

  let progressLines = [];
  let progressFrame = null;

  function appendProgress(text) {
    progressDiv.hidden = false;
    progressLines = [...progressLines, ...text.split("\n").filter(Boolean)].slice(
      -MAX_PROGRESS_LINES,
    );
    progressFrame ??= requestAnimationFrame(() => {
      progressFrame = null;
      progressDiv.textContent = progressLines.join("\n");
      progressDiv.scrollTop = progressDiv.scrollHeight;
    });
  }

  function clearProgress() {
    progressLines = [];
    progressDiv.hidden = true;
    progressDiv.textContent = "";
  }

  function showOutput() {
    outputPane.scrollIntoView({ block: "start" });
  }

  function showError(message) {
    errorDiv.textContent = message;
    errorDiv.hidden = false;
  }

  async function loadPasteFile(file) {
    errorDiv.hidden = true;
    try {
      pasteInput.value = await file.text();
    } catch (err) {
      showError(`Could not read ${file.name}: ${err.message}`);
      showOutput();
      return;
    }
    pasteInput.scrollTop = 0;
    pasteFileName.textContent = file.name;
    const prevEco = form.elements["ecosystem"].value;
    try {
      const { detectEcosystems } = await importLocal(() => import("./src/ecosystems.js"));
      const [ecosystem = null] = detectEcosystems((name) => name === file.name);
      if (
        ecosystem &&
        pasteFileName.textContent === file.name &&
        form.elements["ecosystem"].value === prevEco
      ) {
        form.elements["ecosystem"].value = ecosystem;
        applyRowVisibility();
      }
    } catch {
      // Non-fatal: the file is already loaded in the textarea.
    }
  }

  pasteFileInput.addEventListener("change", async () => {
    const [file] = pasteFileInput.files;
    if (file) await loadPasteFile(file);
    pasteFileInput.value = "";
  });
  pasteInput.addEventListener("input", () => {
    pasteFileName.textContent = "";
  });
  document.addEventListener("dragover", (e) => {
    if (pasteRow.hidden || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    pasteRow.classList.add("drop-target");
  });
  document.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) pasteRow.classList.remove("drop-target");
  });
  document.addEventListener("drop", async (e) => {
    pasteRow.classList.remove("drop-target");
    if (pasteRow.hidden || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    const [file] = e.dataTransfer.files;
    if (file) await loadPasteFile(file);
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();

    errorDiv.hidden = true;
    errorDiv.textContent = "";
    clearProgress();
    resultsDiv.hidden = true;
    resultsDiv.replaceChildren();

    const token = tokenInput.value.trim();
    if (rememberTokenCb.checked && token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);

    const depsDevActive = depsDevEnableCb.checked || oneShotDepsDev;
    oneShotDepsDev = false;

    // Snapshot all editable form inputs before awaiting the lazy analysis module.
    const submission = {
      inputSource: form.elements["input-source"].value,
      ecosystemFilter: form.elements["ecosystem"].value,
      urlText: urlInput.value.trim(),
      pkgText: pkgInput.value.trim(),
      pasteText: pasteInput.value.trim(),
      token,
      includeTests: includeTestsCb.checked,
      depsDevActive,
      resultsDiv,
      progressDiv,
      appendProgress,
      showError,
      showOutput,
    };

    setSubmitting(true);
    showOutput();

    try {
      const { runAnalysis } = await importLocal(() => import("./analysis.js"));
      await runAnalysis(submission);
    } catch (err) {
      showError(err.message);
    } finally {
      setSubmitting(false);
    }
  });
}
