# yoda

Landing page for the yoda tools collection. Describes each tool and links to its subdomain.

## Structure

```
landing/
├── index.html               # Landing page, CLI overview and express 5.3.0 dependency tree
├── security.html            # Architecture & threat model page (/security)
├── 404.html                 # Script-free not-found page
├── style.css                # Symlink to shared/style.css
├── favicon.svg              # Monogram favicon
├── og-image.png             # 1200×630 Open Graph social preview card
├── _headers                 # Cloudflare Pages security headers
└── .well-known/security.txt # Vulnerability disclosure policy (RFC 9116)
```

## Adding a project

Add a new section after the existing ones in `index.html`, and a link in the top bar:

```html
<section class="tool">
  <h2><a href="https://your-tool.yoda.cc">tool-name</a></h2>
  <p>One sentence describing what the tool shows.</p>
</section>
```

## Dependency tree

The drawing is an inline SVG, in a round version and one with rows for phones, of the real npm dependencies of `express` 5.3.0, resolved the way npm does it: the version tagged `latest` if it fits the range, otherwise the highest that fits. It is a snapshot and does not update itself. Each package appears once, under the first package that brings it in at the shallowest level.

A package's `<g class="pkg">` contains its own `<g class="row">` and the packages it brought in, so hovering or tapping a row highlights the chain above it with CSS alone. Rows must not be nested in each other, or taps on phones land on the wrong one. If you redraw it, update both versions, the counts in the headline, the intro and the caption, and the version in the caption.

## Design

Shares its stylesheet, light and dark themes and top bar with depsview and brewview. The theme colours are at the top of `shared/style.css`; the landing page's own rules are in its "Landing page" section. The tree's opening animation is off for visitors who prefer reduced motion.
