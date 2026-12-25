import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64url, generateEd25519, sha256Hex, signPayload } from "../src/crypto.mjs";
import { loadProject } from "../src/config.mjs";
import { loadPageSeal } from "../src/page-seal.mjs";
import { REVIEW_TYPE } from "../src/review.mjs";

const T0 = "2026-02-01T00:00:00Z";
const keyUrl = "https://h.example/keys.json";

describe("loadPageSeal", () => {
  let repo;
  let source;
  let subjects;
  let k;
  let warnings;

  const writeJson = (rel, value) => writeFileSync(join(repo, ".innsigle", rel), JSON.stringify(value));
  const signed = (type, body) => {
    const payload = {
      innsigle: "1", type, issued_at: T0,
      issuer: { id: "h", name: "H", key_id: k.keyId, key_url: keyUrl },
      subjects, ...body,
    };
    return { payload, signatures: [{ key_id: k.keyId, alg: "ed25519", sig: b64url(signPayload(payload, k.privateKeyPem)) }] };
  };
  const claim = () =>
    signed("https://innsigle.dev/claim/colophon/v1", {
      colophon: { schema_version: "1", composition: "human-authored", ingredients: [] },
    });
  const reviewBy = (name) =>
    signed(REVIEW_TYPE, { review: { schema_version: "1", reviewer: { name, key_id: k.keyId } } });
  const writeClaim = (attestation) => writeJson("public/claims/page-md.attestation.json", attestation);
  const writeKeys = (extra = {}) =>
    writeJson("public/keys.json", {
      keys: [{ key_id: k.keyId, public_key: b64url(k.publicKeyRaw), revoked_at: null, role: "human", ...extra }],
    });
  const load = () => loadPageSeal(source, { project: loadProject(repo), warn: (line) => warnings.push(line) });
  const assertRefused = (reason) => {
    assert.deepEqual(load(), { ok: false, reason });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`page\\.md.*${reason}`));
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "innsigle-page-seal-"));
    mkdirSync(join(repo, ".innsigle/public/claims"), { recursive: true });
    mkdirSync(join(repo, "content"));
    source = join(repo, "content/page.md");
    writeFileSync(source, "# page\n");
    subjects = [{ digest: { alg: "sha256", value: sha256Hex("# page\n") } }];
    k = generateEd25519();
    warnings = [];
    writeJson("config.json", {
      issuer: { id: "h", name: "H", key_id: k.keyId, key_url: keyUrl },
      content_root: "content",
    });
    writeKeys();
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("returns a verified claim with only the reviews that verify", () => {
    const altered = reviewBy("Ada");
    altered.payload.review.reviewer.name = "Someone Else";
    writeClaim({ ...claim(), reviews: [altered, { signatures: [null] }, null, reviewBy("Ada")] });
    const seal = load();
    assert.equal(seal.ok, true, seal.reason);
    assert.equal(seal.slug, "page-md");
    assert.deepEqual(seal.reviews.map((r) => [r.state, r.review.reviewer.name]), [["REVIEWED", "Ada"]]);
    assert.deepEqual(warnings, []);
  });

  it("returns nothing, without a warning, for a file with no claim", () => {
    assert.deepEqual(load(), { ok: false });
    assert.deepEqual(warnings, []);
  });

  it("refuses an altered signature over matching bytes", () => {
    const attestation = claim();
    attestation.payload.colophon.composition = "mixed";
    writeClaim(attestation);
    assertRefused("bad_signature");
  });

  it("refuses a claim issued after its key was retired", () => {
    writeClaim(claim());
    writeKeys({ retired_at: "2026-01-01T00:00:00Z" });
    assertRefused("retired_key");
  });

  it("refuses when the keys document is missing", () => {
    writeClaim(claim());
    rmSync(join(repo, ".innsigle/public/keys.json"));
    assertRefused("unreadable_keys");
  });

  it("refuses when the keys document is malformed", () => {
    writeClaim(claim());
    const key = { key_id: k.keyId, public_key: b64url(k.publicKeyRaw), revoked_at: null, role: "human" };
    for (const doc of [
      { keys: [null] },
      { keys: [key, null] },
      { keys: [{ ...key, public_key: 5 }] },
      { keys: [key], endorsements: [null] },
    ]) {
      warnings = [];
      writeJson("public/keys.json", doc);
      assertRefused("unreadable_keys");
    }
  });

  it("refuses a source that cannot be read", () => {
    writeClaim(claim());
    rmSync(source);
    mkdirSync(source);
    assertRefused("unreadable_source");
  });

  it("refuses edited source bytes and an unreadable claim", () => {
    writeClaim(claim());
    writeFileSync(source, "# edited\n");
    assertRefused("content_mismatch");
    warnings = [];
    writeClaim({ payload: { innsigle: "1" }, signatures: [null] });
    assertRefused("schema");
  });
});
