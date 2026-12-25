# Astro × Innsigle

Render signed colophons on Astro / Starlight pages and publish `.well-known/innsigle/`.

## Setup

1. Initialize Innsigle in your Astro repo:

```bash
innsigle init --local --site-url https://example.com --content-root src/content
# (or --onepassword instead of --local)
```

2. Install the `innsigle` package in the Astro project. The component imports its verification code:

```bash
bun add github:DocumentDrivenDX/innsigle
```

3. Copy [`InnsigleColophon.astro`](InnsigleColophon.astro) into `src/components/InnsigleColophon.astro` and copy [`integrations/hugo/assets/css/innsigle.css`](../hugo/assets/css/innsigle.css) into your global stylesheet.

4. Render it in your page layout. It shows a seal only when the claim verifies against `.innsigle/public/keys.json` and the current source bytes; otherwise the build prints a warning and the page has no seal:

```astro
---
import InnsigleColophon from "../components/InnsigleColophon.astro";
---
<InnsigleColophon sourcePath={`src/content/docs/${entry.id}`} />
```

5. Publish `.innsigle/public/` into `public/.well-known/innsigle/` (or `dist/.well-known/innsigle/` after `astro build`):

```bash
innsigle seal --all
innsigle publish public
astro build
innsigle verify --all
```
