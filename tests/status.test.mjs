import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { sha256Hex } from "../src/crypto.mjs";
import { REVIEW_TYPE } from "../src/review.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");
const fakeOp = join(root, "tests/fixtures/fake-op.mjs");

function run(args, opts = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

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
      "https://status.example",
      "--issuer-id",
      "status-test",
      "--issuer-name",
      "Status Test",
      "--vault",
      "Private",
    ],
    { env },
  );
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { repo, env, opLog };
}

function seal(repo, env, file) {
  const r = run(["seal", file, "--kind", "human-authored"], { cwd: repo, env });
  assert.equal(r.status, 0, r.stderr);
}

describe("innsigle status / verify --all / seal --stale (PLAN-001 A5)", () => {
  it("reports VALID/STALE/ORPHAN/UNSEALED, gates CI, reseals only stale", () => {
    const { repo, env, opLog } = setupRepo("status");
    writeFileSync(join(repo, "a.html"), "<html>a</html>\n");
    writeFileSync(join(repo, "b.html"), "<html>b</html>\n");
    writeFileSync(join(repo, "c.html"), "<html>c</html>\n");
    seal(repo, env, "a.html");
    seal(repo, env, "b.html");
    seal(repo, env, "c.html");

    // drift b, orphan c, leave d unsealed but tracked via content_globs
    writeFileSync(join(repo, "b.html"), "<html>b changed</html>\n");
    unlinkSync(join(repo, "c.html"));
    writeFileSync(join(repo, "d.html"), "<html>d unsealed</html>\n");
    const cfgPath = join(repo, ".innsigle/config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.content_globs = ["*.html"];
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");

    // status: one line per claim + unsealed
    let r = run(["status"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^VALID a\.html \(a-html\.attestation\.json\)$/m);
    assert.match(r.stdout, /^STALE b\.html \(b-html\.attestation\.json\)$/m);
    assert.match(r.stdout, /^ORPHAN - \(c-html\.attestation\.json\)$/m);
    assert.match(r.stdout, /^UNSEALED d\.html$/m);
    assert.match(r.stdout, /total=3 valid=1 stale=1 orphan=1 unsealed=1/);

    // verify --all: CI gate, nonzero on any non-VALID
    r = run(["verify", "--all"], { cwd: repo, env });
    assert.notEqual(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stderr, /INVALID/);

    // seal --stale: fixes only b, one op read for the whole run
    writeFileSync(opLog, "");
    r = run(["seal", "--stale"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stderr, /ok: resealed b\.html/);
    assert.doesNotMatch(r.stderr, /a\.html/);
    const reads = readFileSync(opLog, "utf8")
      .split("\n")
      .filter((l) => /(^|\s)read op:\/\//.test(l));
    assert.equal(reads.length, 1, `expected one op read, got: ${reads.join(" | ")}`);

    r = run(["status"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^VALID b\.html \(b-html\.attestation\.json\)$/m);
    assert.match(r.stdout, /total=3 valid=2 stale=0 orphan=1 unsealed=1/);

    // second --stale run is a no-op
    r = run(["seal", "--stale"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /up to date: no stale claims/);

    // clean up orphan + seal d → verify --all goes green
    unlinkSync(join(repo, ".innsigle/public/claims/c-html.attestation.json"));
    seal(repo, env, "d.html");
    r = run(["verify", "--all"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /VALID all \(3 claim\(s\)\)/);

    rmSync(repo, { recursive: true, force: true });
  });

  it("a legacy-named file is reported as LEGACY and left alone by every seal command", () => {
    const { repo, env } = setupRepo("legacy");
    const cfgPath = join(repo, ".innsigle/config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, content_globs: ["*.html"] }));
    writeFileSync(join(repo, "x.html"), "<html>x</html>\n");
    seal(repo, env, "x.html");
    const claims = join(repo, ".innsigle/public/claims");
    const legacy = join(claims, "x.attestation.json");
    renameSync(join(claims, "x-html.attestation.json"), legacy);
    const before = readFileSync(legacy, "utf8");
    const line = /LEGACY - \(x\.attestation\.json\): rename it .* or seal the document again and delete this file$/m;

    let r = run(["status"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, line);
    assert.match(r.stdout, /^UNSEALED x\.html$/m);
    assert.match(r.stdout, /legacy=1/);
    r = run(["doctor"], { cwd: repo, env });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, line);

    writeFileSync(join(repo, "x.html"), "<html>x2</html>\n");
    for (const [args, status] of [[["--stale"], 0], [["x.html", "--out", legacy], 5], [["x.html"], 0], [["--all"], 0]]) {
      r = run(["seal", ...args], { cwd: repo, env });
      assert.equal(r.status, status, r.stderr);
      assert.match(r.stderr, line);
      assert.equal(readFileSync(legacy, "utf8"), before);
    }

    r = run(["verify", "--all", "--write-results"], { cwd: repo, env });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /^VALID x\.html \(x-html\.attestation\.json\)$/m);
    assert.match(r.stdout, line);
    const { claims: results } = JSON.parse(readFileSync(join(repo, ".innsigle/public/verified.json"), "utf8"));
    assert.deepEqual(results["x.attestation.json"], { sha256: sha256Hex(before), verified: false, reviews: [] });

    mkdirSync(join(repo, "public"));
    const kept = [
      ["foo-html", "foo-html.html", "https://status.example/foo-html.html"],
      ["foo-md", "foo-md.md", "https://example.org/foo.md"],
      ["about-us", "about-us.md", "https://status.example/about/"],
      ["id-guide", "id-guide.md", "https://status.example/guide/"],
      ["LICENSE", "public/LICENSE", "https://status.example/LICENSE"],
    ].map(([base, source, uri]) => {
      const file = join(repo, source);
      writeFileSync(file, `${base}\n`);
      r = run(["seal", file, "--kind", "human-authored", "--uri", uri], { cwd: repo, env });
      assert.equal(r.status, 0, r.stderr);
      const path = join(claims, `${base}.attestation.json`);
      renameSync(join(claims, `${source.replace(/\W/g, "-")}.attestation.json`), path);
      unlinkSync(file);
      return { base, path, bytes: readFileSync(path, "utf8") };
    });

    renameSync(join(repo, "x.html"), join(repo, "x.txt"));
    r = run(["seal", "--all"], { cwd: repo, env });
    assert.match(r.stderr, line, "reported although content_globs match no files");

    unlinkSync(join(repo, "x.txt"));
    writeFileSync(join(repo, "y.md"), "---\nid: y\n---\n\ny\n");
    writeFileSync(
      cfgPath,
      JSON.stringify({ ...cfg, content_globs: ["*.md"], attestation_key: { frontmatter: "id" } }),
    );
    r = run(["seal", "--all"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /removed orphan claim: x-html\.attestation\.json/);
    for (const { base, path, bytes } of [{ base: "x", path: legacy, bytes: before }, ...kept]) {
      const gone = `LEGACY - (${base}.attestation.json): no document has this claim name: if its document is gone, delete this file; if the document still exists, seal it again and then delete this file`;
      assert.ok(r.stderr.split("\n").includes(gone), r.stderr);
      assert.equal(readFileSync(path, "utf8"), bytes);
      unlinkSync(path);
    }
    r = run(["verify", "--all"], { cwd: repo, env });
    assert.equal(r.status, 0, r.stderr + r.stdout);

    rmSync(repo, { recursive: true, force: true });
  });

  it("verify --all fails on a tampered signature even when digests match", () => {
    const { repo, env } = setupRepo("sig");
    writeFileSync(join(repo, "s.html"), "<html>s</html>\n");
    seal(repo, env, "s.html");
    const attPath = join(repo, ".innsigle/public/claims/s-html.attestation.json");
    const att = JSON.parse(readFileSync(attPath, "utf8"));
    att.payload.colophon.notes = "laundered"; // payload edit → sig breaks
    writeFileSync(attPath, JSON.stringify(att, null, 2) + "\n");
    // keep digest matching: content untouched → status says VALID…
    let r = run(["status"], { cwd: repo, env });
    assert.match(r.stdout, /^VALID s\.html/m);
    // …but verify --all signature-checks and fails
    r = run(["verify", "--all"], { cwd: repo, env });
    assert.notEqual(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /INVALID\(bad_signature\) s\.html/);
    rmSync(repo, { recursive: true, force: true });
  });

  it("verify --all fails on a signed review claim stored as a content claim", () => {
    const { repo, env } = setupRepo("claimtype");
    writeFileSync(join(repo, "r.html"), "<html>r</html>\n");
    seal(repo, env, "r.html");
    assert.equal(run(["review", "r.html", "--yes"], { cwd: repo, env }).status, 0);
    const attPath = join(repo, ".innsigle/public/claims/r-html.attestation.json");
    const [review] = JSON.parse(readFileSync(attPath, "utf8")).reviews;
    assert.equal(review.payload.type, REVIEW_TYPE);
    writeFileSync(attPath, JSON.stringify(review));
    const r = run(["verify", "--all"], { cwd: repo, env });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /INVALID\(schema: .*\) r\.html/);
    rmSync(repo, { recursive: true, force: true });
  });

  it("verify --all gives the schema reason whatever the digest state", () => {
    const { repo, env } = setupRepo("schemareason");
    const path = join(repo, "m.html");
    const attPath = join(repo, ".innsigle/public/claims/m-html.attestation.json");
    writeFileSync(path, "<html>m</html>\n");
    seal(repo, env, "m.html");
    const good = readFileSync(attPath, "utf8");
    const verifyEdited = (edit) => {
      const att = JSON.parse(good);
      edit(att.payload);
      writeFileSync(attPath, JSON.stringify(att));
      return run(["verify", "--all"], { cwd: repo, env });
    };

    let r = verifyEdited((p) => { delete p.subjects[0].digest.value; });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /^INVALID\(schema: subject digest .*\) - \(m-html/m);

    writeFileSync(path, "<html>m2</html>\n");
    r = verifyEdited((p) => { delete p.colophon; });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /^INVALID\(schema: colophon .*\) m\.html/m);

    writeFileSync(attPath, "null");
    r = run(["verify", "--all"], { cwd: repo, env });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /^INVALID\(schema: payload .*\) - \(m-html/m);
    rmSync(repo, { recursive: true, force: true });
  });
});
