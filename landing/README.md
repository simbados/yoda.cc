# yoda

Landing page for the yoda tools collection. Describes each tool and links to its subdomain.

## Structure

```
yoda/
├── index.html   # Single-page listing of all tools
├── style.css    # Symlink to shared/style.css
└── favicon.svg  # Monogram favicon
```

## Adding a project

Add a new section after the existing ones in `index.html`, and a link in the top bar:

```html
<section class="tool">
  <h2>tool-name</h2>
  <div>
    <p>One or two sentences describing what the tool does.</p>
    <p class="reads">What it takes as input</p>
    <a class="open" href="https://your-tool.yoda.cc">Open tool-name</a>
  </div>
</section>
```

## Design

Shares its stylesheet, light and dark themes and top bar with depsview and brewview. The theme colours are at the top of `shared/style.css`; the landing page's own rules are in its "Landing page" section.
