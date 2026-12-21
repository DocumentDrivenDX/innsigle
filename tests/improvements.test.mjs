import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { b64url, generateEd25519, sha256Hex, signPayload } from "../src/crypto.mjs";
import { checkTrustPath, loadRemoteVerifyInputs, verifyEndorsementAttestation } from "../src/verify-remote.mjs";
import { checkAttestation } from "../src/status.mjs";
import { renderColophonHtml } from "../src/site-pages.mjs";
import {
  detectExtraHarness,
  redactText,
  syncProvenance,
  transformCodexTranscriptText,
  transformCursorTranscriptText,
  transformGeminiTranscriptText,
  transformOpenCodeTranscriptText,
} from "../src/provenance/index.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");

function run(args, opts = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

function makeTempRepo(prefix = "innsigle-imp-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("init --local, --build-key, and keys lifecycle", () => {
  it("initializes locally without 1Password, mints + endorses build key, seals, reviews, and rotates", () => {
    const repo = makeTempRepo();
    try {
      let r = run(
        [
          "init",
          "--local",
          "--build-key",
          "--dir",
          repo,
          "--site-url",
          "https://local.example",
          "--issuer-id",
          "local-house",
          "--issuer-name",
          "Local House",
          "--content-root",
          "content",
        ],
        { cwd: repo },
      );
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const cfg = JSON.parse(readFileSync(join(repo, ".innsigle/config.json"), "utf8"));
      assert.ok(cfg.keys.human.signing_key);
      assert.ok(cfg.keys.build.signing_key);
      const keysDoc = JSON.parse(readFileSync(join(repo, ".innsigle/public/keys.json"), "utf8"));
      assert.equal(keysDoc.keys.length, 2);
      assert.equal(keysDoc.endorsements.length, 1);
      assert.equal(keysDoc.endorsements[0].subject_key_id, cfg.keys.build.key_id);

      // Seal a page and verify
      mkdirSync(join(repo, "content"), { recursive: true });
      writeFileSync(join(repo, "content/a.md"), "---\ncomposition: mixed\n---\n# Hello\n");
      writeFileSync(join(repo, "content/b.md"), "# Generated default\n");
      r = run(["seal", "--all"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      r = run(["verify", "--all"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr + r.stdout);

      // Review content/b.md with human key, verify single-file prints review
      r = run(["review", "content/b.md", "--reviewer-name", "Ada", "--yes"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      r = run(["verify", "content/b.md"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /review=REVIEWED by Ada/);

      // Social issuer card (ADR-003 D7.2)
      r = run(["keys", "card"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Innsigle · Local House/);
      assert.match(r.stdout, new RegExp(`key ${cfg.issuer.key_id}`));
      assert.match(r.stdout, /keys https:\/\/local\.example\/\.well-known\/innsigle\/keys\.json/);

      // Multi-author: add a second human reviewer key and sign a review with --key
      r = run(["keys", "add", "--generate", "--role", "human", "--reviewer", "--label", "Bob"], {
        cwd: repo,
      });
      assert.equal(r.status, 0, r.stderr);
      const privMatch = r.stderr.match(/private=(.+)/);
      assert.ok(privMatch);
      const bobPriv = privMatch[1].trim();
      r = run(
        ["review", "content/a.md", "--key", bobPriv, "--reviewer-name", "Bob", "--yes"],
        { cwd: repo },
      );
      assert.equal(r.status, 0, r.stderr);
      r = run(["verify", "content/a.md"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /review=REVIEWED by Bob/);

      // Rotate human key: historical seal stays VALID because old key is marked retired_at.
      // Backdate the *signed* issued_at (and the matching envelope signed_at) and
      // re-sign: the envelope timestamp alone is unauthenticated and no longer
      // consulted for key status.
      const oldAttPath = join(repo, ".innsigle/public/claims/a-md.attestation.json");
      const oldAtt = JSON.parse(readFileSync(oldAttPath, "utf8"));
      const humanPem = readFileSync(join(repo, cfg.keys.human.signing_key), "utf8");
      oldAtt.payload.issued_at = "2020-01-01T00:00:00Z";
      oldAtt.signatures[0].signed_at = "2020-01-01T00:00:00Z";
      oldAtt.signatures[0].sig = b64url(signPayload(oldAtt.payload, humanPem));
      writeFileSync(oldAttPath, JSON.stringify(oldAtt, null, 2) + "\n");
      r = run(["keys", "rotate", "--role", "human", "--local"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      r = run(["verify", "content/a.md"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /key_note=key_retired_after_sign/);

      // Revoking with --reason compromised fails closed
      r = run(["keys", "revoke", "--key-id", cfg.issuer.key_id, "--reason", "compromised"], {
        cwd: repo,
      });
      assert.equal(r.status, 0, r.stderr);
      r = run(["verify", "content/a.md"], { cwd: repo });
      assert.equal(r.status, 4, r.stderr);
      assert.match(r.stderr, /revoked_key/);

      // Doctor runs cleanly on non-Hugo repos
      r = run(["doctor", repo], { cwd: repo });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.doesNotMatch(r.stdout, /no Hugo config/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("seal --all preserves custom colophons and sidecars", () => {
  it("uses content-dir colo.json and preserves custom colophon on re-seal", () => {
    const repo = makeTempRepo("innsigle-colo-");
    try {
      let r = run(
        [
          "init",
          "--local",
          "--dir",
          repo,
          "--site-url",
          "https://colo.example",
          "--content-root",
          "content",
        ],
        { cwd: repo },
      );
      assert.equal(r.status, 0, r.stderr);

      mkdirSync(join(repo, "content/post"), { recursive: true });
      writeFileSync(join(repo, "content/post/index.md"), "# v1\n");
      writeFileSync(
        join(repo, "content/post/colo.json"),
        JSON.stringify({
          schema_version: "1",
          composition: "mixed",
          ingredients: [
            { kind: "human", name: "Erik", role: "author" },
            { kind: "model", name: "Gemini", role: "review" },
          ],
          notes: "custom sidecar",
        }),
      );

      r = run(["seal", "--all"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      const claimPath = join(repo, ".innsigle/public/claims/post-index-md.attestation.json");
      let att = JSON.parse(readFileSync(claimPath, "utf8"));
      assert.equal(att.payload.colophon.notes, "custom sidecar");
      assert.ok(att.payload.colophon.ingredients.some((i) => i.name === "Gemini"));

      // Remove sidecar, edit content, re-seal: existing custom colophon is preserved
      rmSync(join(repo, "content/post/colo.json"));
      writeFileSync(join(repo, "content/post/index.md"), "---\ncomposition: mixed\n---\n# v2\n");
      r = run(["seal", "--all"], { cwd: repo });
      assert.equal(r.status, 0, r.stderr);
      att = JSON.parse(readFileSync(claimPath, "utf8"));
      assert.equal(att.payload.colophon.notes, "custom sidecar");
      assert.ok(att.payload.colophon.ingredients.some((i) => i.name === "Gemini"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("hardened verify, sign, and --provenance", () => {
  it("rejects key_id mismatch, malformed public_key, bad human_input, wrong signing key, and verifies --provenance", () => {
    const repo = makeTempRepo("innsigle-hard-");
    try {
      const k1 = generateEd25519();
      const k2 = generateEd25519();
      const content = join(repo, "page.html");
      writeFileSync(content, "<p>hello</p>\n");
      const priv1 = join(repo, "k1.pem");
      const priv2 = join(repo, "k2.pem");
      writeFileSync(priv1, k1.privateKeyPem);
      writeFileSync(priv2, k2.privateKeyPem);

      const keysPath = join(repo, "keys.json");
      const keysDoc = {
        innsigle_issuer: "1",
        issuer_id: "h",
        issuer_name: "H",
        keys: [
          { key_id: k1.keyId, alg: "ed25519", public_key: b64url(k1.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null },
          { key_id: k2.keyId, alg: "ed25519", public_key: "AAAA", created_at: "2026-01-01T00:00:00Z", revoked_at: null },
        ],
        endorsements: [],
      };
      writeFileSync(keysPath, JSON.stringify(keysDoc));

      const l2Path = join(repo, "l2.json");
      const l2Body = JSON.stringify({ kind: "session", v: 1, metrics: { user_prompts: 1 } }) + "\n";
      writeFileSync(l2Path, l2Body);
      const l2Digest = sha256Hex(Buffer.from(l2Body));

      const claim = {
        innsigle: "1",
        type: "https://innsigle.dev/claim/colophon/v1",
        issued_at: "2026-01-01T00:00:00Z",
        issuer: { id: "h", name: "H", key_id: k1.keyId, key_url: "https://h.example/keys.json" },
        subjects: [{ digest: { alg: "sha256", value: sha256Hex(readFileSync(content)) } }],
        colophon: {
          schema_version: "1",
          composition: "model-primary",
          ingredients: [{ kind: "model", name: "Claude" }],
          provenance: { kind: "session", digest: { alg: "sha256", value: l2Digest } },
        },
      };
      const claimPath = join(repo, "claim.json");
      writeFileSync(claimPath, JSON.stringify(claim));

      // sign with mismatched private key must fail cleanly (exit 4)
      let r = run(["sign", "--claim", claimPath, "--key", priv2]);
      assert.equal(r.status, 4, r.stderr);
      assert.match(r.stderr, /does not match/);

      // sign with matching key succeeds
      const attPath = join(repo, "att.json");
      r = run(["sign", "--claim", claimPath, "--key", priv1, "--out", attPath]);
      assert.equal(r.status, 0, r.stderr);

      // verify --provenance passes
      r = run([
        "verify",
        "--attestation",
        attPath,
        "--content",
        content,
        "--keys",
        keysPath,
        "--provenance",
        l2Path,
      ]);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /provenance=checked/);

      // tampered provenance fails (exit 3)
      const badL2 = join(repo, "bad-l2.json");
      writeFileSync(badL2, JSON.stringify({ kind: "session", tampered: true }));
      r = run([
        "verify",
        "--attestation",
        attPath,
        "--content",
        content,
        "--keys",
        keysPath,
        "--provenance",
        badL2,
      ]);
      assert.equal(r.status, 3, r.stderr);
      assert.match(r.stderr, /provenance_mismatch/);

      // sig.key_id !== payload.issuer.key_id fails (exit 5)
      const badKeyIdAtt = JSON.parse(readFileSync(attPath, "utf8"));
      badKeyIdAtt.signatures[0].key_id = k2.keyId;
      const badKeyIdPath = join(repo, "bad-kid.json");
      writeFileSync(badKeyIdPath, JSON.stringify(badKeyIdAtt));
      r = run(["verify", "--attestation", badKeyIdPath, "--content", content, "--keys", keysPath]);
      assert.equal(r.status, 5, r.stderr);
      assert.match(r.stderr, /key_mismatch/);

      // malformed public_key length exits 4 cleanly instead of crashing
      const badPubClaim = structuredClone(claim);
      badPubClaim.issuer.key_id = k2.keyId;
      const badPubAtt = {
        payload: badPubClaim,
        payload_encoding: "json",
        signatures: [{ key_id: k2.keyId, alg: "ed25519", sig: b64url(signPayload(badPubClaim, k2.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
      };
      const badPubPath = join(repo, "bad-pub.json");
      writeFileSync(badPubPath, JSON.stringify(badPubAtt));
      r = run(["verify", "--attestation", badPubPath, "--content", content, "--keys", keysPath]);
      assert.equal(r.status, 4, r.stderr);
      assert.match(r.stderr, /bad_key/);

      // fudged human_input fails on verify (exit 5)
      const badHiClaim = structuredClone(claim);
      badHiClaim.colophon.human_input = {
        method: "hi1",
        basis: "session-journal",
        percent: 99,
        weights: { direction: 25, contribution: 40, review: 35 },
        direction: null,
        contribution: { percent: 0, human_chars: 0, model_chars: 100, human_write_events: 0, coverage: "full" },
        review: null,
      };
      const badHiAtt = {
        payload: badHiClaim,
        payload_encoding: "json",
        signatures: [{ key_id: k1.keyId, alg: "ed25519", sig: b64url(signPayload(badHiClaim, k1.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
      };
      const badHiPath = join(repo, "bad-hi.json");
      writeFileSync(badHiPath, JSON.stringify(badHiAtt));
      r = run(["verify", "--attestation", badHiPath, "--content", content, "--keys", keysPath]);
      assert.equal(r.status, 5, r.stderr);
      assert.match(r.stderr, /human_input/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("online verification and ADR-003 Web of Trust", () => {
  it("loads remote page + well-known attestation + signed key_url and checks transitive WoT", async () => {
    const rootK = generateEd25519();
    const midK = generateEd25519();
    const leafK = generateEd25519();

    const makeKeysDoc = (id, key) => ({
      innsigle_issuer: "1",
      issuer_id: id,
      issuer_name: id,
      keys: [{ key_id: key.keyId, alg: "ed25519", public_key: b64url(key.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null }],
      endorsements: [],
    });
    const rootDoc = makeKeysDoc("root", rootK);
    const midDoc = makeKeysDoc("mid", midK);
    const leafDoc = makeKeysDoc("leaf", leafK);

    const endorse = (fromKey, fromId, toKey, toId) => {
      const payload = {
        innsigle: "1",
        type: "https://innsigle.dev/claim/key-endorsement/v1",
        issued_at: "2026-01-01T00:00:00Z",
        issuer: { id: fromId, name: fromId, key_id: fromKey.keyId, key_url: `https://${fromId}.example/keys.json` },
        endorsement: {
          subject_key_id: toKey.keyId,
          subject_key_url: `https://${toId}.example/keys.json`,
          level: "full",
          purpose: "seal-recognition",
        },
      };
      return {
        payload,
        payload_encoding: "json",
        signatures: [{ key_id: fromKey.keyId, alg: "ed25519", sig: b64url(signPayload(payload, fromKey.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
      };
    };

    const e1 = endorse(rootK, "root", midK, "mid");
    const e2 = endorse(midK, "mid", leafK, "leaf");
    const eCycle = endorse(leafK, "leaf", rootK, "root");

    // 2-hop transitive recognition
    const trust = await checkTrustPath({
      targetKeyId: leafK.keyId,
      pins: [rootK.keyId],
      maxDepth: 3,
      keysDocs: [rootDoc, midDoc, leafDoc],
      endorsements: [e1, e2, eCycle],
    });
    assert.equal(trust.recognized, true);
    assert.equal(trust.mode, "transitive");
    assert.deepEqual(trust.path, [rootK.keyId, midK.keyId, leafK.keyId]);

    // Depth limit blocks 2-hop when maxDepth=1
    const shallow = await checkTrustPath({
      targetKeyId: leafK.keyId,
      pins: [rootK.keyId],
      maxDepth: 1,
      keysDocs: [rootDoc, midDoc, leafDoc],
      endorsements: [e1, e2],
    });
    assert.equal(shallow.recognized, false);

    // Remote page fetch via mocked fetch
    const html = "<html><body>remote page</body></html>";
    const claim = {
      innsigle: "1",
      type: "https://innsigle.dev/claim/colophon/v1",
      issued_at: "2026-01-01T00:00:00Z",
      issuer: { id: "leaf", name: "Leaf", key_id: leafK.keyId, key_url: "https://leaf.example/keys.json" },
      subjects: [{ digest: { alg: "sha256", value: sha256Hex(Buffer.from(html)) } }],
      colophon: { schema_version: "1", composition: "human-authored", ingredients: [{ kind: "human", name: "Ada" }] },
    };
    const att = {
      payload: claim,
      payload_encoding: "json",
      signatures: [{ key_id: leafK.keyId, alg: "ed25519", sig: b64url(signPayload(claim, leafK.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
    };
    const responses = new Map([
      ["https://leaf.example/page/", html],
      ["https://leaf.example/page/.well-known/innsigle/claims/index.attestation.json", JSON.stringify(att)],
      ["https://leaf.example/keys.json", JSON.stringify(leafDoc)],
    ]);
    const fetchImpl = async (url) => {
      const body = responses.get(String(url));
      if (!body) return new Response("not found", { status: 404 });
      return new Response(body, { status: 200 });
    };
    const loaded = await loadRemoteVerifyInputs({
      contentArg: "https://leaf.example/page/",
      fetchImpl,
    });
    assert.equal(loaded.contentBytes.toString("utf8"), html);
    assert.equal(loaded.attestation.payload.issuer.key_id, leafK.keyId);
    assert.equal(loaded.keysDoc.issuer_id, "leaf");
  });
});

describe("extra harness transcript importers and strengthened redaction", () => {
  it("redacts modern API keys, JWTs, and Windows home paths", () => {
    assert.match(redactText("sk-ant-api03-1234567890abcdef"), /\[REDACTED\]/);
    assert.match(redactText("sk-proj-1234567890abcdef"), /\[REDACTED\]/);
    assert.match(redactText("github_pat_11ABCDEF012345678901234567890"), /\[REDACTED\]/);
    assert.match(redactText("xoxb-1234567890-abcdef"), /\[REDACTED\]/);
    assert.match(redactText("AIzaSyD1234567890abcdefghijklmnopqrs"), /\[REDACTED\]/);
    assert.match(
      redactText("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789"),
      /\[REDACTED\]/,
    );
    assert.equal(
      redactText("Write C:\\Users\\alice\\docs\\post.md"),
      "Write C:\\Users\\[REDACTED]\\docs\\post.md",
    );
  });

  it("imports codex, cursor, gemini, and opencode transcripts without leaking secrets", () => {
    const codexRaw = [
      JSON.stringify({ timestamp: "2026-10-01T10:00:00Z", type: "session_meta", payload: { id: "codex-1", model: "gpt-5-codex" } }),
      JSON.stringify({ timestamp: "2026-10-01T10:00:01Z", type: "event_msg", payload: { type: "user_message", message: "Draft docs/post.md with secret sk-ant-secret1234567890" } }),
      JSON.stringify({
        timestamp: "2026-10-01T10:00:02Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          input: "*** Begin Patch\n*** Add File: docs/post.md\n+# Hello\n+Body text\n*** End Patch",
        },
      }),
    ].join("\n");
    assert.equal(detectExtraHarness(codexRaw), "codex");
    const codexEvents = transformCodexTranscriptText(codexRaw);
    assert.ok(codexEvents.some((e) => e.type === "user_prompt"));
    assert.ok(codexEvents.some((e) => e.type === "file_write" && e.path === "docs/post.md" && e.chars_added > 0));
    assert.equal(JSON.stringify(codexEvents).includes("sk-ant-secret"), false);

    const cursorRaw = JSON.stringify({
      composerId: "cur-1",
      conversation: [
        { type: 1, text: "Write docs/post.md" },
        {
          type: 2,
          modelName: "claude-4-sonnet",
          toolFormerData: {
            name: "edit_file",
            rawArgs: JSON.stringify({ target_file: "docs/post.md", code_edit: "# Cursor wrote this" }),
          },
        },
      ],
    });
    assert.equal(detectExtraHarness(cursorRaw), "cursor");
    const curEvents = transformCursorTranscriptText(cursorRaw);
    assert.ok(curEvents.some((e) => e.type === "file_write" && e.path === "docs/post.md"));

    const geminiRaw = JSON.stringify({
      sessionId: "gem-1",
      projectHash: "abc",
      messages: [
        { type: "user", content: "Write docs/post.md", timestamp: "2026-10-01T10:00:00Z" },
        {
          type: "gemini",
          model: "gemini-2.5-pro",
          content: "Done.",
          toolCalls: [{ name: "write_file", args: { file_path: "docs/post.md", content: "# Gemini wrote this" } }],
        },
      ],
    });
    assert.equal(detectExtraHarness(geminiRaw), "gemini");
    const gemEvents = transformGeminiTranscriptText(geminiRaw);
    assert.ok(gemEvents.some((e) => e.type === "file_write" && e.path === "docs/post.md"));

    const opencodeRaw = JSON.stringify({
      id: "oc-1",
      messages: [
        { info: { sessionID: "oc-1", role: "user" }, parts: [{ type: "text", text: "Write docs/post.md" }] },
        {
          info: { sessionID: "oc-1", role: "assistant", modelID: "claude-sonnet-4" },
          parts: [
            { type: "tool", tool: "write", state: { input: { filePath: "docs/post.md", content: "# OpenCode" } } },
          ],
        },
      ],
    });
    assert.equal(detectExtraHarness(opencodeRaw), "opencode");
    const ocEvents = transformOpenCodeTranscriptText(opencodeRaw);
    assert.ok(ocEvents.some((e) => e.type === "file_write" && e.path === "docs/post.md"));

    // Sync auto-detects Codex JSONL in --transcript-dir
    const repo = makeTempRepo("innsigle-sync-codex-");
    try {
      mkdirSync(join(repo, "docs"), { recursive: true });
      mkdirSync(join(repo, "transcripts"), { recursive: true });
      writeFileSync(join(repo, "docs/post.md"), "# Hello\nBody text\n");
      writeFileSync(join(repo, "transcripts/codex.jsonl"), codexRaw);
      const synced = syncProvenance({
        contentPath: join(repo, "docs/post.md"),
        transcriptDir: join(repo, "transcripts"),
        repoRoot: repo,
        cwd: repo,
        generatedAt: "2026-10-01T11:00:00Z",
      });
      assert.equal(synced.l2.session.harness.name, "codex");
      assert.ok(synced.l2.models.some((m) => m.name === "Codex"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("colophon rendering, brand compliance, and social PNG marks", () => {
  it("renderColophonHtml renders ingredients, human_input, reviews, and evidence", () => {
    const html = renderColophonHtml({
      attestation: {
        payload: {
          issuer: { id: "h", name: "House", key_id: "ed25519:0123456789abcdef0123456789abcdef", key_url: "https://h.example/keys.json" },
          subjects: [{ digest: { alg: "sha256", value: "a".repeat(64) } }],
          colophon: {
            composition: "model-primary",
            ingredients: [{ kind: "model", name: "Claude", role: "draft" }],
            human_input: { method: "hi1", percent: 48 },
            evidence: { schema: "stemma/1", totals: { units: 12 } },
          },
        },
        signatures: [{ signed_at: "2026-10-01T00:00:00Z" }],
        reviews: [
          {
            payload: {
              issued_at: "2026-10-02T00:00:00Z",
              subjects: [{ digest: { alg: "sha256", value: "a".repeat(64) } }],
              review: { reviewer: { name: "Ada", key_id: "ed25519:0123456789abcdef0123456789abcdef" }, scope: "full" },
            },
          },
        ],
      },
      slug: "doc-md",
      assetBase: "/assets/marks",
      attHref: "/.well-known/innsigle/claims/doc-md.attestation.json",
      keysHref: "/.well-known/innsigle/keys.json",
    });
    assert.match(html, /Claude \(draft\)/);
    assert.match(html, /48% human input/);
    assert.match(html, /reviewed by Ada/);
    assert.match(html, /stemma\/1 — 12 units/);
  });

  it("Hugo and Quarto glyphs use the Innsigle monogram (no checkmark) and escape script tags", () => {
    const hugoGlyph = readFileSync(join(root, "integrations/hugo/layouts/_partials/innsigle-glyph.html"), "utf8");
    const hugoColo = readFileSync(join(root, "integrations/hugo/layouts/_partials/innsigle-colophon.html"), "utf8");
    const quartoLua = readFileSync(join(root, "integrations/quarto/innsigle.lua"), "utf8");
    assert.doesNotMatch(hugoGlyph, /M8\.2 12\.4/);
    assert.doesNotMatch(quartoLua, /M8\.2 12\.4/);
    assert.match(hugoGlyph, /M32 15 V47/);
    assert.match(quartoLua, /M32 15 V47/);
    assert.match(hugoColo, /\\u003c/);
    assert.match(quartoLua, /application\/innsigle\+json/);
  });

  it("ships 256px PNG social mark assets with valid PNG headers", () => {
    for (const variant of ["base", "human", "mixed", "model"]) {
      const p = join(root, `docs/sample/assets/marks/innsigle-${variant}.png`);
      assert.ok(existsSync(p), `missing ${p}`);
      const buf = readFileSync(p);
      assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    }
  });
});

describe("key_id fingerprint binding on the verify path", () => {
  it("rejects an issuer key whose key_id is not the fingerprint of its listed public key (pin bypass)", () => {
    const repo = makeTempRepo("innsigle-binding-");
    try {
      // Throwaway keys in a temp directory only; no real keyring is touched.
      const victimK = generateEd25519();
      const attackerK = generateEd25519();
      const contentBytes = Buffer.from("<p>hello</p>\n");
      const contentPath = join(repo, "page.html");
      writeFileSync(contentPath, contentBytes);

      // Attacker keys document: reuses the victim's key_id but lists the
      // attacker's 32-byte public key under it.
      const keysPath = join(repo, "keys.json");
      const keysDoc = {
        innsigle_issuer: "1",
        issuer_id: "victim",
        issuer_name: "Victim House",
        keys: [
          { key_id: victimK.keyId, alg: "ed25519", public_key: b64url(attackerK.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null },
        ],
        endorsements: [],
      };
      writeFileSync(keysPath, JSON.stringify(keysDoc));

      // Claim signed with the attacker private key, naming the victim key_id.
      const claim = {
        innsigle: "1",
        type: "https://innsigle.dev/claim/colophon/v1",
        issued_at: "2026-01-01T00:00:00Z",
        issuer: { id: "victim", name: "Victim House", key_id: victimK.keyId, key_url: "https://victim.example/keys.json" },
        subjects: [{ digest: { alg: "sha256", value: sha256Hex(contentBytes) } }],
        colophon: { schema_version: "1", composition: "human-authored", ingredients: [{ kind: "human", name: "Attacker" }] },
      };
      const att = {
        payload: claim,
        payload_encoding: "json",
        signatures: [{ key_id: victimK.keyId, alg: "ed25519", sig: b64url(signPayload(claim, attackerK.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
      };
      const attPath = join(repo, "att.attestation.json");
      writeFileSync(attPath, JSON.stringify(att));

      const r = run([
        "verify",
        "--attestation", attPath,
        "--content", contentPath,
        "--keys", keysPath,
        "--pin", victimK.keyId,
      ]);
      assert.notEqual(r.status, 0, `expected rejection, got:\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /key_fingerprint_mismatch/);
      assert.ok(!r.stdout.includes("VALID"), "must not print VALID for an unbound key_id");
      assert.ok(!r.stdout.includes("trust="), "must not report trust for an unbound key_id");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("rejects endorsement attestations whose endorser key_id does not bind to the listed public key", async () => {
    const victimK = generateEd25519();
    const attackerK = generateEd25519();
    const targetK = generateEd25519();

    const endorsePayload = {
      innsigle: "1",
      type: "https://innsigle.dev/claim/key-endorsement/v1",
      issued_at: "2026-01-01T00:00:00Z",
      issuer: { id: "victim", name: "Victim", key_id: victimK.keyId, key_url: "https://victim.example/keys.json" },
      endorsement: {
        subject_key_id: targetK.keyId,
        subject_key_url: "https://target.example/keys.json",
        level: "full",
        purpose: "seal-recognition",
      },
    };
    const endoAtt = {
      payload: endorsePayload,
      payload_encoding: "json",
      signatures: [{ key_id: victimK.keyId, alg: "ed25519", sig: b64url(signPayload(endorsePayload, attackerK.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
    };
    const endorserKeysDoc = {
      innsigle_issuer: "1",
      issuer_id: "victim",
      issuer_name: "Victim",
      keys: [
        { key_id: victimK.keyId, alg: "ed25519", public_key: b64url(attackerK.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null },
      ],
      endorsements: [],
    };

    const result = verifyEndorsementAttestation(endoAtt, endorserKeysDoc);
    assert.equal(result.ok, false, "unbound endorser key_id must not verify");
  });

  it("accepts a correctly bound key and rejects checkAttestation for an unbound one", () => {
    const k = generateEd25519();
    const contentBytes = Buffer.from("<p>ok</p>\n");
    const claim = {
      innsigle: "1",
      type: "https://innsigle.dev/claim/colophon/v1",
      issued_at: "2026-01-01T00:00:00Z",
      issuer: { id: "h", name: "H", key_id: k.keyId, key_url: "https://h.example/keys.json" },
      subjects: [{ digest: { alg: "sha256", value: sha256Hex(contentBytes) } }],
      colophon: { schema_version: "1", composition: "human-authored", ingredients: [{ kind: "human", name: "Ada" }] },
    };
    const att = {
      payload: claim,
      payload_encoding: "json",
      signatures: [{ key_id: k.keyId, alg: "ed25519", sig: b64url(signPayload(claim, k.privateKeyPem)), signed_at: "2026-01-01T00:00:00Z" }],
    };
    const goodDoc = {
      innsigle_issuer: "1",
      issuer_id: "h",
      issuer_name: "H",
      keys: [{ key_id: k.keyId, alg: "ed25519", public_key: b64url(k.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null }],
      endorsements: [],
    };
    assert.equal(checkAttestation({ attestation: att, keysDoc: goodDoc, contentBytes }).ok, true);

    const otherK = generateEd25519();
    const badDoc = {
      ...goodDoc,
      keys: [{ ...goodDoc.keys[0], public_key: b64url(otherK.publicKeyRaw) }],
    };
    const res = checkAttestation({ attestation: att, keysDoc: badDoc, contentBytes });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "key_fingerprint_mismatch");
  });
});

describe("Envelope signed_at never decides key status", () => {
  // issued_at lives inside JCS(payload) and is covered by the Ed25519 signature;
  // signatures[0].signed_at sits in the unsigned envelope and is editable by anyone
  // who can rewrite the attestation file. Key-status decisions come from the
  // signed field only: the envelope timestamp is never consulted.
  const ISSUED_AFTER = "2026-07-01T00:00:00Z"; // signed payload timestamp, after the key event
  const KEY_EVENT = "2026-06-01T00:00:00Z";    // retired_at / revoked_at, before issuance
  const BACKDATED = "2026-01-01T00:00:00Z";    // attacker-edited envelope timestamp

  function makeAtt(k, issuedAt, signedAt) {
    const contentBytes = Buffer.from("<p>hi</p>\n");
    const claim = {
      innsigle: "1",
      type: "https://innsigle.dev/claim/colophon/v1",
      issued_at: issuedAt,
      issuer: { id: "h", name: "H", key_id: k.keyId, key_url: "https://h.example/keys.json" },
      subjects: [{ digest: { alg: "sha256", value: sha256Hex(contentBytes) } }],
      colophon: { schema_version: "1", composition: "human-authored", ingredients: [{ kind: "human", name: "Ada" }] },
    };
    return {
      contentBytes,
      attestation: {
        payload: claim,
        payload_encoding: "json",
        signatures: [{ key_id: k.keyId, alg: "ed25519", sig: b64url(signPayload(claim, k.privateKeyPem)), signed_at: signedAt }],
      },
    };
  }

  it("ignores the envelope timestamp entirely when deciding key status", () => {
    const k = generateEd25519();
    const { contentBytes, attestation } = makeAtt(k, ISSUED_AFTER, ISSUED_AFTER);
    const tampered = {
      ...attestation,
      signatures: [{ ...attestation.signatures[0], signed_at: BACKDATED }],
    };

    const retiredDoc = {
      innsigle_issuer: "1",
      issuer_id: "h",
      issuer_name: "H",
      keys: [{ key_id: k.keyId, alg: "ed25519", public_key: b64url(k.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", retired_at: KEY_EVENT, revoked_at: null }],
      endorsements: [],
    };
    // A seal genuinely made after retirement fails closed on its signed
    // issued_at... and editing the unsigned envelope changes nothing either way.
    assert.equal(checkAttestation({ attestation, keysDoc: retiredDoc, contentBytes }).ok, false);
    assert.equal(checkAttestation({ attestation: tampered, keysDoc: retiredDoc, contentBytes }).ok, false);

    const supersededDoc = {
      ...retiredDoc,
      keys: [{ ...retiredDoc.keys[0], retired_at: null, revoked_at: KEY_EVENT, revocation_reason: "superseded" }],
    };
    assert.equal(checkAttestation({ attestation, keysDoc: supersededDoc, contentBytes }).ok, false);
    assert.equal(checkAttestation({ attestation: tampered, keysDoc: supersededDoc, contentBytes }).ok, false);

    // The remote-endorsement path fails closed the same way.
    const endorserK = generateEd25519();
    const targetK = generateEd25519();
    const endorsePayload = {
      innsigle: "1",
      type: "https://innsigle.dev/claim/key-endorsement/v1",
      issued_at: ISSUED_AFTER,
      issuer: { id: "e", name: "E", key_id: endorserK.keyId, key_url: "https://e.example/keys.json" },
      endorsement: { subject_key_id: targetK.keyId, subject_key_url: "https://t.example/keys.json", level: "full", purpose: "seal-recognition" },
    };
    const endoAtt = {
      payload: endorsePayload,
      payload_encoding: "json",
      signatures: [{ key_id: endorserK.keyId, alg: "ed25519", sig: b64url(signPayload(endorsePayload, endorserK.privateKeyPem)), signed_at: ISSUED_AFTER }],
    };
    const endoTampered = { ...endoAtt, signatures: [{ ...endoAtt.signatures[0], signed_at: BACKDATED }] };
    const endorserDoc = {
      innsigle_issuer: "1",
      issuer_id: "e",
      issuer_name: "E",
      keys: [{ key_id: endorserK.keyId, alg: "ed25519", public_key: b64url(endorserK.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: KEY_EVENT, revocation_reason: "superseded" }],
      endorsements: [],
    };
    assert.equal(verifyEndorsementAttestation(endoAtt, endorserDoc).ok, false);
    assert.equal(verifyEndorsementAttestation(endoTampered, endorserDoc).ok, false);
  });

  it("accepts a claim signed long after the key was rotated away", () => {
    // The signed issued_at precedes retired_at / revoked_at, but the claim was
    // actually built and signed months later (clock skew between "claim build"
    // and signing is irrelevant once the signed payload decides key status).
    const k = generateEd25519();
    const baseDoc = { innsigle_issuer: "1", issuer_id: "h", issuer_name: "H", endorsements: [] };
    const entry = { key_id: k.keyId, alg: "ed25519", public_key: b64url(k.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null };

    const lateSigned = makeAtt(k, "2026-05-01T00:00:00Z", "2027-03-01T00:00:00Z");
    const r = checkAttestation({
      attestation: lateSigned.attestation,
      keysDoc: { ...baseDoc, keys: [{ ...entry, retired_at: KEY_EVENT }] },
      contentBytes: lateSigned.contentBytes,
    });
    assert.equal(r.ok, true);
    assert.equal(r.note, "key_retired_after_sign");

    // Same for a superseded revocation: signed issued_at strictly before
    // revoked_at keeps the historical seal valid regardless of when it was signed.
    const supersededLate = checkAttestation({
      attestation: lateSigned.attestation,
      keysDoc: { ...baseDoc, keys: [{ ...entry, revoked_at: KEY_EVENT, revocation_reason: "superseded" }] },
      contentBytes: lateSigned.contentBytes,
    });
    assert.equal(supersededLate.ok, true);
    assert.equal(supersededLate.note, "key_superseded_after_sign");
  });

  it("still accepts honest seals around key events and one-second producer skew", () => {
    const k = generateEd25519();
    const baseDoc = { innsigle_issuer: "1", issuer_id: "h", issuer_name: "H", endorsements: [] };
    const entry = { key_id: k.keyId, alg: "ed25519", public_key: b64url(k.publicKeyRaw), created_at: "2026-01-01T00:00:00Z", revoked_at: null };

    // A seal genuinely made before rotation stays valid with the retirement note.
    const historical = makeAtt(k, "2026-05-01T00:00:00Z", "2026-05-01T00:00:00Z");
    const r = checkAttestation({
      attestation: historical.attestation,
      keysDoc: { ...baseDoc, keys: [{ ...entry, retired_at: KEY_EVENT }] },
      contentBytes: historical.contentBytes,
    });
    assert.equal(r.ok, true);
    assert.equal(r.note, "key_retired_after_sign");

    // Golden-vector style envelopes stamp signed_at one second after issued_at;
    // producers read the clock twice, so small skew stays accepted (the envelope
    // timestamp is not consulted at all, so any gap would do).
    const skewed = makeAtt(k, "2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z");
    assert.equal(
      checkAttestation({ attestation: skewed.attestation, keysDoc: { ...baseDoc, keys: [entry] }, contentBytes: skewed.contentBytes }).ok,
      true,
    );
  });
});
