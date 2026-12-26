/**
 * Minimal browser boot shell for brewview.
 * Handles saved token, keyboard shortcut and one-click examples with zero
 * static imports; loads `./analysis.js` lazily on first submission.
 */

const MAX_PROGRESS_LINES = 200;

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

/** One-click example inputs shown below the formula box. */
const BREW_EXAMPLES = Object.freeze({
  jq: "jq",
  wget: "wget",
  "cli-tools": "ripgrep, fd",
});

/**
 * Returns the formula input string for a named one-click example, or null if unknown.
 * @param {string} id - value from a button's `data-example` attribute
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

  const TOKEN_STORAGE_KEY = "brewview.github_token";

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

  form.addEventListener("submit", async (e) => {
    e.preventDefault();

    errorDiv.hidden = true;
    errorDiv.textContent = "";
    clearProgress();
    resultsDiv.hidden = true;
    resultsDiv.replaceChildren();
    showOutput();

    const token = tokenInput.value.trim();
    if (rememberTokenCb.checked && token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);

    // Snapshot editable form inputs before awaiting the lazy analysis module.
    const rawInput = formulaInput.value;
    const includeBuildDeps = includeBuildCb.checked;

    if (!rawInput.trim()) {
      showError("Enter at least one formula or cask name.");
      return;
    }

    submitBtn.disabled = true;

    try {
      const { runAnalysis } = await importLocal(() => import("./analysis.js"));
      await runAnalysis({
        rawInput,
        token,
        includeBuildDeps,
        progressDiv,
        resultsDiv,
        appendProgress,
        showError,
        showOutput,
      });
    } catch (err) {
      showError(err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });
}
