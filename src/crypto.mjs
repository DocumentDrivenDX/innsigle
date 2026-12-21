import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";
import { jcs } from "./canonical.mjs";

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Raw(data) {
  return createHash("sha256").update(data).digest();
}

export function publicKeyToRaw(spkiOrRaw) {
  if (spkiOrRaw.length === 32) return spkiOrRaw;
  if (spkiOrRaw.length >= 32) return spkiOrRaw.subarray(spkiOrRaw.length - 32);
  throw new Error("invalid public key length");
}

export function keyIdFromPublicKey(publicKeyRaw) {
  const raw = publicKeyToRaw(publicKeyRaw);
  return `ed25519:${sha256Hex(raw).slice(0, 32)}`;
}

/**
 * True when a keys-document entry's `key_id` equals the CONTRACT-001 fingerprint
 * of its listed 32-byte public key bytes (CONTRACT-001 binds identity to the
 * fingerprint, so an id reused over different bytes must never be trusted).
 */
export function keyEntryIsBound(key, keyId) {
  if (!key || typeof key.public_key !== "string") return false;
  let raw;
  try {
    raw = b64urlDecode(key.public_key);
  } catch {
    return false;
  }
  if (raw.length !== 32) return false;
  return keyIdFromPublicKey(raw) === keyId;
}

/** Derive the public key (raw 32 bytes) and key_id from an Ed25519 private key PEM. */
export function publicKeyFromPrivatePem(privateKeyPem) {
  const priv = createPrivateKey(privateKeyPem);
  const pub = createPublicKey(priv);
  const spki = pub.export({ type: "spki", format: "der" });
  const publicKeyRaw = publicKeyToRaw(spki);
  return { publicKeyRaw, keyId: keyIdFromPublicKey(publicKeyRaw) };
}

/**
 * Producers stamp the envelope's `signed_at` from the same clock reading as
 * the payload's `issued_at` (sometimes two adjacent reads, which can straddle
 * a second boundary); anything further apart than this skew means the
 * envelope was edited after signing.
 */
const SIGNED_AT_SKEW_MS = 60_000;

/**
 * Check whether an issuer key is acceptable for a seal made at `issuedAt`.
 *
 * Key-status decisions use the *signed* timestamp: CONTRACT-001 signs
 * SHA-256(JCS(payload)), so `payload.issued_at` cannot be edited without
 * breaking the signature. The envelope's `signatures[].signed_at` sits
 * outside the signature and must never decide key status; a present envelope
 * timestamp is only checked for coherence (see below).
 *
 * - `revoked_at`: hard revocation (fail closed) unless `revocation_reason` is
 *   explicitly `"superseded"` and the seal is strictly before `revoked_at`.
 * - `retired_at`: routine rotation — seals dated strictly before `retired_at`
 *   remain verifiable, while anything sealed at/after `retired_at` fails.
 *
 * Envelope coherence: an unparsable `signed_at` is rejected outright. When the
 * key's lifecycle state makes timestamps decision-relevant (`retired_at` or
 * `revoked_at`), a present `signed_at` must also agree with the signed
 * `issued_at` within producer skew; a larger gap indicates the unsigned
 * envelope was edited after signing (e.g. to dodge retirement or superseded
 * revocation). For keys with no lifecycle events the envelope timestamp
 * influences no decision, so disagreement is ignored (`sign --claim` may
 * legitimately stamp a pre-dated claim with the current clock).
 *
 * @param {object} key
 * @param {string} [issuedAt] signed payload timestamp
 * @param {{ signed_at?: string }} [sigBlock] first signature block (unsigned envelope)
 * @returns {{ ok: boolean, reason?: string, note?: string }}
 */
export function checkKeyStatus(key, issuedAt, sigBlock = null) {
  const issuedMs = typeof issuedAt === "string" ? Date.parse(issuedAt) : NaN;
  const envSignedAt = sigBlock?.signed_at;
  if (typeof envSignedAt === "string" && envSignedAt !== "") {
    const envMs = Date.parse(envSignedAt);
    if (Number.isNaN(envMs)) return { ok: false, reason: "bad_signed_at" };
    const lifecycleRelevant = Boolean(key?.retired_at || key?.revoked_at);
    if (
      lifecycleRelevant &&
      !Number.isNaN(issuedMs) &&
      Math.abs(envMs - issuedMs) > SIGNED_AT_SKEW_MS
    ) {
      return { ok: false, reason: "signed_at_mismatch" };
    }
  }
  const signedMs = issuedMs;
  if (key?.revoked_at) {
    const revMs = Date.parse(key.revoked_at);
    if (
      key.revocation_reason === "superseded" &&
      !Number.isNaN(signedMs) &&
      !Number.isNaN(revMs) &&
      signedMs < revMs
    ) {
      return { ok: true, note: "key_superseded_after_sign" };
    }
    return { ok: false, reason: "revoked_key" };
  }
  if (key?.retired_at) {
    const retMs = Date.parse(key.retired_at);
    if (!Number.isNaN(retMs) && (Number.isNaN(signedMs) || signedMs >= retMs)) {
      return { ok: false, reason: "retired_key" };
    }
    return { ok: true, note: "key_retired_after_sign" };
  }
  return { ok: true };
}

export function rawToSpkiPublic(raw) {
  if (raw.length !== 32) throw new Error("raw public key must be 32 bytes");
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  return Buffer.concat([prefix, raw]);
}

export function generateEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spki = publicKey.export({ type: "spki", format: "der" });
  const publicKeyRaw = publicKeyToRaw(spki);
  const keyId = keyIdFromPublicKey(publicKeyRaw);
  return { publicKeyRaw, privateKeyPem, publicKeyPem, keyId };
}

export function b64url(buf) {
  return buf.toString("base64url");
}

export function b64urlDecode(s) {
  return Buffer.from(s, "base64url");
}

export function signPayload(payload, privateKeyPem) {
  const digest = sha256Raw(jcs(payload));
  const key = createPrivateKey(privateKeyPem);
  return nodeSign(null, digest, key);
}

export function verifyPayload(payload, signature, publicKeyRaw) {
  const digest = sha256Raw(jcs(payload));
  const spki = rawToSpkiPublic(publicKeyRaw);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  return nodeVerify(null, digest, key, signature);
}
