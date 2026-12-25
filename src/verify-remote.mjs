/**
 * Online verification & ADR-003 Web of Trust (D2 + D5).
 *
 * - Fetches remote content, `.well-known/innsigle/claims/...` documents, or the
 *   source seal a page embeds (reported, never VALID) when `innsigle verify` is
 *   given an http(s):// URL.
 * - Fetches issuer keys directly from the signed `payload.issuer.key_url`
 *   (ADR-003 D2) when `--keys` is an http(s) URL or omitted in remote mode.
 * - Performs bounded BFS from a caller's `--pin` set over signed
 *   `key-endorsement` edges (ADR-003 D5, default maxDepth=3, cycle-safe).
 */
import { readFileSync } from "node:fs";
import { validateColophonPayload } from "./colophon-claim.mjs";
import { b64urlDecode, checkKeyStatus, keyIdFromPublicKey, sha256Hex, verifyPayload } from "./crypto.mjs";
import { ENDORSEMENT_TYPE, loadEndorsements } from "./review.mjs";

export function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

/**
 * Default cap on downloaded response bytes for remote verify fetches.
 * Attestations and keys documents are small JSON; this bound stops a hostile
 * or broken server from exhausting memory. Override via `maxBytes`.
 */
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

/**
 * Fetch raw bytes with a timeout, a byte cap, and manual redirect handling:
 * redirects are followed on any host (as native fetch would), but each hop is
 * checked individually — at most `MAX_REDIRECT_HOPS` redirects are followed,
 * a hop may not downgrade https to http, and the target must stay within the
 * http(s) schemes. Bodies are bounded by `maxBytes` (checked against
 * Content-Length first, then enforced while streaming so oversized bodies
 * abort mid-transfer). Any failure aborts the request.
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function fetchBytes(url, opts = {}) {
  const fetchFn = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("fetch is not available in this runtime");
  }
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let current = new URL(String(url));
    for (let hop = 0; ; hop++) {
      if (hop > MAX_REDIRECT_HOPS) {
        throw new Error(`too many redirects fetching ${url}`);
      }
      const res = await fetchFn(current.href, {
        redirect: "manual",
        signal: ac.signal,
        headers: { Accept: "*/*" },
      });
      if (REDIRECT_STATUSES.has(res.status)) {
        // Drain the redirect body so the connection can be reused/aborted cleanly.
        if (res.body && typeof res.body.cancel === "function") {
          await res.body.cancel().catch(() => {});
        }
        const location = res.headers?.get?.("location");
        if (!location) {
          throw new Error(`HTTP ${res.status} redirect without Location fetching ${current.href}`);
        }
        let next;
        try {
          next = new URL(location, current);
        } catch {
          throw new Error(`invalid redirect Location "${location}" from ${current.href}`);
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          throw new Error(
            `refusing redirect from ${current.href} to unsupported scheme ${next.protocol}`,
          );
        }
        // Compared against the current hop, not the start URL, so an earlier
        // upgrade to https cannot be walked back down to http later in the chain.
        if (current.protocol === "https:" && next.protocol !== "https:") {
          throw new Error(
            `refusing redirect downgrade from https to ${next.protocol} for ${current.href}`,
          );
        }
        current = next;
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
      }
      const declared = Number(res.headers?.get?.("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(
          `response from ${url} exceeds byte cap (${declared} > ${maxBytes} bytes)`,
        );
      }
      return await readBoundedBody(res, maxBytes, url);
    }
  } catch (err) {
    // The one place refusals are released: discards any unread body.
    ac.abort();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read a response body incrementally, throwing once it exceeds `maxBytes`.
 * Responses always carry a stream body here; a bodyless success (e.g. 204)
 * yields an empty buffer.
 */
async function readBoundedBody(res, maxBytes, url) {
  if (!res.body) {
    return Buffer.alloc(0);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(
          `response from ${url} exceeds byte cap (> ${maxBytes} bytes)`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* stream already released */
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Fetch and parse JSON from an http(s) URL.
 * @param {string} url
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 */
export async function fetchJson(url, opts = {}) {
  const buf = await fetchBytes(url, opts);
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new Error(`invalid JSON from ${url}`);
  }
}

/**
 * Extract the first embedded `<script type="application/innsigle+json">` JSON
 * attestation from an HTML document, if present.
 * @param {string} html
 * @returns {object | null}
 */
export function extractEmbeddedAttestation(html) {
  const m = String(html || "").match(
    /<script\b[^>]*\btype=["']application\/innsigle\+json["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1].trim());
  } catch {
    return null;
  }
}

/**
 * Candidate `.well-known/innsigle/claims/...` URLs for a fetched page URL.
 * Mirrors the sample layout (`/sample/` -> `/sample/.well-known/innsigle/claims/index.attestation.json`)
 * as well as root-level well-known paths.
 * @param {string} pageUrl
 * @returns {string[]}
 */
export function candidateAttestationUrls(pageUrl) {
  const u = new URL(pageUrl);
  const out = [];
  const pathname = u.pathname || "/";
  const baseDir = pathname.endsWith("/")
    ? pathname
    : pathname.slice(0, pathname.lastIndexOf("/") + 1);
  const file = pathname.endsWith("/")
    ? "index"
    : pathname.slice(pathname.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "") || "index";
  const slug = (pathname.replace(/^\/+/, "") || "index")
    .replace(/\/$/, "/index")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  out.push(`${u.origin}${baseDir}.well-known/innsigle/claims/${file}.attestation.json`);
  if (slug && slug !== file) {
    out.push(`${u.origin}${baseDir}.well-known/innsigle/claims/${slug}.attestation.json`);
  }
  if (baseDir !== "/") {
    out.push(`${u.origin}/.well-known/innsigle/claims/${slug || file}.attestation.json`);
    out.push(`${u.origin}/.well-known/innsigle/claims/${file}.attestation.json`);
  }
  return [...new Set(out)];
}

/**
 * The first well-known attestation that is a colophon claim for these bytes,
 * else the first well-formed one (so verification reports why it fails), else
 * null. Signatures are checked by the caller.
 */
async function discoverWellKnownAttestation(pageUrl, contentBytes, fetchImpl) {
  const digest = sha256Hex(contentBytes);
  let fallback = null;
  for (const candidate of candidateAttestationUrls(pageUrl)) {
    let att;
    try {
      att = await fetchJson(candidate, { fetchImpl });
    } catch {
      continue;
    }
    const payload = att?.payload;
    if (!payload || typeof payload !== "object") continue;
    if (!Array.isArray(att.signatures) || !att.signatures.length) continue;
    if (!validateColophonPayload(payload) && payload.subjects[0].digest.value === digest) return att;
    fallback ??= att;
  }
  return fallback;
}

/**
 * Load content bytes, attestation JSON, and keys JSON when one or more inputs
 * are remote http(s) URLs (or `--fetch-keys` is set). Keys are not loaded
 * (`keysDoc` is null) when the payload is not a well-formed colophon claim.
 *
 * @param {{
 *   contentArg?: string,
 *   attArg?: string,
 *   keysArg?: string,
 *   fetchKeys?: boolean,
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<{
 *   contentBytes: Buffer,
 *   attestation: object,
 *   keysDoc: object | null,
 *   embeddedSourceSeal?: boolean,
 * }>}
 */
export async function loadRemoteVerifyInputs(opts) {
  const { contentArg, attArg, keysArg, fetchKeys, fetchImpl } = opts;
  if (!contentArg) {
    throw new Error("verify requires a content file or http(s) URL");
  }
  const contentBytes = isHttpUrl(contentArg)
    ? await fetchBytes(contentArg, { fetchImpl })
    : readFileSync(contentArg);

  let attestation = null;
  let embeddedSourceSeal = false;
  if (attArg) {
    attestation = isHttpUrl(attArg)
      ? await fetchJson(attArg, { fetchImpl })
      : JSON.parse(readFileSync(attArg, "utf8"));
  } else if (isHttpUrl(contentArg)) {
    // The embedded <script type="application/innsigle+json"> seal skips the page
    // digest check, so it is used only when no well-formed well-known claim exists.
    attestation = await discoverWellKnownAttestation(contentArg, contentBytes, fetchImpl);
    if (!attestation) {
      const embedded = extractEmbeddedAttestation(contentBytes.toString("utf8"));
      if (embedded) {
        attestation = embedded;
        embeddedSourceSeal = true;
      }
    }
    if (!attestation) {
      throw new Error(
        `could not discover attestation for ${contentArg} (pass --attestation <file|url>)`,
      );
    }
  } else {
    throw new Error("missing --attestation");
  }

  let keysDoc = null;
  if (validateColophonPayload(attestation?.payload)) {
    return { contentBytes, attestation, keysDoc, embeddedSourceSeal };
  }
  if (keysArg) {
    keysDoc = isHttpUrl(keysArg)
      ? await fetchJson(keysArg, { fetchImpl })
      : JSON.parse(readFileSync(keysArg, "utf8"));
  } else if (isHttpUrl(contentArg) || isHttpUrl(attArg) || fetchKeys) {
    const keyUrl = attestation.payload.issuer.key_url;
    if (!isHttpUrl(keyUrl)) {
      throw new Error(
        `cannot fetch issuer keys: payload.issuer.key_url is not an http(s) URL (${keyUrl})`,
      );
    }
    keysDoc = await fetchJson(keyUrl, { fetchImpl });
  } else {
    throw new Error("missing --keys (or pass --fetch-keys to load signed issuer.key_url)");
  }

  return { contentBytes, attestation, keysDoc, embeddedSourceSeal };
}

/**
 * Verify a single key-endorsement attestation against its endorser's keysDoc.
 * @param {object} att
 * @param {object} endorserKeysDoc
 * @returns {{ ok: boolean, endorserKeyId?: string, endorserKeyUrl?: string, subjectKeyId?: string, subjectKeyUrl?: string, level?: string, purpose?: string }}
 */
export function verifyEndorsementAttestation(att, endorserKeysDoc) {
  const pl = att?.payload;
  if (!pl || pl.type !== ENDORSEMENT_TYPE || !att?.signatures?.length) return { ok: false };
  const sb = att.signatures[0];
  if (!sb || (sb.alg && sb.alg !== "ed25519") || sb.key_id !== pl.issuer?.key_id) {
    return { ok: false };
  }
  const key = endorserKeysDoc?.keys?.find((k) => k.key_id === sb.key_id);
  if (!key) return { ok: false };
  if (!checkKeyStatus(key, pl.issued_at).ok) return { ok: false };
  const pubRaw = b64urlDecode(key.public_key || "");
  if (pubRaw.length !== 32) return { ok: false };
  // Bind key_id to the listed public-key fingerprint (CONTRACT-001): a keys
  // document entry must not reuse one key_id over another key's bytes.
  if (keyIdFromPublicKey(pubRaw) !== sb.key_id) return { ok: false };
  let valid = false;
  try {
    valid = verifyPayload(pl, b64urlDecode(sb.sig || ""), pubRaw);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false };
  const e = pl.endorsement;
  if (!e?.subject_key_id || e.level === "unknown") return { ok: false };
  return {
    ok: true,
    endorserKeyId: sb.key_id,
    endorserKeyUrl: pl.issuer.key_url,
    subjectKeyId: e.subject_key_id,
    subjectKeyUrl: e.subject_key_url,
    level: e.level || "full",
    purpose: e.purpose || "seal-recognition",
  };
}

function normalizedUrl(url) {
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/**
 * ADR-003 D5 normative Web of Trust BFS check from a verifier's pin set.
 *
 * A pin matches the target by key_id alone. Every endorsement hop matches both
 * key_id and key_url, so transitive recognition requires `targetKeyUrl` (the
 * signed `issuer.key_url` of the claim being checked).
 *
 * Accepts local endorsements (from `.innsigle/public/endorsements/` or passed
 * directly) and optionally fetches remote endorsement attestations referenced
 * in issuer documents when `fetchImpl` / `allowRemote` is enabled.
 *
 * @param {{
 *   targetKeyId: string,
 *   targetKeyUrl?: string,
 *   pins: string[],
 *   maxDepth?: number,
 *   keysDocs?: object[],
 *   localEndorsementDirs?: string[],
 *   endorsements?: object[],
 *   allowRemote?: boolean,
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<{ recognized: boolean, mode: "direct" | "transitive" | "unrecognized", path: string[] }>}
 */
export async function checkTrustPath(opts) {
  const {
    targetKeyId,
    targetKeyUrl,
    pins = [],
    maxDepth = 3,
    keysDocs = [],
    localEndorsementDirs = [],
    endorsements = [],
    allowRemote = false,
    fetchImpl,
  } = opts;
  const pinSet = new Set(pins.filter(Boolean));
  if (!pinSet.size) {
    return { recognized: false, mode: "unrecognized", path: [] };
  }
  if (pinSet.has(targetKeyId)) {
    return { recognized: true, mode: "direct", path: [targetKeyId] };
  }

  // Index known keysDocs by key_id for signature verification of endorsers.
  const keysByKeyId = new Map();
  const keysDocsByUrl = new Map();
  const registerKeysDoc = (doc, url) => {
    if (!doc?.keys) return;
    if (url) keysDocsByUrl.set(url, doc);
    for (const k of doc.keys) {
      if (k?.key_id) keysByKeyId.set(k.key_id, doc);
    }
  };
  for (const doc of keysDocs) registerKeysDoc(doc);

  // Collect endorsement attestations (local + explicit + remote index fetch).
  const allAtts = [...endorsements, ...loadEndorsements(localEndorsementDirs)];
  if (allowRemote) {
    const fetchedUrls = new Set();
    for (const doc of keysDocs) {
      for (const entry of doc?.endorsements || []) {
        const attUrl = entry?.attestation_url;
        if (!attUrl || !isHttpUrl(attUrl) || fetchedUrls.has(attUrl)) continue;
        fetchedUrls.add(attUrl);
        try {
          const att = await fetchJson(attUrl, { fetchImpl });
          allAtts.push(att);
        } catch {
          /* ignore unreachable remote endorsement */
        }
      }
    }
  }

  // Build adjacency list: endorserKeyId -> verified endorsements, URLs normalized.
  const edges = new Map();
  for (const att of allAtts) {
    const endorserId = att?.payload?.issuer?.key_id;
    const endorserUrl = att?.payload?.issuer?.key_url;
    if (!endorserId) continue;
    let doc = keysByKeyId.get(endorserId) || (endorserUrl ? keysDocsByUrl.get(endorserUrl) : null);
    if (!doc && allowRemote && isHttpUrl(endorserUrl)) {
      try {
        doc = await fetchJson(endorserUrl, { fetchImpl });
        registerKeysDoc(doc, endorserUrl);
      } catch {
        doc = null;
      }
    }
    if (!doc) continue;
    const verified = verifyEndorsementAttestation(att, doc);
    if (!verified.ok) continue;
    verified.endorserKeyUrl = normalizedUrl(verified.endorserKeyUrl);
    verified.subjectKeyUrl = normalizedUrl(verified.subjectKeyUrl);
    if (!verified.subjectKeyUrl) continue;
    if (!edges.has(verified.endorserKeyId)) edges.set(verified.endorserKeyId, []);
    edges.get(verified.endorserKeyId).push(verified);
  }

  // BFS from pinSet up to maxDepth hops, rejecting cycles. A node is
  // (key_id, key_url); a pin has no URL, so any endorsement it signed counts.
  const targetUrl = normalizedUrl(targetKeyUrl);
  const queue = [];
  const visited = new Set();
  for (const p of pinSet) {
    queue.push({ keyId: p, keyUrl: null, path: [p], depth: 0 });
  }
  while (queue.length) {
    const cur = queue.shift();
    if (cur.depth >= maxDepth) continue;
    for (const edge of edges.get(cur.keyId) || []) {
      if (cur.keyUrl && edge.endorserKeyUrl !== cur.keyUrl) continue;
      const next = edge.subjectKeyId;
      const node = `${next} ${edge.subjectKeyUrl}`;
      if (pinSet.has(next) || visited.has(node)) continue;
      const nextPath = [...cur.path, next];
      if (next === targetKeyId && edge.subjectKeyUrl === targetUrl) {
        return { recognized: true, mode: "transitive", path: nextPath };
      }
      visited.add(node);
      queue.push({ keyId: next, keyUrl: edge.subjectKeyUrl, path: nextPath, depth: cur.depth + 1 });
    }
  }

  return { recognized: false, mode: "unrecognized", path: [] };
}
