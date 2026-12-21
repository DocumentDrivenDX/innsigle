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
 * Check whether an issuer key is acceptable for a seal made at `issuedAt`.
 *
 * Key-status decisions use the *signed* timestamp: CONTRACT-001 signs
 * SHA-256(JCS(payload)), so `payload.issued_at` cannot be edited without
 * breaking the signature. The envelope's `signatures[].signed_at` sits
 * outside the signature and is never consulted; a claim signed well after
 * "claim build" (e.g. after the key was retired or revoked) stays valid as
 * long as its signed `issued_at` precedes the key event.
 *
 * - `revoked_at`: hard revocation (fail closed) unless `revocation_reason` is
 *   explicitly `"superseded"` and the seal is strictly before `revoked_at` and
 *   also before `retired_at`, when that is set.
 * - `retired_at`: routine rotation — seals dated strictly before `retired_at`
 *   remain verifiable, while anything sealed at/after `retired_at` fails.
 * - Revocation decides the reason when both are set (`revoked_key`).
 * - An unreadable `issued_at`, `revoked_at` or `retired_at` fails closed
 *   wherever it is needed for the decision.
 *
 * The browser verifier (docs/website/static/verify-widget.js) repeats these
 * rules; change both together.
 *
 * Note: someone holding a retired or superseded private key can still backdate
 * a new seal's `issued_at`; that trust trade-off is accepted by design.
 *
 * @param {object} key
 * @param {string} [issuedAt] signed payload timestamp
 * @returns {{ ok: boolean, reason?: string, note?: string }}
 */
export function checkKeyStatus(key, issuedAt) {
  // Comparisons with NaN are false, so anything unreadable fails closed.
  const issuedMs = typeof issuedAt === "string" ? Date.parse(issuedAt) : NaN;
  const retired = key?.retired_at != null;
  const retiredMs = typeof key?.retired_at === "string" ? Date.parse(key.retired_at) : NaN;
  const beforeRetirement = !retired || issuedMs < retiredMs;
  if (key?.revoked_at) {
    if (key.revocation_reason === "superseded" && issuedMs < Date.parse(key.revoked_at) && beforeRetirement) {
      return { ok: true, note: "key_superseded_after_sign" };
    }
    return { ok: false, reason: "revoked_key" };
  }
  if (retired) {
    return beforeRetirement ? { ok: true, note: "key_retired_after_sign" } : { ok: false, reason: "retired_key" };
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
