# Eleventy / VitePress × Innsigle

Innsigle is zero-dependency ESM and works cleanly with any Node/Bun static site generator (Eleventy, VitePress, Docusaurus, Next.js).

## Eleventy (`.eleventy.js`)

```js
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "innsigle/src/crypto.mjs";
import { attestationSlug, loadProject, slugOpts } from "innsigle/src/config.mjs";
import { renderColophonHtml } from "innsigle/src/site-pages.mjs";

export default function (eleventyConfig) {
  // Publish .innsigle/public → /.well-known/innsigle/
  eleventyConfig.addPassthroughCopy({ ".innsigle/public": ".well-known/innsigle" });

  eleventyConfig.addShortcode("innsigleColophon", function (inputPath) {
    const project = loadProject();
    if (!project || !inputPath || !existsSync(inputPath)) return "";
    const slug = attestationSlug(project.repoRoot, inputPath, slugOpts(project));
    const attPath = join(project.claimsDir, `${slug}.attestation.json`);
    if (!existsSync(attPath)) return "";
    const attestation = JSON.parse(readFileSync(attPath, "utf8"));
    const digest = sha256Hex(readFileSync(inputPath));
    if (attestation?.payload?.subjects?.[0]?.digest?.value !== digest) return "";
    const keysDoc = existsSync(project.keysPath)
      ? JSON.parse(readFileSync(project.keysPath, "utf8"))
      : null;
    return renderColophonHtml({
      attestation,
      slug,
      assetBase: "/assets/marks",
      attHref: `/.well-known/innsigle/claims/${slug}.attestation.json`,
      keysHref: "/.well-known/innsigle/keys.json",
      keysDoc,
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
