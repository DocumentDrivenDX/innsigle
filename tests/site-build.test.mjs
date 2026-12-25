import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { BRAND } from "../scripts/brand-lines.mjs";
import { kindFromFrontmatter } from "../src/site-pages.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const site = join(root, "site");
const BASE = "/innsigle";

const CORE_LEAVES = [
  "/",
  "/why/",
  "/use/",
  "/use/cli/",
  "/use/issuer/",
  "/use/colophon/",
  "/use/provenance/",
  "/use/verify/",
  "/use/marks/",
  "/use/profile/",
  "/use/walkthrough-docs/",
  "/use/walkthrough-social/",
  "/use/walkthrough-provenance/",
  "/use/walkthrough-profile/",
  "/use/walkthrough-hugo/",
  "/reference/",
  "/reference/artifacts/",
  "/reference/glossary/",
  "/non-goals/",
  "/sample/",
];

function urlToFile(urlPath) {
  let rel = urlPath.startsWith(BASE) ? urlPath.slice(BASE.length) : urlPath;
  if (!rel || rel === "/") return join(site, "index.html");
  return join(site, rel.replace(/^\//, "").replace(/\/$/, ""), "index.html");
}

function walkHtml(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkHtml(p, acc);
    else if (name.endsWith(".html")) acc.push(p);
  }
  return acc;
}

describe("site build (product-microsite-ia)", () => {
  before(() => {
    const r = spawnSync(process.execPath, [join(root, "scripts/build-site.mjs")], {
      env: { ...process.env, SITE_BASE: BASE, SITE_SKIP_PUBLISH: "1" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
  });

  it("emits all core leaves from ia.yml", () => {
    for (const leaf of CORE_LEAVES) {
      const file = urlToFile(`${BASE}${leaf === "/" ? "/" : leaf}`);
      // leaf already includes slashes; BASE+/why/ → file site/why/index.html
      const f =
        leaf === "/"
          ? join(site, "index.html")
          : join(site, leaf.replace(/^\//, "").replace(/\/$/, ""), "index.html");
      assert.ok(existsSync(f), `missing core leaf ${leaf} → ${f}`);
    }
  });

  it("home and why have active nav state", () => {
    const home = readFileSync(join(site, "index.html"), "utf8");
    assert.match(home, /aria-current="page"/);
    const why = readFileSync(join(site, "why/index.html"), "utf8");
    assert.match(why, /aria-current="page"/);
  });

  it("home footer cue is exact B4 once (fresh build)", () => {
    const home = readFileSync(join(site, "index.html"), "utf8");
    const needle = `<span class="cue">${BRAND.B4}</span>`;
    const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    assert.equal([...home.matchAll(re)].length, 1, `expected one ${needle}`);
  });

  it("sample page is byte-identical to docs/sample (sealed subject)", () => {
    const docs = readFileSync(join(root, "docs/sample/index.html"));
    const built = readFileSync(join(site, "sample/index.html"));
    assert.equal(
      built.equals(docs),
      true,
      "build must not rewrite sample HTML; breaks claim digest",
    );
    assert.ok(
      existsSync(join(site, "sample/assets/marks/innsigle-model.svg")),
      "sample marks must ship under sample/assets for relative src",
    );
    assert.ok(
      existsSync(
        join(site, "sample/.well-known/innsigle/claims/index.attestation.json"),
      ),
    );
  });

  it("sample claim verifies against built sample content", () => {
    const r = spawnSync(
      process.execPath,
      [
        join(root, "src/cli.mjs"),
        "verify",
        "--attestation",
        join(site, "sample/.well-known/innsigle/claims/index.attestation.json"),
        "--content",
        join(site, "sample/index.html"),
        "--keys",
        join(site, "sample/.well-known/innsigle/keys.json"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /VALID/);
  });

  it("every content markdown page is sealed and HTML renders the colophon", (t) => {
    // Model-primary pages are signed with the build key, which lives only as a
    // CI secret (ADR-004) — so editing or adding one locally leaves a STALE or
    // UNSEALED claim that CI seals automatically with INNSIGLE_BUILD_KEY.
    // Human-authored / mixed pages still fail loudly here if STALE or UNSEALED.
    const buildKeyAvailable =
      Boolean(process.env.INNSIGLE_BUILD_KEY) ||
      existsSync(join(root, ".innsigle/keys/build/ed25519.priv.pem"));
    const cfg = JSON.parse(readFileSync(join(root, ".innsigle/config.json"), "utf8"));
    const fmField =
      cfg.kind_from_frontmatter && typeof cfg.kind_from_frontmatter === "object"
        ? cfg.kind_from_frontmatter.field
        : undefined;
    const fallback = cfg.default_composition || "model-primary";
    const r = spawnSync(process.execPath, [join(root, "src/cli.mjs"), "verify", "--all"], {
      cwd: root,
      encoding: "utf8",
    });
    if (!buildKeyAvailable && r.status !== 0) {
      const bad = r.stdout
        .split("\n")
        .filter((l) => /^(STALE|UNSEALED|INVALID|ORPHAN|AMBIGUOUS|LEGACY) /.test(l));
      const allBuildOwned =
        bad.length > 0 &&
        bad.every((l) => {
          if (!/^(STALE|UNSEALED) /.test(l)) return false;
          const rel = l.split(" ")[1];
          const abs = join(root, rel);
          if (!existsSync(abs)) return false;
          return (
            kindFromFrontmatter(readFileSync(abs, "utf8"), { field: fmField, fallback }) ===
            "model-primary"
          );
        });
      if (allBuildOwned) {
        t.skip(
          `no build key; model-primary pages awaiting CI re-seal: ${bad.map((l) => l.split(" ")[1]).join(", ")}`,
        );
        return;
      }
    }
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /VALID all/);
    assert.ok(existsSync(join(site, ".well-known/innsigle/keys.json")));
    const home = readFileSync(join(site, "index.html"), "utf8");
    assert.match(home, /class="innsigle-colophon"/);
    assert.match(home, /Innsigle seal:/);
    const prd = readFileSync(join(site, "reference/artifacts/prd/index.html"), "utf8");
    assert.match(prd, /class="innsigle-colophon"/);
    assert.match(prd, /model-primary/);
  });

  it("sample maker profile is unsigned and has no VALID", () => {
    const html = readFileSync(join(site, "examples/profile/index.html"), "utf8");
    assert.match(html, /Unsigned declaration/);
    assert.match(html, /Sample maker/);
    assert.match(html, /Q3 strategy memo/);
    assert.equal(/\bVALID\b/.test(html), false);
    assert.ok(existsSync(join(site, "examples/profile/profile.json")));
    assert.ok(existsSync(join(site, "assets/js/profile.mjs")));
    assert.ok(existsSync(join(site, "assets/js/profile-builder.js")));
    const builderPage = readFileSync(join(site, "use/profile/index.html"), "utf8");
    assert.match(builderPage, /innsigle-profile-builder/);
    assert.match(builderPage, /profile-builder\.js/);
    const js = readFileSync(join(site, "assets/js/profile.mjs"), "utf8");
    assert.equal(/\bfrom ["']node:/.test(js), false);
    assert.ok(existsSync(join(site, "assets/js/verify-widget.js")));
    assert.ok(existsSync(join(site, "assets/js/canonical.mjs")));
    const verifyPage = readFileSync(join(site, "use/verify/index.html"), "utf8");
    assert.match(verifyPage, /innsigle-web-verifier/);
    assert.match(verifyPage, /verify-widget\.js/);
  });

  it("generated artifact pages carry generation banner", () => {
    const prd = readFileSync(join(site, "reference/artifacts/prd/index.html"), "utf8");
    assert.match(prd, /Generated reference/);
    assert.match(prd, /docs\/helix/);
  });

  it("internal /innsigle/ links resolve to existing files", () => {
    const htmlFiles = walkHtml(site);
    const missing = [];
    const hrefRe = /href="(\/innsigle\/[^"#?]*)"/g;
    for (const file of htmlFiles) {
      const html = readFileSync(file, "utf8");
      let m;
      while ((m = hrefRe.exec(html))) {
        let path = m[1];
        if (path.endsWith("/")) {
          const f = join(site, path.slice(BASE.length).replace(/^\//, ""), "index.html");
          // path /innsigle/why/ → site/why/index.html
          const rel = path.slice(`${BASE}/`.length);
          const target = join(site, rel, "index.html");
          if (!existsSync(target) && path !== `${BASE}/`) {
            // also allow file without trailing semantics
            const alt = join(site, rel.replace(/\/$/, "") + ".html");
            if (!existsSync(alt)) missing.push(`${file} → ${path}`);
          }
        } else if (path.includes("/assets/") || path.endsWith(".svg") || path.endsWith(".css")) {
          const rel = path.slice(`${BASE}/`.length);
          const target = join(site, rel);
          if (!existsSync(target)) missing.push(`${file} → ${path}`);
        }
      }
    }
    // filter false positives for /innsigle/ alone
    const real = missing.filter((x) => !x.endsWith("→ /innsigle/"));
    assert.equal(real.length, 0, real.slice(0, 20).join("\n"));
  });
});
