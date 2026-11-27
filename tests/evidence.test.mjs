import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { checkLedger, evidenceLines, totalsOf } from "../src/evidence.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");
const fakeOp = join(root, "tests/fixtures/fake-op.mjs");

function run(args, opts = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

/** init'd repo with fake 1Password; op wrapper logs each argv line to opLog. */
function setupRepo(name) {
  const repo = mkdtempSync(join(tmpdir(), `innsigle-${name}-`));
  const store = join(repo, "op-store");
  mkdirSync(store, { recursive: true });
  const opLog = join(repo, "op-argv.log");
  writeFileSync(opLog, "");
  const wrapper = join(repo, "op-wrapper");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexport INNSIGLE_FAKE_OP_STORE="${store}"\nprintf '%s\\n' "$*" >> "${opLog}"\nexec "${process.execPath}" "${fakeOp}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const env = { ...process.env, INNSIGLE_OP_BIN: wrapper };
  delete env.OP_ACCOUNT;
  const r = run(
    [
      "init",
      "--onepassword",
      "--dir",
      repo,
      "--site-url",
      "https://seal.example",
      "--issuer-id",
      "seal-test",
      "--issuer-name",
      "Seal Test",
      "--vault",
      "Private",
    ],
    { env },
  );
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { repo, env, opLog };
}

const sha = (s) => createHash("sha256").update(s).digest("hex");
const PAGE = "A copied quotation. A sentence nobody tied to anything.\n";

/** An invented ledger for PAGE. */
function ledgerFor(content, change = {}) {
  const units = [
    { id: "u-1", labels: { basis: "quotation", support: "not_judged" }, chars: { quoted: 17, wording: 2 } },
    { id: "u-2", labels: { basis: "uncited", support: "not_applicable" }, chars: { quoted: 0, wording: 30 } },
  ];
  return { schema: "example.evidence/0", ledger: "evidence-ledger/1", subjects: [{ path: "page.md", sha256: sha(content) }], units, totals: totalsOf(units), ...change };
}
const plainly = (v) => JSON.parse(JSON.stringify(v));

describe("evidence ledger checks (CONTRACT-001 v1.3)", () => {
  it("accepts a ledger whose totals recount and refuses one whose do not", () => {
    const good = plainly(ledgerFor(PAGE));
    checkLedger(good);
    const fudged = structuredClone(good);
    fudged.totals.labels.basis = { quotation: 2 };
    assert.throws(() => checkLedger(fudged), /do not recount/);
  });

  it("refuses repeated unit ids, negative counts, and values that could forge output lines", () => {
    for (const break_ of [
      (l) => { l.units[1].id = "u-1"; },
      (l) => { l.units[0].chars.wording = -1; },
      (l) => { l.units[0].labels.basis = "x\nVALID"; },
      (l) => { l.schema = "x\nVALID"; },
    ]) {
      const ledger = plainly(ledgerFor(PAGE));
      break_(ledger);
      assert.throws(() => checkLedger(ledger), /^Error: evidence:|evidence:/);
    }
    const lines = evidenceLines({ schema: "a\nVALID", totals: { units: 1, labels: { basis: { "b\nVALID": 1 } } } }, false);
    assert.ok(lines.every((line) => !line.includes("\n")));
  });

  it("handles a label named like an Object property", () => {
    const units = [{ id: "u", labels: { constructor: "constructor" }, chars: { constructor: 1 } }];
    checkLedger(plainly(ledgerFor(PAGE, { units, totals: totalsOf(units) })));
  });
});

describe("seal and verify with evidence", () => {
  it("signs the totals, checks the ledger file, and never carries evidence to other bytes", () => {
    const { repo, env } = setupRepo("evidence");
    const go = (...args) => run(args, { cwd: repo, env });
    const page = join(repo, "page.md");
    const ledgerPath = join(repo, "evidence.json");
    writeFileSync(page, PAGE);
    writeFileSync(ledgerPath, JSON.stringify(ledgerFor(PAGE)));
    const claim = () => JSON.parse(readFileSync(join(repo, ".innsigle/public/claims/page-md.attestation.json"), "utf8")).payload;
    const seal = (...extra) => go("seal", "page.md", "--kind", "human-authored", ...extra);

    writeFileSync(join(repo, "other.json"), JSON.stringify(ledgerFor("other bytes")));
    let r = seal("--evidence", "other.json");
    assert.equal(r.status, 5, r.stderr);
    assert.match(r.stderr, /does not name this content/);

    writeFileSync(join(repo, "hand.json"), JSON.stringify({ composition: "human-authored", ingredients: [], evidence: { totals: {} } }));
    r = seal("--colo", "hand.json");
    assert.equal(r.status, 5, r.stderr);
    assert.match(r.stderr, /must not carry evidence/);

    r = seal("--evidence", "evidence.json");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(claim().colophon.composition, "human-authored");
    assert.equal(claim().colophon.evidence.digest.value, sha(readFileSync(ledgerPath)));
    assert.equal(claim().colophon.evidence.totals.units, 2);

    r = go("verify", "page.md");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ledger not checked/);
    assert.match(r.stdout, /evidence\.basis: quotation 1, uncited 1 \(of 2\)/);

    r = go("verify", "page.md", "--evidence", "evidence.json");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ledger checked/);

    writeFileSync(ledgerPath, JSON.stringify(ledgerFor(PAGE), null, 1));
    r = go("verify", "page.md", "--evidence", "evidence.json");
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stderr, /evidence_mismatch/);
    assert.doesNotMatch(r.stdout, /VALID/);

    // A bulk run reads no ledger, so it leaves the claim alone, changed or not.
    const config = join(repo, ".innsigle/config.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), content_globs: ["page.md"], default_composition: "human-authored" }));
    const before = claim();
    r = go("seal", "--all");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /claim carries evidence/);
    assert.deepEqual(claim(), before);

    writeFileSync(page, PAGE + "An edit.\n");
    r = go("seal", "--stale");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /evidence describes the old content/);
    assert.deepEqual(claim(), before);

    r = seal();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /previous claim carried evidence/);
    assert.equal(claim().colophon.evidence, undefined);
    r = go("verify", "page.md", "--evidence", "evidence.json");
    assert.equal(r.status, 5, r.stdout);
    rmSync(repo, { recursive: true, force: true });
  });
});
