import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { b64url, generateEd25519 } from "../src/crypto.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");
const tmp = join(root, ".tmp-test");

function run(args, opts = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

describe("innsigle CLI CONTRACT-001", () => {
  it("keygen → claim → sign → verify; tamper fails closed", () => {
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const keyDir = join(tmp, "keys");
    const content = join(tmp, "page.html");
    writeFileSync(content, "<html><body>hello innsigle</body></html>\n");

    let r = run(["keygen", "--out-dir", keyDir]);
    assert.equal(r.status, 0, r.stderr);
    const keyId = readFileSync(join(keyDir, "key-id.txt"), "utf8").trim();
    const pubRaw = readFileSync(join(keyDir, "ed25519.pub.raw.b64url"), "utf8").trim();

    const keysPath = join(tmp, "keys.json");
    r = run([
      "keys",
      "template",
      "--issuer-id",
      "azgaard",
      "--issuer-name",
      "Azgaard",
      "--public-key",
      pubRaw,
      "--key-id",
      keyId,
      "--out",
      keysPath,
    ]);
    assert.equal(r.status, 0, r.stderr);

    const coloPath = join(tmp, "colo.json");
    r = run(["colo", "example", "--kind", "model-primary"]);
    assert.equal(r.status, 0, r.stderr);
    writeFileSync(coloPath, r.stdout);

    const claimPath = join(tmp, "claim.json");
    r = run([
      "claim",
      "build",
      "--content",
      content,
      "--uri",
      "https://example.com/",
      "--colo",
      coloPath,
      "--issuer-id",
      "azgaard",
      "--issuer-name",
      "Azgaard",
      "--key-id",
      keyId,
      "--key-url",
      "https://azgaard.net/.well-known/innsigle/keys.json",
      "--out",
      claimPath,
    ]);
    assert.equal(r.status, 0, r.stderr);

    const attPath = join(tmp, "attestation.json");
    r = run([
      "sign",
      "--claim",
      claimPath,
      "--key",
      join(keyDir, "ed25519.priv.pem"),
      "--out",
      attPath,
    ]);
    assert.equal(r.status, 0, r.stderr);

    r = run(["verify", "--attestation", attPath, "--content", content, "--keys", keysPath]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /VALID/);

    const otherPin = "ed25519:0123456789abcdef0123456789abcdef";
    r = run(["verify", "--attestation", attPath, "--content", content, "--keys", keysPath, "--pin", otherPin]);
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /--endorsements-dir/);

    writeFileSync(content, "<html><body>tampered</body></html>\n");
    r = run(["verify", "--attestation", attPath, "--content", content, "--keys", keysPath]);
    assert.equal(r.status, 3, r.stderr);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("keys add and keys template accept only a --key-id that matches --public-key", () => {
    const tmp = mkdtempSync(join(tmpdir(), "innsigle-key-id-"));
    try {
      const k = generateEd25519();
      const other = generateEd25519();
      const pub = b64url(k.publicKeyRaw);
      const keysPath = join(tmp, "keys.json");
      const empty = JSON.stringify({ innsigle_issuer: "1", keys: [] });
      const add = (...extra) => run(["keys", "add", "--keys", keysPath, "--public-key", pub, ...extra]);

      writeFileSync(keysPath, empty);
      let r = add("--key-id", other.keyId);
      assert.equal(r.status, 4, r.stderr);
      assert.match(r.stderr, new RegExp(`INVALID: --key-id does not match the fingerprint of --public-key.*${k.keyId}`));
      assert.equal(readFileSync(keysPath, "utf8"), empty);
      for (const extra of [["--key-id", k.keyId], []]) {
        writeFileSync(keysPath, empty);
        r = add(...extra);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(JSON.parse(readFileSync(keysPath, "utf8")).keys[0].key_id, k.keyId);
      }

      const out = join(tmp, "template.json");
      r = run([
        "keys", "template", "--issuer-id", "h", "--issuer-name", "H",
        "--public-key", pub, "--key-id", other.keyId, "--out", out,
      ]);
      assert.equal(r.status, 4, r.stderr);
      assert.match(r.stderr, new RegExp(k.keyId));
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("claim build rejects relative key_url (ADR-003)", () => {
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const content = join(tmp, "page.html");
    writeFileSync(content, "<html>x</html>\n");
    const coloPath = join(tmp, "colo.json");
    let r = run(["colo", "example", "--kind", "human-authored"]);
    assert.equal(r.status, 0, r.stderr);
    writeFileSync(coloPath, r.stdout);
    r = run([
      "claim",
      "build",
      "--content",
      content,
      "--colo",
      coloPath,
      "--issuer-id",
      "x",
      "--issuer-name",
      "X",
      "--key-id",
      "ed25519:0123456789abcdef0123456789abcdef",
      "--key-url",
      "/.well-known/innsigle/keys.json",
    ]);
    assert.equal(r.status, 5, r.stderr);
    assert.match(r.stderr, /key_url|absolute/i);
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("colo example --human-input (CONTRACT-001 v1.1)", () => {
  it("emits a valid, sealable human_input reference object", async () => {
    const r = spawnSync(process.execPath, [cli, "colo", "example", "--kind", "model-primary", "--human-input"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const colo = JSON.parse(r.stdout);
    assert.equal(colo.human_input.method, "hi1");
    assert.equal(colo.human_input.percent, 48);
    const { validateHumanInput } = await import("../src/provenance/index.mjs");
    validateHumanInput(colo.human_input); // must recompute from its own counts
  });

  it("plain examples stay percent-free", () => {
    const r = spawnSync(process.execPath, [cli, "colo", "example", "--kind", "model-primary"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).human_input, undefined);
  });
});
