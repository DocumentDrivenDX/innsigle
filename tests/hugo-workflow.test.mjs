import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");
const workflow = join(root, "scripts/hugo-innsigle-workflow.mjs");

function hugoAvailable() {
  const r = spawnSync("hugo", ["version"], { encoding: "utf8" });
  return r.status === 0;
}

describe("Hugo × Innsigle workflow (e2e)", () => {
  it("bootstraps Hugo, init, publish wire, seal, VALID", (t) => {
    if (!hugoAvailable()) {
      t.skip("hugo not installed");
      return;
    }

    const out = mkdtempSync(join(tmpdir(), "innsigle-hugo-test-"));
    const r = spawnSync(process.execPath, [workflow, "--out-dir", out, "--keep"], {
      encoding: "utf8",
      cwd: root,
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /summary=/);
    assert.match(r.stderr, /VALID/);

    assert.ok(existsSync(join(out, ".innsigle/config.json")));
    assert.ok(existsSync(join(out, ".innsigle/AGENTS.md")));
    assert.ok(existsSync(join(out, ".innsigle/public/keys.json")));
    assert.ok(existsSync(join(out, "static/.well-known/innsigle/keys.json")));
    assert.ok(existsSync(join(out, "public/index.html")));
    assert.ok(
      existsSync(
        join(out, "public/.well-known/innsigle/claims/public-index-html.attestation.json"),
      ),
    );

    const agents = readFileSync(join(out, ".innsigle/AGENTS.md"), "utf8");
    assert.match(agents, /\.innsigle\/public/);
    assert.match(agents, /\.well-known\/innsigle/);

    const line = r.stdout
      .split("\n")
      .map((s) => s.trim())
      .find((s) => s.startsWith("summary="));
    const summary = JSON.parse(line.slice("summary=".length));
    assert.equal(summary.ok, true);
    assert.match(summary.key_id, /^ed25519:/);

    rmSync(out, { recursive: true, force: true });
  });

  it("shows a seal only after the verify step, and only when its signature verifies", (t) => {
    if (!hugoAvailable()) {
      t.skip("hugo not installed");
      return;
    }

    const site = mkdtempSync(join(tmpdir(), "innsigle-hugo-seals-"));
    const env = { ...process.env, INNSIGLE_CONFIG_HOME: join(site, ".xdg") };
    const run = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", cwd: site, env });
    const build = () => {
      const r = run("hugo", []);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      return r.stderr + r.stdout;
    };
    const showsSeal = (page) =>
      /innsigle-colophon/.test(readFileSync(join(site, "public", page, "index.html"), "utf8"));

    writeFileSync(join(site, "hugo.yaml"), "baseURL: https://example.test/\ntitle: T\n");
    mkdirSync(join(site, "assets"));
    mkdirSync(join(site, "content"));
    for (const page of ["good", "bad", "unsigned"]) {
      writeFileSync(join(site, `content/${page}.md`), `---\ntitle: ${page}\n---\nbody\n`);
    }
    let r = run(process.execPath, [
      cli, "init", "--local", "--hugo", "--site-url", "https://example.test", "--content-root", "content",
    ]);
    assert.equal(r.status, 0, r.stderr);
    writeFileSync(
      join(site, "layouts/single.html"),
      '{{ .Content }}{{ partial "innsigle-colophon.html" . }}\n',
    );
    r = run(process.execPath, [cli, "seal", "--all", "--kind", "mixed"]);
    assert.equal(r.status, 0, r.stderr);

    const output = build();
    for (const page of ["good", "bad", "unsigned"]) assert.equal(showsSeal(page), false, page);
    assert.equal(output.match(/innsigle verify --all --write-results/g)?.length, 1, output);

    const editClaim = (page, edit) => {
      const path = join(site, `.innsigle/public/claims/${page}-md.attestation.json`);
      const claim = JSON.parse(readFileSync(path, "utf8"));
      edit(claim);
      writeFileSync(path, JSON.stringify(claim));
    };
    editClaim("bad", (claim) => { claim.payload.issuer.name = "Changed Name"; });
    editClaim("unsigned", (claim) => { claim.signatures = []; });
    r = run(process.execPath, [cli, "verify", "--all", "--write-results"]);
    assert.match(r.stdout, /^VALID content\/good\.md/m, r.stdout + r.stderr);
    build();
    assert.equal(showsSeal("good"), true);
    assert.equal(showsSeal("bad"), false);
    assert.equal(showsSeal("unsigned"), false);

    rmSync(site, { recursive: true, force: true });
  });
});
