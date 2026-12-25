/**
 * Client-side WebCrypto Ed25519 + SHA-256 verifier for Innsigle attestations.
 * Runs entirely in the browser — zero dependencies, no server required.
 */
import { jcs } from "./canonical.mjs";

const root = document.getElementById("innsigle-web-verifier");
if (root) {
  mount(root);
}

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

function b64urlDecode(str) {
  const s = String(str || "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Bytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

// Same rules as validateColophonPayload (src/colophon-claim.mjs).
function colophonProblem(p) {
  if (!p || typeof p !== "object") return "payload not an object";
  if (p.innsigle !== "1") return "innsigle must be \"1\"";
  if (p.type !== "https://innsigle.dev/claim/colophon/v1") return "type must be the colophon claim type";
  const keyUrl = p.issuer?.key_url;
  if (typeof keyUrl !== "string" || !URL.canParse(keyUrl)) return "issuer.key_url must be absolute URL";
  if (!["https:", "http:", "file:"].includes(new URL(keyUrl).protocol)) {
    return "issuer.key_url scheme must be https (or http/file for tests)";
  }
  const d = p.subjects?.[0]?.digest;
  if (d?.alg !== "sha256" || typeof d.value !== "string" || !/^[0-9a-f]{64}$/.test(d.value)) {
    return "subject digest must be sha256 hex";
  }
  if (!p.colophon || typeof p.colophon !== "object") return "colophon object missing";
  if (!["model-primary", "human-authored", "mixed"].includes(p.colophon.composition)) {
    return "colophon.composition must be one of: model-primary, human-authored, mixed";
  }
  return null;
}

const REVIEW_TYPE = "https://innsigle.dev/claim/review/v1";
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * Check a signed payload against the keys document: key lookup, key status,
 * content digest (when `contentHash` is given), fingerprint and signature.
 */
async function checkSigned({ payload, sigBlock, keysDoc, contentHash }) {
  if (sigBlock.alg && sigBlock.alg !== "ed25519") {
    return { ok: false, reason: `unsupported_alg: ${sigBlock.alg}` };
  }
  if (payload.issuer?.key_id && sigBlock.key_id !== payload.issuer.key_id) {
    return { ok: false, reason: "key_mismatch: signature key_id differs from issuer.key_id" };
  }
  const key = (keysDoc?.keys || []).find((k) => k.key_id === sigBlock.key_id);
  if (!key) return { ok: false, reason: `unknown_key: ${sigBlock.key_id}` };
  // Same rules as checkKeyStatus (src/crypto.mjs), from the signed issued_at.
  const issuedMs = typeof payload.issued_at === "string" ? Date.parse(payload.issued_at) : NaN;
  const retired = key.retired_at != null;
  const retiredMs = typeof key.retired_at === "string" ? Date.parse(key.retired_at) : NaN;
  const beforeRetirement = !retired || issuedMs < retiredMs;
  if (key.revoked_at) {
    if (!(key.revocation_reason === "superseded" && issuedMs < Date.parse(key.revoked_at) && beforeRetirement)) {
      return { ok: false, reason: `revoked_key: revoked at ${key.revoked_at}` };
    }
  } else if (!beforeRetirement) {
    return { ok: false, reason: `retired_key: retired at ${key.retired_at}` };
  }

  const subject = payload.subjects[0];
  if (contentHash && subject.digest.value !== contentHash) {
    return {
      ok: false,
      reason: `content_mismatch: expected ${subject.digest.value} got ${contentHash}`,
    };
  }

  const rawPub = b64urlDecode(key.public_key);
  if (rawPub.length !== 32) {
    return { ok: false, reason: "bad_key: public_key must decode to 32 raw bytes" };
  }
  // Bind key_id to the listed public-key fingerprint before any verified result.
  const fingerprint = `ed25519:${toHex(await sha256Bytes(rawPub)).slice(0, 32)}`;
  if (fingerprint !== sigBlock.key_id) {
    return { ok: false, reason: "key_fingerprint_mismatch: key_id does not match the listed public key" };
  }
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + rawPub.length);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(rawPub, ED25519_SPKI_PREFIX.length);

  let cryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
  } catch (e) {
    return {
      ok: false,
      reason: `browser WebCrypto Ed25519 unavailable (${e.message || e}); use the innsigle CLI`,
    };
  }

  const canonicalBytes = new TextEncoder().encode(jcs(payload));
  const payloadDigest = await sha256Bytes(canonicalBytes);
  const sigBytes = b64urlDecode(sigBlock.sig);
  const valid = await crypto.subtle.verify({ name: "Ed25519" }, cryptoKey, sigBytes, payloadDigest);
  if (!valid) return { ok: false, reason: "bad_signature" };
  return { ok: true, key };
}

/** No project config here: only the keys document can say a key is human. */
function isHumanKey(key, keys) {
  if (keys.some((k) => k.key_id === key.key_id && k.role === "build")) return false;
  if (key.role === "human") return true;
  const active = keys.filter((k) => !k.revoked_at);
  return active.length === 1 && active[0] === key && !keys.some((k) => k.role === "build");
}

function isUtcTime(value) {
  return typeof value === "string" && RFC3339_UTC.test(value);
}

function isFilledString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** Same rules as validateReviewPayload (src/review.mjs). */
function isReviewPayload({ innsigle, type, issued_at: issuedAt, issuer, subjects, review, ...rest }) {
  const { reviewer, scope = "full", expires_at: expiresAt } = review;
  const digest = subjects[0].digest;
  return (
    innsigle === "1" &&
    type === REVIEW_TYPE &&
    isUtcTime(issuedAt) &&
    Boolean(issuer.id && issuer.name) &&
    /^ed25519:[0-9a-f]{32}$/.test(issuer.key_id) &&
    Boolean(issuer.key_url && new URL(issuer.key_url)) &&
    Array.isArray(subjects) &&
    subjects.length === 1 &&
    digest.alg === "sha256" &&
    /^[0-9a-f]{64}$/.test(digest.value) &&
    !("colophon" in rest) &&
    review.schema_version === "1" &&
    !("composition" in review || "human_input" in review) &&
    reviewer.key_id === issuer.key_id &&
    (reviewer.name === undefined || isFilledString(reviewer.name)) &&
    (scope === "full" ||
      (Array.isArray(scope) && scope.length > 0 && scope.every(isFilledString) && new Set(scope).size === scope.length)) &&
    (expiresAt === undefined ||
      (isUtcTime(expiresAt) &&
        !Number.isNaN(Date.parse(expiresAt)) &&
        !(Date.parse(expiresAt) <= Date.parse(issuedAt))))
  );
}

/**
 * Same rules as checkReview (src/review.mjs). Reviews sit outside the
 * authorship signature, so each one is checked on its own.
 * @returns {Promise<{ state: "reviewed" | "stale" | "expired", name: string } | null>} null when unverifiable
 */
async function checkReviewInBrowser(review, keysDoc, contentHash) {
  try {
    const { payload, signatures } = review;
    const sigBlock = signatures[0];
    if (!isReviewPayload(payload) || ![undefined, "ed25519"].includes(sigBlock.alg)) return null;
    const { reviewer, expires_at: expiresAt } = payload.review;
    const res = await checkSigned({ payload, sigBlock, keysDoc });
    if (!res.ok || !isHumanKey(res.key, keysDoc.keys)) return null;
    let state = "reviewed";
    if (payload.subjects[0].digest.value !== contentHash) state = "stale";
    else if (expiresAt !== undefined && Date.parse(expiresAt) <= Date.now()) state = "expired";
    return { state, name: reviewer.name || reviewer.key_id };
  } catch {
    return null;
  }
}

async function verifyAttestationInBrowser({ attestation, keysDoc, contentBytes }) {
  const payload = attestation?.payload;
  const problem = colophonProblem(payload);
  if (problem) return { ok: false, reason: `schema: ${problem}` };
  if (!Array.isArray(attestation.signatures) || !attestation.signatures.length) {
    return { ok: false, reason: "schema: missing signatures" };
  }
  const sigBlock = attestation.signatures[0];
  const contentHash = toHex(await sha256Bytes(contentBytes));
  const res = await checkSigned({ payload, sigBlock, keysDoc, contentHash });
  if (!res.ok) return res;
  const reviews = await Promise.all(
    (Array.isArray(attestation.reviews) ? attestation.reviews : []).map((r) =>
      checkReviewInBrowser(r, keysDoc, contentHash),
    ),
  );

  return {
    ok: true,
    issuer: payload.issuer,
    colophon: payload.colophon,
    subject: payload.subjects[0],
    sigBlock,
    keyRole: res.key.role || "signing",
    reviews: reviews.filter(Boolean),
    unverifiedReviews: reviews.filter((r) => !r).length,
    contentHash,
  };
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Exported for tests; browsers ignore named exports of module scripts.
export { verifyAttestationInBrowser };

function mount(container) {
  container.innerHTML = `
    <h2>Verify in your browser</h2>
    <p>Checks SHA-256 content bytes and the Ed25519 signature over RFC 8785 canonical JSON using WebCrypto. Nothing leaves your browser.</p>
    <p>
      <button type="button" id="wv-sample">Verify live sample</button>
    </p>
    <details>
      <summary>Or verify custom files / pasted JSON</summary>
      <div style="display:grid;gap:0.75rem;margin-top:0.75rem;">
        <label>Attestation JSON
          <textarea id="wv-att" rows="5" style="width:100%;font-family:monospace;"></textarea>
        </label>
        <label>Issuer keys.json (leave blank to fetch signed <code>issuer.key_url</code>)
          <textarea id="wv-keys" rows="4" style="width:100%;font-family:monospace;"></textarea>
        </label>
        <label>Content file (exact bytes sealed)
          <input type="file" id="wv-file" />
        </label>
        <label>Or paste exact content text
          <textarea id="wv-content" rows="4" style="width:100%;font-family:monospace;"></textarea>
        </label>
        <p><button type="button" id="wv-run">Verify</button></p>
      </div>
    </details>
    <div id="wv-result" aria-live="polite" style="margin-top:1rem;"></div>
  `;

  const resultEl = container.querySelector("#wv-result");

  function renderResult(res) {
    if (!res.ok) {
      resultEl.innerHTML = `<div class="note" role="status"><strong>INVALID</strong> — ${escapeHtml(res.reason)}</div>`;
      return;
    }
    const colo = res.colophon || {};
    const ings = (colo.ingredients || [])
      .map((i) => `${escapeHtml(i.name)}${i.role ? ` (${escapeHtml(i.role)})` : ""}`)
      .join(" · ");
    const hi =
      colo.human_input && typeof colo.human_input.percent === "number"
        ? `<dt>Human input</dt><dd>${escapeHtml(colo.human_input.percent)}% (declared, method ${escapeHtml(colo.human_input.method || "hi1")})</dd>`
        : "";
    const reviewItems = res.reviews.map((r) => `${escapeHtml(r.name)} (${r.state})`);
    if (res.unverifiedReviews) {
      reviewItems.push(`${res.unverifiedReviews} review${res.unverifiedReviews === 1 ? "" : "s"} could not be verified`);
    }
    const reviews = reviewItems.length ? `<dt>Reviews</dt><dd>${reviewItems.join(", ")}</dd>` : "";
    const ev = colo.evidence?.totals
      ? `<dt>Evidence</dt><dd>${escapeHtml(colo.evidence.schema)} — ${escapeHtml(colo.evidence.totals.units)} units</dd>`
      : "";
    resultEl.innerHTML = `
      <div class="note" role="status">
        <p><strong>Signature valid for these content bytes.</strong> Not a detector and not a truth guarantee.</p>
        <dl>
          <dt>Issuer</dt><dd>${escapeHtml(res.issuer.name)} <code>${escapeHtml(res.issuer.id)}</code></dd>
          <dt>Signing key</dt><dd><code>${escapeHtml(res.sigBlock.key_id)}</code> (${escapeHtml(res.keyRole)} key)</dd>
          <dt>Composition</dt><dd><strong>${escapeHtml(colo.composition)}</strong></dd>
          ${ings ? `<dt>Ingredients</dt><dd>${ings}</dd>` : ""}
          ${hi}
          ${reviews}
          ${ev}
          <dt>SHA-256</dt><dd><code>${escapeHtml(res.contentHash)}</code></dd>
        </dl>
      </div>
    `;
  }

  container.querySelector("#wv-sample").addEventListener("click", async () => {
    resultEl.textContent = "Verifying live sample…";
    try {
      const base = new URL("../../sample/", window.location.href);
      const [pageRes, attRes, keysRes] = await Promise.all([
        fetch(new URL("index.html", base)),
        fetch(new URL(".well-known/innsigle/claims/index.attestation.json", base)),
        fetch(new URL(".well-known/innsigle/keys.json", base)),
      ]);
      if (!pageRes.ok || !attRes.ok || !keysRes.ok) {
        throw new Error("could not fetch live sample artifacts");
      }
      const contentBytes = new Uint8Array(await pageRes.arrayBuffer());
      const attestation = await attRes.json();
      const keysDoc = await keysRes.json();
      const res = await verifyAttestationInBrowser({ attestation, keysDoc, contentBytes });
      renderResult(res);
    } catch (e) {
      renderResult({ ok: false, reason: e.message || String(e) });
    }
  });

  container.querySelector("#wv-run").addEventListener("click", async () => {
    resultEl.textContent = "Verifying…";
    try {
      const attRaw = container.querySelector("#wv-att").value.trim();
      if (!attRaw) throw new Error("paste an attestation JSON first");
      const attestation = JSON.parse(attRaw);
      let keysDoc;
      const keysRaw = container.querySelector("#wv-keys").value.trim();
      if (keysRaw) {
        keysDoc = JSON.parse(keysRaw);
      } else {
        const keyUrl = attestation?.payload?.issuer?.key_url;
        if (!keyUrl) throw new Error("no keys.json provided and attestation has no issuer.key_url");
        const kRes = await fetch(keyUrl);
        if (!kRes.ok) throw new Error(`HTTP ${kRes.status} fetching ${keyUrl}`);
        keysDoc = await kRes.json();
      }
      const fileInput = container.querySelector("#wv-file");
      let contentBytes;
      if (fileInput.files && fileInput.files[0]) {
        contentBytes = new Uint8Array(await fileInput.files[0].arrayBuffer());
      } else {
        contentBytes = new TextEncoder().encode(container.querySelector("#wv-content").value);
      }
      const res = await verifyAttestationInBrowser({ attestation, keysDoc, contentBytes });
      renderResult(res);
    } catch (e) {
      renderResult({ ok: false, reason: e.message || String(e) });
    }
  });
}
