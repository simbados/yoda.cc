# yoda.cc

Monorepo for [yoda.cc](https://yoda.cc) — a collection of browser-based developer tools.

## Directories

| Directory                  | Description                                                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [`brewview/`](brewview/)   | Homebrew dependency viewer — resolves and displays formula and cask dependency trees from the Homebrew registry (`formulae.brew.sh`)         |
| [`depsview/`](depsview/)   | Multi-ecosystem dependency viewer — analyses npm, Python, Go and Rust dependencies from any public GitHub repository or by package name           |
| [`landing/`](landing/)     | Landing page served at the root domain (`yoda.cc`)                                                                                           |
| [`shared/`](shared/)       | Shared assets — `style.css` is symlinked into `brewview/web/`, `depsview/web/` and `landing/`, so all pages share one stylesheet                         |
| [`scripts/`](scripts/)     | Repo-wide dev utilities (no runtime dependencies). `sync-seo.js` keeps sitemap `<lastmod>` and JSON-LD CSP hashes in sync with the page HTML; `build-site.js` emits clean `dist/` directories containing only public web assets |
| [`.githooks/`](.githooks/) | Repo-tracked git hooks. `pre-commit` runs `scripts/sync-seo.js` against staged files                                                         |

## One-time clone setup

Git's default hook location (`.git/hooks/`) is not tracked, so this repo ships its hooks under `.githooks/` and asks each clone to point git at that directory:

```sh
git config core.hooksPath .githooks
```

After that, the `pre-commit` hook automatically bumps the matching sitemap's `<lastmod>` and recomputes the JSON-LD CSP `sha256-…` token in `_headers` whenever an `index.html` is staged. You can also run it manually at any time:

```sh
node scripts/sync-seo.js
```

## Security files

Each site has its own `_headers`, `404.html` and `.well-known/security.txt`. `node --test 'scripts/*.test.js'` checks that the headers stay complete, that the CSP hashes match the pages, that `security.txt` has not expired, and that `npm run build` outputs only public files into `dist/`.

## Cloudflare Pages builds

Each site's `npm run build` writes a self-contained `dist/` directory (`landing/dist`, `depsview/dist`, `brewview/dist`) containing only public web assets and browser-imported JS modules. Configure each Cloudflare Pages project's **Build output directory** to `dist` (relative to its root directory).
