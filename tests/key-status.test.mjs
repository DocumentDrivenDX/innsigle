import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { b64url, generateEd25519, sha256Hex, signPayload } from "../src/crypto.mjs";
import { checkAttestation, checkColophonAttestation } from "../src/status.mjs";
import { checkReview, ENDORSEMENT_TYPE, makeRoles, REVIEW_TYPE, validateReviewPayload } from "../src/review.mjs";
import { checkDerivation, DERIVATION_TYPE } from "../src/derive.mjs";
import { verifyEndorsementAttestation } from "../src/verify-remote.mjs";

// Every caller and the browser verifier must reach the same verdict, decided
// from the signed payload.issued_at.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const RETIRED = "2026-03-01T00:00:00Z";
const REVOKED = "2026-06-01T00:00:00Z";
const BEFORE = "2026-02-01T00:00:00Z";
const BETWEEN = "2026-04-01T00:00:00Z";
const AFTER = "2026-07-01T00:00:00Z";

const superseded = { revoked_at: REVOKED, revocation_reason: "superseded" };
const retired = { retired_at: RETIRED };

const CASES = [
  ["active key", {}, AFTER, null],
  ["retired, sealed before", retired, BEFORE, null],
  ["retired, sealed at retirement", retired, RETIRED, "retired_key"],
  ["retired, sealed after", retired, AFTER, "retired_key"],
  ["superseded, sealed before", superseded, BEFORE, null],
  ["superseded, sealed at revocation", superseded, REVOKED, "revoked_key"],
  ["superseded, sealed after", superseded, AFTER, "revoked_key"],
  ["retired then superseded, sealed before both", { ...retired, ...superseded }, BEFORE, null],
  ["retired then superseded, sealed between", { ...retired, ...superseded }, BETWEEN, "revoked_key"],
  ["retired then superseded, sealed after both", { ...retired, ...superseded }, AFTER, "revoked_key"],
  ["compromised, sealed before", { revoked_at: REVOKED, revocation_reason: "compromised" }, BEFORE, "revoked_key"],
  ["revoked without a reason, sealed before", { revoked_at: REVOKED }, BEFORE, "revoked_key"],
  ["unparsable retired_at", { retired_at: "soon" }, BEFORE, "retired_key"],
  ["non-string retired_at", { retired_at: 0 }, BEFORE, "retired_key"],
  ["unparsable retired_at, superseded", { retired_at: "soon", ...superseded }, BEFORE, "revoked_key"],
  ["unparsable revoked_at, superseded", { ...superseded, revoked_at: "soon" }, BEFORE, "revoked_key"],
  // Date.parse would coerce this array into a date before retirement.
  ["non-string issued_at, retired", retired, [BEFORE], "retired_key"],
  ["non-string issued_at, superseded", superseded, [BEFORE], "revoked_key"],
  ["unparsable issued_at, retired", retired, "soon", "retired_key"],
];

function fixture(lifecycle, issuedAt, signedAt = issuedAt, edit = () => {}) {
  const k = generateEd25519();
  const contentBytes = Buffer.from("<p>hi</p>\n");
  const payload = {
    innsigle: "1",
    type: "https://innsigle.dev/claim/colophon/v1",
    issued_at: issuedAt,
    issuer: { id: "h", name: "H", key_id: k.keyId, key_url: "https://h.example/keys.json" },
    subjects: [{ digest: { alg: "sha256", value: sha256Hex(contentBytes) } }],
    colophon: { schema_version: "1", composition: "human-authored", ingredients: [{ kind: "human", name: "Ada" }] },
  };
  edit(payload);
  return {
    contentBytes,
    attestation: {
      payload,
      payload_encoding: "json",
      signatures: [{ key_id: k.keyId, alg: "ed25519", sig: b64url(signPayload(payload, k.privateKeyPem)), signed_at: signedAt }],
    },
    keysDoc: {
      innsigle_issuer: "1",
      issuer_id: "h",
      issuer_name: "H",
      keys: [{ key_id: k.keyId, alg: "ed25519", public_key: b64url(k.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null, ...lifecycle }],
      endorsements: [],
    },
  };
}

// The widget imports ./canonical.mjs, which is only beside it after a site build.
async function loadWidget(dir) {
  copyFileSync(join(root, "docs/website/static/verify-widget.js"), join(dir, "verify-widget.js"));
  copyFileSync(join(root, "src/canonical.mjs"), join(dir, "canonical.mjs"));
  globalThis.document ??= { getElementById: () => null };
  return (await import(pathToFileURL(join(dir, "verify-widget.js")).href)).verifyAttestationInBrowser;
}

function cliVerify(dir, f) {
  const paths = { attestation: join(dir, "att.json"), keys: join(dir, "keys.json"), content: join(dir, "page.html") };
  writeFileSync(paths.attestation, JSON.stringify(f.attestation));
  writeFileSync(paths.keys, JSON.stringify(f.keysDoc));
  writeFileSync(paths.content, f.contentBytes);
  return spawnSync(
    process.execPath,
    [join(root, "src/cli.mjs"), "verify", "--attestation", paths.attestation, "--keys", paths.keys, "--content", paths.content],
    { cwd: dir, encoding: "utf8" },
  );
}

// [name, edit made before signing, expected problem or null]
const SCHEMA_CASES = [
  ["well-formed claim", () => {}, null],
  ["review type", (p) => { p.type = REVIEW_TYPE; }, /type/],
  ["missing type", (p) => { delete p.type; }, /type/],
  ["innsigle not \"1\"", (p) => { p.innsigle = "2"; }, /innsigle/],
  ["relative key_url", (p) => { p.issuer.key_url = "/keys.json"; }, /key_url/],
  ["key_url scheme", (p) => { p.issuer.key_url = "ftp://h.example/keys.json"; }, /key_url scheme/],
  ["digest alg not sha256", (p) => { p.subjects[0].digest.alg = "sha512"; }, /digest/],
  ["missing colophon", (p) => { delete p.colophon; }, /colophon/],
  ["unknown composition", (p) => { p.colophon.composition = "unknown"; }, /composition/],
];

describe("colophon claim schema: library, CLI and browser verifier agree", () => {
  let dir;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "innsigle-claim-schema-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  for (const [name, edit, problem] of SCHEMA_CASES) {
    it(name, async () => {
      const f = fixture({}, BEFORE, BEFORE, edit);
      const verifyInBrowser = await loadWidget(dir);
      for (const res of [checkColophonAttestation(f), await verifyInBrowser(f)]) {
        assert.equal(res.ok, problem === null, res.reason);
        if (problem) {
          assert.match(res.reason, /^schema: /);
          assert.match(res.reason, problem);
        }
      }
      const run = cliVerify(dir, f);
      assert.equal(run.status, problem ? 5 : 0, run.stderr + run.stdout);
      if (problem) {
        assert.doesNotMatch(run.stdout, /VALID/);
        assert.match(run.stderr, /^INVALID: schema: /);
        assert.match(run.stderr, problem);
      }
    });
  }

  for (const [name, signaturesOf] of [
    ["empty signatures", () => []],
    ["signatures not an array", ([sig]) => ({ length: 1, 0: sig })],
  ]) {
    it(name, async () => {
      const f = fixture({}, BEFORE);
      f.attestation.signatures = signaturesOf(f.attestation.signatures);
      const verifyInBrowser = await loadWidget(dir);
      assert.equal(checkColophonAttestation(f).reason, "schema");
      assert.equal((await verifyInBrowser(f)).reason, "schema: missing signatures");
      const run = cliVerify(dir, f);
      assert.equal(run.status, 5);
      assert.equal(run.stderr, "INVALID: schema: missing signatures\n");
    });
  }
});

describe("signature alg and key status: library and browser verifier agree", () => {
  let dir;
  let verifyInBrowser;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "innsigle-widget-status-"));
    verifyInBrowser = await loadWidget(dir);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("signature alg: empty means ed25519, another value is refused", async () => {
    for (const [alg, ok] of [[undefined, true], [null, true], ["", true], ["rsa", false]]) {
      const f = fixture({}, BEFORE);
      f.attestation.signatures[0].alg = alg;
      for (const res of [checkAttestation(f), await verifyInBrowser(f)]) assert.equal(res.ok, ok, res.reason);
    }
  });

  for (const [name, lifecycle, issuedAt, reason] of CASES) {
    it(`library: ${name}`, () => {
      const res = checkAttestation(fixture(lifecycle, issuedAt));
      assert.equal(res.ok, reason === null, res.reason);
      if (reason) assert.equal(res.reason, reason);
    });
    it(`browser: ${name}`, async () => {
      const res = await verifyInBrowser(fixture(lifecycle, issuedAt));
      assert.equal(res.ok, reason === null, res.reason);
      if (reason) assert.match(res.reason, new RegExp(`^${reason}`));
    });
  }
});

const contentBytes = Buffer.from("<p>hi</p>\n");
const digest = { alg: "sha256", value: sha256Hex(contentBytes) };

function newKey(lifecycle = {}) {
  const k = generateEd25519();
  k.entry = { key_id: k.keyId, alg: "ed25519", public_key: b64url(k.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null, ...lifecycle };
  return k;
}

function signed(k, type, issuedAt, signedAt, body) {
  const payload = {
    innsigle: "1",
    type,
    issued_at: issuedAt,
    issuer: { id: "h", name: "H", key_id: k.keyId, key_url: "https://h.example/keys.json" },
    ...body,
  };
  return {
    payload,
    payload_encoding: "json",
    signatures: [{ key_id: k.keyId, alg: "ed25519", sig: b64url(signPayload(payload, k.privateKeyPem)), signed_at: signedAt }],
  };
}

describe("browser verifier: reviews", () => {
  let dir;
  let verifyInBrowser;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "innsigle-widget-reviews-"));
    verifyInBrowser = await loadWidget(dir);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const human = newKey({ role: "human" });
  const build = newKey({ role: "build" });
  const reviewAs = (k, { name = "Ada", ...extra } = {}, subjectDigest = digest) =>
    signed(k, REVIEW_TYPE, BEFORE, BEFORE, {
      subjects: [{ digest: subjectDigest }],
      review: { schema_version: "1", reviewer: { name, key_id: k.keyId }, ...extra },
    });
  const check = (reviews, keys = [human.entry, build.entry]) => {
    const attestation = signed(human, "https://innsigle.dev/claim/colophon/v1", BEFORE, BEFORE, {
      subjects: [{ digest }],
      colophon: { schema_version: "1", composition: "human-authored", ingredients: [] },
    });
    return verifyInBrowser({ attestation: { ...attestation, reviews }, keysDoc: { keys }, contentBytes });
  };

  it("names the reviewer of a verified review, with its state", async () => {
    const other = { alg: "sha256", value: sha256Hex("other bytes") };
    for (const [review, state] of [
      [reviewAs(human), "reviewed"],
      [reviewAs(human, { expires_at: "2999-01-01T00:00:00Z" }), "reviewed"],
      [reviewAs(human, {}, other), "stale"],
      [reviewAs(human, { expires_at: RETIRED }), "expired"],
    ]) {
      const res = await check([review]);
      assert.equal(res.ok, true, res.reason);
      assert.deepEqual(res.reviews, [{ state, name: "Ada" }]);
      assert.equal(res.unverifiedReviews, 0);
    }
  });

  it("only counts reviews that do not verify, and keeps the authorship result", async () => {
    const good = reviewAs(human);
    const badSignature = structuredClone(good);
    badSignature.payload.review.reviewer.name = "Someone Else";
    const wrongType = signed(human, ENDORSEMENT_TYPE, BEFORE, BEFORE, {
      subjects: [{ digest }],
      review: { schema_version: "1", reviewer: { name: "Ada", key_id: human.keyId } },
    });
    const withAlg = (alg) => ({ ...good, signatures: [{ ...good.signatures[0], alg }] });
    const bad = [
      ...["", null, 0, false, "rsa", ["ed25519"]].map(withAlg),
      { payload: good.payload },
      badSignature,
      wrongType,
      reviewAs(build),
      reviewAs(newKey({ role: "human" })),
      { payload: good.payload, signatures: [null] },
      null,
      "review",
    ];
    const res = await check([...bad, good, withAlg(undefined)]);
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(res.reviews, Array(2).fill({ state: "reviewed", name: "Ada" }));
    assert.equal(res.unverifiedReviews, bad.length);
    assert.equal((await check({ not: "a list" })).ok, true);
  });

  it("does not name the reviewer of a signed review that breaks the review schema", async () => {
    const { payload: valid } = reviewAs(human);
    const malformed = [
      (p) => { p.innsigle = "2"; },
      (p) => { p.issued_at = "2026-02-01"; },
      (p) => { delete p.issuer.name; },
      (p) => { p.issuer.key_url = "keys.json"; },
      (p) => { p.subjects.push(p.subjects[0]); },
      (p) => { p.subjects[0].digest.value = "abc"; },
      (p) => { p.colophon = {}; },
      (p) => { p.review.schema_version = "2"; },
      (p) => { p.review.composition = "human-authored"; },
      (p) => { p.review.human_input = {}; },
      (p) => { p.review.reviewer.name = " "; },
      (p) => { p.review.scope = []; },
      (p) => { p.review.scope = ["c1", "c1"]; },
      (p) => { p.review.expires_at = "2999-01-01"; },
      (p) => { p.review.expires_at = p.issued_at; },
      (p) => { p.review.expires_at = "2026-13-45T00:00:00Z"; },
    ].map((change) => {
      const payload = structuredClone(valid);
      change(payload);
      assert.notEqual(validateReviewPayload(payload), null);
      return signed(human, REVIEW_TYPE, BEFORE, BEFORE, payload);
    });
    const res = await check([...malformed, reviewAs(human, { scope: ["c1", "c2"] })]);
    assert.equal(res.ok, true, res.reason);
    assert.deepEqual(res.reviews, [{ state: "reviewed", name: "Ada" }]);
    assert.equal(res.unverifiedReviews, malformed.length);
  });

  it("without a human role, only a sole active key in a document with no build key counts", async () => {
    const { role, ...plain } = human.entry;
    assert.equal((await check([reviewAs(human)], [plain])).reviews.length, 1);
    assert.equal((await check([reviewAs(human)], [plain, newKey().entry])).reviews.length, 0);
    assert.equal((await check([reviewAs(human)], [plain, newKey({ role: "build", ...superseded }).entry])).reviews.length, 0);
  });
});

// [name, signed issued_at, unsigned signed_at, acceptable]
const ENVELOPE_CASES = [
  ["issued before the key event, signed after", BEFORE, AFTER, true],
  ["issued after the key event, envelope backdated", AFTER, BEFORE, false],
];
const EVENTS = [
  ["retired", retired, "retired_key"],
  ["superseded", superseded, "revoked_key"],
];

const reviewBy = (k, issuedAt, signedAt = issuedAt) =>
  signed(k, REVIEW_TYPE, issuedAt, signedAt, {
    subjects: [{ digest }],
    review: { schema_version: "1", reviewer: { key_id: k.keyId } },
  });

const endorsementBy = (k, subjectKeyId, issuedAt, signedAt = issuedAt) =>
  signed(k, ENDORSEMENT_TYPE, issuedAt, signedAt, {
    endorsement: { subject_key_id: subjectKeyId, subject_key_url: "https://t.example/keys.json", level: "full", purpose: "build-signing" },
  });

describe("key status: each caller decides from the signed issued_at", () => {
  let dir;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "innsigle-key-status-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  for (const [event, lifecycle, reason] of EVENTS) {
    for (const [name, issuedAt, signedAt, ok] of ENVELOPE_CASES) {
      const title = `${event}: ${name}`;

      it(`status: ${title}`, () => {
        const res = checkAttestation(fixture(lifecycle, issuedAt, signedAt));
        assert.equal(res.ok, ok, res.reason);
        if (!ok) assert.equal(res.reason, reason);
      });

      it(`CLI verify: ${title}`, () => {
        const run = cliVerify(dir, fixture(lifecycle, issuedAt, signedAt));
        assert.equal(run.status, ok ? 0 : 4, run.stderr + run.stdout);
        if (!ok) assert.match(run.stderr, new RegExp(`INVALID: ${reason}`));
      });

      it(`browser: ${title}`, async () => {
        const verify = await loadWidget(dir);
        const res = await verify(fixture(lifecycle, issuedAt, signedAt));
        assert.equal(res.ok, ok, res.reason);
        if (!ok) assert.match(res.reason, new RegExp(`^${reason}`));
      });

      it(`review: ${title}`, () => {
        const k = newKey(lifecycle);
        const res = checkReview({
          review: reviewBy(k, issuedAt, signedAt),
          keysDoc: { keys: [k.entry] },
          roles: { isHuman: () => true },
          contentDigest: digest.value,
          now: Date.parse(AFTER),
        });
        assert.equal(res.state, ok ? "REVIEWED" : "REVIEW-INVALID", res.reason);
        if (!ok) assert.equal(res.reason, reason);
      });

      it(`derivation: ${title}`, () => {
        const build = newKey(lifecycle);
        const human = newKey();
        const att = signed(build, DERIVATION_TYPE, issuedAt, signedAt, {
          subjects: [{ path: "a.html", digest }],
          derivation: { schema_version: "1", inputs: [{ path: "a.md", digest, reviews: [reviewBy(human, BEFORE)] }] },
        });
        const res = checkDerivation({
          att,
          keysDoc: { keys: [build.entry, human.entry] },
          roles: { isHuman: () => true, isBuild: () => true, endorserOf: () => human.keyId },
          now: Date.parse(AFTER),
        });
        assert.equal(res.ok, ok, res.reason);
        if (!ok) assert.deepEqual([res.code, res.reason], [4, reason]);
      });

      it(`remote endorsement: ${title}`, () => {
        const k = newKey(lifecycle);
        const att = endorsementBy(k, newKey().keyId, issuedAt, signedAt);
        assert.equal(verifyEndorsementAttestation(att, { keys: [k.entry] }).ok, ok);
      });

      it(`build-signing role grant: ${title}`, () => {
        const human = newKey(lifecycle);
        const build = newKey();
        const roles = makeRoles({
          config: { keys: { human: { key_id: human.keyId } } },
          keysDoc: { keys: [human.entry, build.entry] },
          endorsements: [endorsementBy(human, build.keyId, issuedAt, signedAt)],
        });
        assert.equal(roles.isBuild(build.keyId), ok);
        assert.equal(roles.endorserOf(build.keyId), ok ? human.keyId : null);
      });
    }
  }
});
