# Astro × Innsigle

Render signed colophons on Astro / Starlight pages and publish `.well-known/innsigle/`.

## Setup

1. Initialize Innsigle in your Astro repo:

```bash
innsigle init --local --site-url https://example.com --content-root src/content
# (or --onepassword instead of --local)
```

2. Copy [`InnsigleColophon.astro`](InnsigleColophon.astro) into `src/components/InnsigleColophon.astro` and copy [`integrations/hugo/assets/css/innsigle.css`](../hugo/assets/css/innsigle.css) into your global stylesheet.

3. Render it in your page layout:

```astro
---
import InnsigleColophon from "../components/InnsigleColophon.astro";
---
<InnsigleColophon sourcePath={`src/content/docs/${entry.id}`} />
```

4. Publish `.innsigle/public/` into `public/.well-known/innsigle/` (or `dist/.well-known/innsigle/` after `astro build`):

```bash
innsigle seal --all
innsigle publish public
astro build
innsigle verify --all
```
