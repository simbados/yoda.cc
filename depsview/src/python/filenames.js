/**
 * Names of the Python dependency files. A leaf module without imports, so the web page
 * can detect Python projects without loading the parsers.
 */

/** Lock files, in the order in which they are preferred. */
export const PYTHON_LOCK_FILENAMES = ["uv.lock", "poetry.lock", "Pipfile.lock"];

/** Files that list the wanted packages, but not the exact versions of everything. */
export const PYTHON_MANIFEST_FILENAMES = [
  "pyproject.toml",
  "manifest.json",
  "requirements.txt",
  "requirements_all.txt",
  "setup.cfg",
  "Pipfile",
];

/** Every file name that marks a folder as a Python project. */
export const PYTHON_FILENAMES = [...PYTHON_LOCK_FILENAMES, ...PYTHON_MANIFEST_FILENAMES];

/** The file next to a lock file that says which packages are direct dependencies. */
export const MANIFEST_OF_LOCK = { "poetry.lock": "pyproject.toml", "Pipfile.lock": "Pipfile" };
