/**
 * Map microsite markdown sources to published URL paths, pick composition
 * from frontmatter, and render the Helix-style page colophon.
 *
 * Helix seals source bytes (not built HTML) and shows a colophon only when
 * the committed claim digest still matches. Same rule here.
 */
import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Labels for the review states a rendered page may show. */
export const REVIEW_LABEL = {
  REVIEWED: "reviewed",
  "REVIEW-STALE": "stale review",
  "REVIEW-EXPIRED": "expired review",
};

const COMPOSITION_MARK = {
  "human-authored": "innsigle-human.svg",
  mixed: "innsigle-mixed.svg",
  "model-primary": "innsigle-model.svg",
};

/** The three legal compositions (CONTRACT-001). */
export const COMPOSITIONS = ["model-primary", "human-authored", "mixed"];

/**
 * Derive a composition from a page's frontmatter.
 *
 * Unmarked content is assumed `model-primary` by default so introducing
 * Innsigle does not require human signing or cognitive load unless a page
 * explicitly claims `mixed` or `human-authored` (or a repo sets a different
 * `default_composition`).
 *
 * Two modes:
 *
 *   - named field (`{ field: "composition" }`, default for new repos): read
 *     that key and accept any of COMPOSITIONS; fall back when absent.
 *   - legacy (`opts` omitted, a string, or `{}`): `generated: true` means
 *     model-primary, anything else falls back.
 *
 * An unrecognised value returns undefined so the caller can reject it rather
 * than silently sealing the page as something it is not.
 *
 * @param {string} text
 * @param {string | {field?: string, fallback?: string}} [opts] fallback, or options
 * @returns {string | undefined}
 */
export function kindFromFrontmatter(text, opts = "model-primary") {
  const o = typeof opts === "string" ? { fallback: opts } : opts || {};
  const fallback = o.fallback ?? "model-primary";
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return fallback;
  const fm = m[1];

  if (o.field) {
    const key = String(o.field).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hit = fm.match(new RegExp(`^${key}:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$`, "m"));
    if (!hit) return fallback;
    const value = hit[1].trim();
    return COMPOSITIONS.includes(value) ? value : undefined;
  }

  if (/^generated:\s*"?true"?\s*$/m.test(fm)) return "model-primary";
  return fallback;
}

/**
 * Content-relative markdown path → site pathname (no origin, no SITE_BASE).
 * `curated/` is the public tree; `generated/` is published under /reference/.
 * @param {string} rel posix path under content_root
 */
export function contentRelToPath(rel) {
  const posix = String(rel || "").split(sep).join("/");
  if (posix.startsWith("curated/")) {
    return curatedToPath(posix.slice("curated/".length));
  }
  if (posix.startsWith("generated/")) {
    return generatedToPath(posix.slice("generated/".length));
  }
  return curatedToPath(posix);
}

function curatedToPath(rel) {
  if (!rel || rel === "index.md") return "/";
  if (rel.endsWith("/index.md")) return `/${rel.slice(0, -"/index.md".length)}/`;
  return `/${rel.replace(/\.md$/, "")}/`;
}

function generatedToPath(rel) {
  if (rel === "artifacts/index.md") return "/reference/artifacts/";
  if (rel === "glossary.md") return "/reference/glossary/";
  if (rel.startsWith("artifacts/")) {
    return `/reference/artifacts/${rel
      .slice("artifacts/".length)
      .replace(/\.md$/, "")
      .toLowerCase()}/`;
  }
  return `/reference/${rel.replace(/\.md$/, "")}/`;
}

/**
 * Absolute published URL for a source file, using issuer.key_url origin +
 * the path prefix of that URL (e.g. /innsigle).
 * @param {object} config
 * @param {string} repoRoot
 * @param {string} contentPath absolute or repo-relative
 */
/** realpathSync that tolerates a path that does not exist yet. */
function realpathish(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function publishedContentUri(config, repoRoot, contentPath) {
  const keyUrl = config?.issuer?.key_url;
  if (!keyUrl) return undefined;
  let origin;
  let prefix = "";
  try {
    const u = new URL(keyUrl);
    origin = u.origin;
    prefix = u.pathname.replace(/\/\.well-known\/innsigle\/keys\.json$/, "") || "";
  } catch {
    return undefined;
  }
  // Resolve symlinks on both sides before diffing. On macOS /var is a symlink
  // to /private/var, so an unresolved repoRoot against a resolved contentPath
  // (or the reverse) yields a "../../../.." chain that then gets signed into
  // the claim's subject URI.
  const realRepoRoot = realpathish(repoRoot);
  const realContent = realpathish(contentPath);
  const root = config.content_root
    ? join(realRepoRoot, config.content_root)
    : realRepoRoot;
  let rel = relative(root, realContent).split(sep).join("/");
  if (!rel || rel.startsWith("..")) {
    rel = relative(realRepoRoot, realContent).split(sep).join("/");
  }
  // Still outside the repo: this file has no published location we can derive.
  // Returning undefined lets guessContentUri fall back to its own origin+rel
  // guess (which strips public/, _site/, dist/) instead of emitting nonsense.
  if (!rel || rel.startsWith("..")) return undefined;
  const path = contentRelToPath(rel);
  if (path === "/") return `${origin}${prefix}/`;
  return `${origin}${prefix}${path}`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortDigest(value) {
  const v = String(value || "");
  if (v.length <= 16) return v;
  return `${v.slice(0, 8)}…${v.slice(-8)}`;
}

/**
 * Helix-shaped colophon HTML. Caller supplies an already-verified attestation
 * and its checked reviews, as returned by loadPageSeal (src/page-seal.mjs).
 * @param {{ attestation: object, reviews?: object[], slug: string, assetBase: string, attHref: string,
 *   keysHref: string, keysDoc?: object, sourceRel?: string }} p
 */
export function renderColophonHtml({
  attestation,
  reviews = [],
  slug,
  assetBase,
  attHref,
  keysHref,
  keysDoc,
  sourceRel,
}) {
  const payload = attestation?.payload;
  const colo = payload?.colophon || {};
  const issuer = payload?.issuer || {};
  const subject = payload?.subjects?.[0] || {};
  const sig = attestation?.signatures?.[0] || {};
  const composition = colo.composition || "unknown";
  const mark = COMPOSITION_MARK[composition] || "innsigle-base.svg";
  const markSrc = `${assetBase.replace(/\/$/, "")}/${mark}`;
  const signed = sig.signed_at || payload?.issued_at || "unknown";
  const digest = subject.digest?.value || "";
  const alg = subject.digest?.alg || "sha256";
  const raw = JSON.stringify(attestation, null, 2);
  const jsonSafe = raw.replace(/</g, "\\u003c");
  const keyMeta = (keysDoc?.keys || []).find((k) => k.key_id === issuer.key_id);
  const role = keyMeta?.role || "";
  const endo = (keysDoc?.endorsements || []).find((e) => e.subject_key_id === issuer.key_id);
  const roleLabel = role === "build" ? "build key" : role === "human" ? "human key" : "signing key";
  const trust = endo
    ? `Endorsed by the human key for ${escapeHtml(endo.purpose || "seal recognition")} (ADR-003).`
    : role === "human"
      ? "Human-controlled key. Signature is not a detector and not a truth guarantee."
      : "Signature is not a detector and not a truth guarantee.";
  const sourceLine = sourceRel
    ? `<dt>Signed source</dt><dd><code>${escapeHtml(sourceRel)}</code></dd>`
    : "";
  const ingredients = Array.isArray(colo.ingredients) ? colo.ingredients : [];
  const ingredientsLine = ingredients.length
    ? `<dt>Ingredients</dt><dd>${ingredients
        .map((ing) => `${escapeHtml(ing.name || "?")}${ing.role ? ` (${escapeHtml(ing.role)})` : ""}`)
        .join(" · ")}</dd>`
    : "";
  const hi = colo.human_input;
  const hiSummary =
    hi && typeof hi.percent === "number"
      ? ` · <strong>${escapeHtml(String(hi.percent))}% human input</strong>`
      : "";
  const hiLine =
    hi && typeof hi.percent === "number"
      ? `<dt>Human input</dt><dd>${escapeHtml(String(hi.percent))}% (method ${escapeHtml(hi.method || "hi1")}, declared from the maker's session journal)</dd>`
      : "";
  const reviewLines = reviews
    .map(({ state, review, issued_at: issuedAt }) => {
      const who = review.reviewer.name || review.reviewer.key_id;
      const scope = Array.isArray(review.scope) ? review.scope.join(", ") : review.scope || "full";
      return `<dt>Human review</dt><dd>${REVIEW_LABEL[state]} by ${escapeHtml(who)} (${escapeHtml(scope)}, ${escapeHtml(issuedAt)})</dd>`;
    })
    .join("\n        ");
  const ev = colo.evidence;
  const evidenceLine =
    ev && ev.totals
      ? `<dt>Evidence ledger</dt><dd>${escapeHtml(ev.schema || "?")} — ${escapeHtml(String(ev.totals.units ?? "?"))} units (declared; verify with <code>--evidence</code>)</dd>`
      : "";
  return `<div class="innsigle-colophon" data-innsigle-slug="${escapeHtml(slug)}" data-innsigle-role="${escapeHtml(role)}">
  <script type="application/innsigle+json">${jsonSafe}</script>
  <details class="innsigle-seal${hi ? " innsigle-seal--hi" : ""}">
    <summary title="View Innsigle attestation">
      <img class="innsigle-glyph" src="${escapeHtml(markSrc)}" width="16" height="16" alt="" />
      <span>Innsigle seal: <strong>${escapeHtml(composition)}</strong>${hiSummary} by ${escapeHtml(issuer.name || "unknown issuer")} (${escapeHtml(roleLabel)})</span>
    </summary>
    <div class="innsigle-viewer">
      <p class="innsigle-covers">Signature covers the markdown source of this page, not these HTML bytes. This render quotes that seal.</p>
      <dl>
        <dt>Composition</dt><dd>${escapeHtml(composition)}</dd>
        ${ingredientsLine}
        ${hiLine}
        ${reviewLines}
        ${evidenceLine}
        <dt>Issuer</dt><dd>${escapeHtml(issuer.name || "")} <code>${escapeHtml(issuer.id || "")}</code></dd>
        <dt>Signing key</dt><dd><a href="${escapeHtml(issuer.key_url || keysHref)}"><code>${escapeHtml(issuer.key_id || "")}</code></a> (${escapeHtml(roleLabel)})</dd>
        ${sourceLine}
        <dt>Signed</dt><dd>${escapeHtml(signed)}</dd>
        <dt>Content digest</dt><dd><code>${escapeHtml(alg)}:${escapeHtml(shortDigest(digest))}</code></dd>
      </dl>
      <p class="innsigle-trust">${trust}</p>
      <details class="innsigle-raw"><summary>Raw attestation JSON</summary>
      <pre>${escapeHtml(raw)}</pre></details>
      <p class="innsigle-links"><a href="${escapeHtml(attHref)}">attestation file</a> · <a href="${escapeHtml(keysHref)}">issuer keys</a></p>
    </div>
  </details>
</div>`;
}
