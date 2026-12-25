import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { b64url, generateEd25519, keyEntryIsBound, sha256Hex, signPayload } from "../src/crypto.mjs";
import { checkDerivation, DERIVATION_TYPE } from "../src/derive.mjs";
import { checkReview, ENDORSEMENT_TYPE, makeRoles, REVIEW_TYPE } from "../src/review.mjs";
import { checkTrustPath } from "../src/verify-remote.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const T0 = "2026-01-01T00:00:00Z";

function keyEntry(keyId, publicKeyRaw, extra = {}) {
  return { key_id: keyId, alg: "ed25519", public_key: b64url(publicKeyRaw), created_at: T0, revoked_at: null, ...extra };
}

/**
 * Load the browser verifier under Bun: it is a browser module script with a
 * relative "./canonical.mjs" import that only ships after site build, so stage
 * a copy plus the canonical module in a temp dir and stub `document`.
 */
async function loadWidgetVerifier() {
  const dir = mkdtempSync(join(tmpdir(), "innsigle-widget-"));
  try {
    copyFileSync(join(root, "docs/website/static/verify-widget.js"), join(dir, "verify-widget.js"));
    copyFileSync(join(root, "src/canonical.mjs"), join(dir, "canonical.mjs"));
    globalThis.document = { getElementById: () => null };
    const mod = await import(pathToFileURL(join(dir, "verify-widget.js")).href);
    return { verify: mod.verifyAttestationInBrowser, dir };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function colophonClaim({ issuerKeyId, issuerUrl, digest }) {
  return {
    innsigle: "1",
    type: "https://innsigle.dev/claim/colophon/v1",
    issued_at: T0,
    issuer: { id: "h", name: "H", key_id: issuerKeyId, key_url: issuerUrl },
    subjects: [{ digest: { alg: "sha256", value: digest } }],
    colophon: { schema_version: "1", composition: "human-authored", ingredients: [{ kind: "human", name: "Ada" }] },
  };
}

describe("key_id fingerprint binding: roles, reviews, derivations, widget, WoT", () => {
  it("makeRoles does not grant the build-signing endorsement role when the endorser key_id is unbound", () => {
    const humanK = generateEd25519();
    const attackerK = generateEd25519();
    const targetK = generateEd25519();

    const endorsePayload = {
      innsigle: "1",
      type: ENDORSEMENT_TYPE,
      issued_at: T0,
      issuer: { id: "h", name: "H", key_id: humanK.keyId, key_url: "https://h.example/keys.json" },
      endorsement: {
        subject_key_id: targetK.keyId,
        subject_key_url: "https://target.example/keys.json",
        level: "full",
        purpose: "build-signing",
      },
    };
    // Signed by the attacker key but labeled with the human key_id.
    const att = {
      payload: endorsePayload,
      payload_encoding: "json",
      signatures: [{ key_id: humanK.keyId, alg: "ed25519", sig: b64url(signPayload(endorsePayload, attackerK.privateKeyPem)), signed_at: T0 }],
    };
    // Properly signed variant for the positive control.
    const attBound = {
      payload: endorsePayload,
      payload_encoding: "json",
      signatures: [{ key_id: humanK.keyId, alg: "ed25519", sig: b64url(signPayload(endorsePayload, humanK.privateKeyPem)), signed_at: T0 }],
    };

    // keysDoc lists the attacker bytes under the human key_id (unbound entry),
    // plus one unrelated signing key so the single-active-key fallback cannot fire.
    const keysDoc = {
      innsigle_issuer: "1",
      issuer_id: "h",
      issuer_name: "H",
      keys: [keyEntry(humanK.keyId, attackerK.publicKeyRaw), keyEntry(targetK.keyId, targetK.publicKeyRaw, { role: "signing" })],
      endorsements: [],
    };

    const roles = makeRoles({ keysDoc, endorsements: [att] });
    assert.equal(roles.isBuild(targetK.keyId), false, "unbound endorser must not confer build role");
    assert.equal(roles.isHuman(humanK.keyId), false, "unbound endorser must not confer human role");

    // Positive control: the same endorsement verifies when the bytes are bound.
    const goodDoc = {
      ...keysDoc,
      keys: [keyEntry(humanK.keyId, humanK.publicKeyRaw), keysDoc.keys[1]],
    };
    const goodRoles = makeRoles({ keysDoc: goodDoc, endorsements: [attBound] });
    assert.equal(goodRoles.isBuild(targetK.keyId), true);
  });

  it("checkReview rejects a review whose reviewer key_id is not the fingerprint of the listed public key", () => {
    const reviewerK = generateEd25519();
    const attackerK = generateEd25519();
    const contentDigest = sha256Hex(Buffer.from("<p>x</p>\n"));

    const payload = {
      innsigle: "1",
      type: REVIEW_TYPE,
      issued_at: T0,
      issuer: { id: "r", name: "R", key_id: reviewerK.keyId, key_url: "https://r.example/keys.json" },
      subjects: [{ digest: { alg: "sha256", value: contentDigest } }],
      review: { schema_version: "1", reviewer: { key_id: reviewerK.keyId, name: "Pat" } },
    };
    const review = {
      payload,
      payload_encoding: "json",
      signatures: [{ key_id: reviewerK.keyId, alg: "ed25519", sig: b64url(signPayload(payload, attackerK.privateKeyPem)), signed_at: T0 }],
    };
    const keysDoc = {
      innsigle_issuer: "1",
      issuer_id: "h",
      issuer_name: "H",
      keys: [keyEntry(reviewerK.keyId, attackerK.publicKeyRaw)],
      endorsements: [],
    };
    const roles = { isHuman: () => true, isBuild: () => false, endorserOf: () => true };

    const res = checkReview({ review, keysDoc, roles, contentDigest, now: Date.parse(T0) });
    assert.equal(res.state, "REVIEW-INVALID");
    assert.match(res.reason || "", /key_fingerprint_mismatch/);
    assert.notEqual(res.state, "REVIEWED");
  });

  it("checkDerivation rejects a derivation whose issuer key_id is not the fingerprint of the listed public key", () => {
    const buildK = generateEd25519();
    const attackerK = generateEd25519();
    const inputDigest = sha256Hex(Buffer.from("input\n"));
    const outputDigest = sha256Hex(Buffer.from("output\n"));

    const payload = {
      innsigle: "1",
      type: DERIVATION_TYPE,
      issued_at: T0,
      issuer: { id: "b", name: "B", key_id: buildK.keyId, key_url: "https://b.example/keys.json" },
      subjects: [{ path: "dist/out.html", digest: { alg: "sha256", value: outputDigest } }],
      derivation: {
        schema_version: "1",
        transform: { name: "build", version: "1" },
        inputs: [{ path: "src/in.md", digest: { alg: "sha256", value: inputDigest }, reviews: [] }],
      },
    };
    const att = {
      payload,
      payload_encoding: "json",
      signatures: [{ key_id: buildK.keyId, alg: "ed25519", sig: b64url(signPayload(payload, attackerK.privateKeyPem)), signed_at: T0 }],
    };
    const keysDoc = {
      innsigle_issuer: "1",
      issuer_id: "h",
      issuer_name: "H",
      keys: [keyEntry(buildK.keyId, attackerK.publicKeyRaw, { role: "build" })],
      endorsements: [],
    };
    const roles = { isHuman: () => false, isBuild: () => true, endorserOf: () => true };

    const res = checkDerivation({ att, keysDoc, roles, now: Date.parse(T0) });
    assert.equal(res.ok, false);
    assert.match(res.reason || "", /key_fingerprint_mismatch/);
    assert.equal(res.code, 4);
  });

  it("browser verifier rejects an attestation whose key_id is not the fingerprint of the listed public key", async () => {
    const { verify, dir } = await loadWidgetVerifier();
    try {
      const victimK = generateEd25519();
      const attackerK = generateEd25519();
      const contentBytes = new TextEncoder().encode("<p>hello</p>\n");
      const contentHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", contentBytes)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      const claim = colophonClaim({
        issuerKeyId: victimK.keyId,
        issuerUrl: "https://victim.example/keys.json",
        digest: contentHash,
      });
      const attestation = {
        payload: claim,
        payload_encoding: "json",
        signatures: [{ key_id: victimK.keyId, alg: "ed25519", sig: b64url(signPayload(claim, attackerK.privateKeyPem)), signed_at: T0 }],
      };
      const keysDoc = {
        innsigle_issuer: "1",
        issuer_id: "victim",
        issuer_name: "Victim",
        keys: [keyEntry(victimK.keyId, attackerK.publicKeyRaw)],
      };

      const res = await verify({ attestation, keysDoc, contentBytes });
      assert.equal(res.ok, false);
      assert.match(res.reason || "", /key_fingerprint_mismatch/);

      // Positive control: correctly bound key verifies fully under WebCrypto.
      const goodKeysDoc = { ...keysDoc, keys: [keyEntry(victimK.keyId, victimK.publicKeyRaw)] };
      const goodClaim = colophonClaim({
        issuerKeyId: victimK.keyId,
        issuerUrl: "https://victim.example/keys.json",
        digest: contentHash,
      });
      const goodAtt = {
        payload: goodClaim,
        payload_encoding: "json",
        signatures: [{ key_id: victimK.keyId, alg: "ed25519", sig: b64url(signPayload(goodClaim, victimK.privateKeyPem)), signed_at: T0 }],
      };
      const okRes = await verify({ attestation: goodAtt, keysDoc: goodKeysDoc, contentBytes });
      assert.equal(okRes.ok, true, `positive control failed: ${okRes.reason}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("web-of-trust traversal ignores endorsement edges whose endorser key_id is unbound", async () => {
    const pinK = generateEd25519();
    const attackerK = generateEd25519();
    const targetK = generateEd25519();

    const endorsePayload = {
      innsigle: "1",
      type: ENDORSEMENT_TYPE,
      issued_at: T0,
      issuer: { id: "pin", name: "Pin", key_id: pinK.keyId, key_url: "https://pin.example/keys.json" },
      endorsement: {
        subject_key_id: targetK.keyId,
        subject_key_url: "https://target.example/keys.json",
        level: "full",
        purpose: "seal-recognition",
      },
    };
    // Attestation signed by the attacker key but presented under the pinned id.
    const att = {
      payload: endorsePayload,
      payload_encoding: "json",
      signatures: [{ key_id: pinK.keyId, alg: "ed25519", sig: b64url(signPayload(endorsePayload, attackerK.privateKeyPem)), signed_at: T0 }],
    };
    // Properly signed variant for the positive control.
    const attBound = {
      payload: endorsePayload,
      payload_encoding: "json",
      signatures: [{ key_id: pinK.keyId, alg: "ed25519", sig: b64url(signPayload(endorsePayload, pinK.privateKeyPem)), signed_at: T0 }],
    };
    const pinDocUnbound = {
      innsigle_issuer: "1",
      issuer_id: "pin",
      issuer_name: "Pin",
      keys: [keyEntry(pinK.keyId, attackerK.publicKeyRaw)],
      endorsements: [{ attestation_url: "https://pin.example/endorsement.attestation.json" }],
    };

    const trust = await checkTrustPath({
      targetKeyId: targetK.keyId,
      targetKeyUrl: "https://target.example/keys.json",
      pins: [pinK.keyId],
      maxDepth: 3,
      keysDocs: [pinDocUnbound],
      endorsements: [att],
    });
    assert.equal(trust.recognized, false, "unbound endorser edge must not be traversed");

    // Positive control: bound bytes make the same edge traverse.
    const pinDocBound = {
      ...pinDocUnbound,
      keys: [keyEntry(pinK.keyId, pinK.publicKeyRaw)],
    };
    const okTrust = await checkTrustPath({
      targetKeyId: targetK.keyId,
      targetKeyUrl: "https://target.example/keys.json",
      pins: [pinK.keyId],
      maxDepth: 3,
      keysDocs: [pinDocBound],
      endorsements: [attBound],
    });
    assert.equal(okTrust.recognized, true);
    assert.equal(okTrust.mode, "transitive");
  });

  it("keyEntryIsBound accepts matching ids and rejects reused ids over foreign bytes", () => {
    const k = generateEd25519();
    const other = generateEd25519();
    assert.equal(keyEntryIsBound(keyEntry(k.keyId, k.publicKeyRaw), k.keyId), true);
    assert.equal(keyEntryIsBound(keyEntry(k.keyId, other.publicKeyRaw), k.keyId), false);
    assert.equal(keyEntryIsBound(keyEntry(k.keyId, Buffer.alloc(31)), k.keyId), false);
    assert.equal(keyEntryIsBound(null, k.keyId), false);
    assert.equal(
      keyEntryIsBound({ key_id: k.keyId, public_key: "not-base64!!" }, k.keyId),
      false,
    );
  });
});