# Eleventy / VitePress × Innsigle

Innsigle is zero-dependency ESM and works cleanly with any Node/Bun static site generator (Eleventy, VitePress, Docusaurus, Next.js).

## Eleventy (`.eleventy.js`)

```js
import { loadPageSeal } from "innsigle/src/page-seal.mjs";
import { renderColophonHtml } from "innsigle/src/site-pages.mjs";

export default function (eleventyConfig) {
  // Publish .innsigle/public → /.well-known/innsigle/
  eleventyConfig.addPassthroughCopy({ ".innsigle/public": ".well-known/innsigle" });

  eleventyConfig.addShortcode("innsigleColophon", function (inputPath) {
    // Verifies signature, key status and source bytes; warns and renders nothing on failure.
    const seal = loadPageSeal(inputPath);
    if (!seal.ok) return "";
    return renderColophonHtml({
      ...seal,
      assetBase: "/assets/marks",
      attHref: `/.well-known/innsigle/claims/${seal.slug}.attestation.json`,
      keysHref: "/.well-known/innsigle/keys.json",
      sourceRel: inputPath,
    });
  });
}
```

## VitePress

In `.vitepress/config.ts`, copy `.innsigle/public/` into `public/.well-known/innsigle/` via `innsigle publish public` in your build script:

```json
{
  "scripts": {
    "docs:build": "innsigle publish docs/public && vitepress build docs && innsigle verify --all"
  }
}
```
