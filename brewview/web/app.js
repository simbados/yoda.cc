/** Minimal browser boot shell for brewview (zero static imports; lazy-loads `./analysis.js`). */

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

const BREW_EXAMPLES = Object.freeze({ jq: "jq", wget: "wget", "cli-tools": "ripgrep, fd" });

/**
 * Returns the formula input string for a named one-click example, or null if unknown.
 * @param {string} id
 * @returns {string|null}
 */
export function getBrewExample(id) {
  return Object.hasOwn(BREW_EXAMPLES, id) ? BREW_EXAMPLES[id] : null;
}

if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const form = $("form");
  const formulaInput = $("formula-input");
  const includeBuildCb = $("include-build");
  const tokenInput = $("token-input");
  const rememberTokenCb = $("remember-token");
  const storageNote = $("storage-note");
  const submitBtn = $("submit-btn");
  const errorDiv = $("error");
  const progressDiv = $("progress");
  const resultsDiv = $("results");
  const outputPane = $("output");
  const TOKEN_KEY = "brewview.github_token";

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

  formulaInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  document.querySelectorAll("[data-example]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (submitBtn.disabled) return;
      const value = getBrewExample(btn.dataset.example);
      if (!value) return;
      formulaInput.value = value;
      form.requestSubmit();
    });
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

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorDiv.hidden = true;
    errorDiv.textContent = "";
    progressLines = [];
    progressDiv.hidden = true;
    progressDiv.textContent = "";
    resultsDiv.hidden = true;
    resultsDiv.replaceChildren();
    showOutput();

    const token = tokenInput.value.trim();
    if (rememberTokenCb.checked && token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);

    const rawInput = formulaInput.value;
    const includeBuildDeps = includeBuildCb.checked;
    if (!rawInput.trim()) return showError("Enter at least one formula or cask name.");

    submitBtn.disabled = true;
    try {
      const { runAnalysis } = await importLocal(() => import("./analysis.js"));
      await runAnalysis({ rawInput, token, includeBuildDeps, progressDiv, resultsDiv, appendProgress, showError, showOutput });
    } catch (err) {
      showError(err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });
}
