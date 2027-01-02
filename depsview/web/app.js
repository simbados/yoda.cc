/** Minimal browser boot shell for depsview (zero static imports; lazy-loads `./analysis.js`). */

/**
 * Loads a lazy local ES module, converting stale-deploy chunk 404s into a reload message.
 * @template T
 * @param {() => Promise<T>} loader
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

const EXAMPLE_PRESETS = Object.freeze({
  "express-npm": Object.freeze({ mode: "packages", ecosystem: "npm", value: "express", depsDev: false }),
  "minimist-vuln": Object.freeze({ mode: "packages", ecosystem: "npm", value: "minimist@0.0.8", depsDev: true }),
  "requests-pypi": Object.freeze({ mode: "packages", ecosystem: "python", value: "requests", depsDev: false }),
  "express-repo": Object.freeze({ mode: "github", ecosystem: "all", value: "https://github.com/expressjs/express", depsDev: false }),
});

/**
 * Returns a fresh copy of a named one-click example preset, or null if unknown.
 * @param {string} id
 * @returns {{ mode: 'github'|'packages', ecosystem: 'all'|'npm'|'python'|'go'|'rust', value: string, depsDev: boolean }|null}
 */
export function getExamplePreset(id) {
  return Object.hasOwn(EXAMPLE_PRESETS, id) ? { ...EXAMPLE_PRESETS[id] } : null;
}

if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const form = $("form");
  const urlInput = $("url-input");
  const urlRow = $("url-row");
  const pkgInput = $("pkg-input");
  const pkgRow = $("pkg-row");
  const pasteInput = $("paste-input");
  const pasteRow = $("paste-row");
  const pasteFileInput = $("paste-file");
  const pasteFileName = $("paste-file-name");
  const ecoAllOption = $("eco-all-option");
  const tokenInput = $("token-input");
  const rememberTokenCb = $("remember-token");
  const storageNote = $("storage-note");
  const depsDevEnableCb = $("depsdev-enable");
  const includeTestsCb = $("include-tests");
  const submitBtns = [$("submit-btn"), $("pkg-submit-btn"), $("paste-submit-btn")];
  const errorDiv = $("error");
  const progressDiv = $("progress");
  const resultsDiv = $("results");
  const outputPane = $("output");
  const shareRow = $("share");
  const copyLinkBtn = $("copy-link");
  const shareNote = $("share-note");
  const copyStatus = $("copy-status");

  const TOKEN_KEY = "depsview.github_token";
  const DEPSDEV_KEY = "depsview.depsdev_enabled";
  const PKG_PLACEHOLDERS = {
    npm: "eslint, eslint@9, @babel/core  or  https://github.com/owner/repo",
    python: "requests, flask>=2.0, django==4.2  or  https://github.com/owner/repo",
    go: "github.com/gin-gonic/gin, github.com/go-chi/chi  or  https://github.com/owner/repo",
    rust: "serde, tokio@1, clap@^4.5  or  https://github.com/owner/repo",
  };

  const applyRowVisibility = () => {
    const mode = form.elements["input-source"].value;
    const eco = form.elements["ecosystem"].value;
    urlRow.hidden = !(mode === "github" && eco === "all");
    pkgRow.hidden = !(mode !== "paste" && eco !== "all");
    pasteRow.hidden = mode !== "paste";
    if (eco !== "all") pkgInput.placeholder = PKG_PLACEHOLDERS[eco] ?? "";
  };

  const applyInputSource = (mode) => {
    ecoAllOption.hidden = mode !== "github";
    const eco = form.elements["ecosystem"];
    if (mode !== "github" && eco.value === "all") eco.value = "npm";
    applyRowVisibility();
  };

  document.querySelectorAll('[name="ecosystem"]').forEach((r) => r.addEventListener("change", applyRowVisibility));
  document.querySelectorAll('[name="input-source"]').forEach((r) => r.addEventListener("change", () => applyInputSource(r.value)));
  applyInputSource(form.elements["input-source"].value);

  const fillForm = (mode, ecosystem, text) => {
    form.elements["input-source"].value = mode;
    applyInputSource(mode);
    form.elements["ecosystem"].value = ecosystem;
    applyRowVisibility();
    (ecosystem === "all" ? urlInput : pkgInput).value = text;
  };

  let oneShotDepsDev = false;
  document.querySelectorAll("[data-example]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (submitBtns[0].disabled) return;
      const preset = getExamplePreset(btn.dataset.example);
      if (!preset) return;
      fillForm(preset.mode, preset.ecosystem, preset.value);
      oneShotDepsDev = preset.depsDev;
      form.requestSubmit();
    });
  });

  const savedToken = localStorage.getItem(TOKEN_KEY);
  if (savedToken) {
    tokenInput.value = savedToken;
    rememberTokenCb.checked = true;
    storageNote.hidden = false;
  }
  rememberTokenCb.addEventListener("change", () => {
    storageNote.hidden = !rememberTokenCb.checked;
    const token = tokenInput.value.trim();
    if (rememberTokenCb.checked && token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  });

  for (const key of ["depsview.socket_key", "depsview.socket_org", "depsview.socket_enabled"]) {
    localStorage.removeItem(key);
  }

  depsDevEnableCb.checked = localStorage.getItem(DEPSDEV_KEY) === "1";
  depsDevEnableCb.addEventListener("change", () => {
    if (depsDevEnableCb.checked) localStorage.setItem(DEPSDEV_KEY, "1");
    else localStorage.removeItem(DEPSDEV_KEY);
  });

  let progressLines = [];
  let progressFrame = null;
  const appendProgress = (text) => {
    progressDiv.hidden = false;
    progressLines = [...progressLines, ...text.split("\n").filter(Boolean)].slice(-200);
    progressFrame ??= requestAnimationFrame(() => {
      progressFrame = null;
      progressDiv.textContent = progressLines.join("\n");
      progressDiv.scrollTop = progressDiv.scrollHeight;
    });
  };
  const showOutput = () => outputPane.scrollIntoView({ block: "start" });
  const showError = (msg) => {
    errorDiv.textContent = msg;
    errorDiv.hidden = false;
  };
  const clearOutput = () => {
    errorDiv.hidden = true;
    errorDiv.textContent = "";
    progressLines = [];
    progressDiv.hidden = true;
    progressDiv.textContent = "";
    shareRow.hidden = true;
    resultsDiv.hidden = true;
    resultsDiv.replaceChildren();
  };

  let sharedHash = null;
  let isFromLink = false;
  let linkWaiting = false;
  // Without the ? part, which the server would see.
  const pageAddress = () => location.origin + location.pathname;
  const setAddress = (hash) => history.replaceState(null, "", hash || pageAddress());
  const showShareRow = ({ hash, reason }) => {
    sharedHash = hash;
    copyLinkBtn.hidden = !hash;
    shareNote.textContent = reason ?? "The link repeats this search, so the result can differ later.";
    copyStatus.textContent = "";
    shareRow.hidden = false;
  };
  copyLinkBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(pageAddress() + sharedHash);
      copyStatus.textContent = "Copied.";
    } catch {
      copyStatus.textContent = "Could not copy. Copy the page's address instead.";
    }
  });

  const openLink = async () => {
    // During an analysis the link waits. The end of the submit handler opens it.
    const mustWait = () => (linkWaiting = submitBtns[0].disabled);
    if (mustWait()) return;
    try {
      const { readLink } = await importLocal(() => import("./shareLink.js"));
      if (mustWait() || location.hash.length < 2) return;
      const link = readLink(location.hash);
      fillForm(link.inputSource, link.ecosystem, link.text);
      if (link.inputSource === "github") includeTestsCb.checked = link.includeTests;
      isFromLink = true;
      form.requestSubmit();
    } catch (err) {
      clearOutput();
      showError(err.message);
      showOutput();
    }
  };
  window.addEventListener("hashchange", openLink);

  const loadPasteFile = async (file) => {
    errorDiv.hidden = true;
    let text;
    let ecoMod;
    try {
      [text, ecoMod] = await Promise.all([
        file.text(),
        importLocal(() => import("./src/ecosystems.js")).catch(() => null),
      ]);
    } catch (err) {
      showError(`Could not read ${file.name}: ${err.message}`);
      return showOutput();
    }
    pasteInput.value = text;
    pasteInput.scrollTop = 0;
    pasteFileName.textContent = file.name;
    const [eco = null] = ecoMod?.detectEcosystems((name) => name === file.name) ?? [];
    if (eco) {
      form.elements["ecosystem"].value = eco;
      applyRowVisibility();
    }
  };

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
    if (submitBtns[0].disabled) return;
    clearOutput();
    const fromLink = isFromLink;
    isFromLink = false;
    if (!fromLink) setAddress("");

    const token = tokenInput.value.trim();
    if (rememberTokenCb.checked && token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);

    const depsDevActive = depsDevEnableCb.checked || oneShotDepsDev;
    oneShotDepsDev = false;
    const submission = {
      inputSource: form.elements["input-source"].value,
      ecosystemFilter: form.elements["ecosystem"].value,
      urlText: urlInput.value.trim(),
      pkgText: pkgInput.value.trim(),
      pasteText: pasteInput.value.trim(),
      // A stranger's link must not read private repositories and look up what is in them.
      token: fromLink ? "" : token,
      includeTests: includeTestsCb.checked,
      depsDevActive,
      resultsDiv,
      progressDiv,
      appendProgress,
      showError,
      showOutput,
    };

    submitBtns.forEach((b) => (b.disabled = true));
    showOutput();
    try {
      const [{ runAnalysis }, { createLink }] = await Promise.all([
        importLocal(() => import("./analysis.js")),
        importLocal(() => import("./shareLink.js")),
      ]);
      const hasResults = await runAnalysis(submission);
      if (hasResults) {
        const link = createLink({ ...submission, token });
        // An opened link stays in the address, and so does one that arrived meanwhile.
        if (link.hash && !fromLink && !linkWaiting) setAddress(link.hash);
        showShareRow(link);
      }
    } catch (err) {
      showError(err.message);
    } finally {
      submitBtns.forEach((b) => (b.disabled = false));
      if (fromLink && token && submission.inputSource === "github") {
        showShareRow({ hash: null, reason: "Opened from a link, so your GitHub token was not used. Press Analyse to use it." });
      }
      if (linkWaiting) openLink();
    }
  });

  if (location.hash.length > 1) openLink();
}
