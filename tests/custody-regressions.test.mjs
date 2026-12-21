/**
 * Regression tests for audit findings 2 and 3 (grok-audit 2026-12-21):
 *   2. `keys rotate --role human` on a 1Password-backed house published a new
 *      public key while discarding the private half (neither --onepassword nor
 *      --local was stored anywhere).
 *   3. `init --force` replaced the issuer document and overwrote the local
 *      house private key even though its own error text promises keys survive.
 *
 * Uses temporary directories and tests/fixtures/fake-op.mjs only — never the
 * real `op` CLI, keyrings, or the user's home configuration.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");
const fakeOp = join(root, "tests", "fixtures", "fake-op.mjs");

function run(args, opts = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", ...opts });
}

/** Wrapper script pointing innsigle at the fake op with a private store. */
function stubOp() {
  const dir = mkdtempSync(join(tmpdir(), "innsigle-custody-"));
  const store = join(dir, "store");
  const wrapper = join(dir, "op");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexport INNSIGLE_FAKE_OP_STORE="${store}"\nexec "${process.execPath}" "${fakeOp}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return { dir, store, wrapper };
}

function initOnePassword(repo, wrapper) {
  return run(
    [
      "init",
      "--onepassword",
      "--dir",
      repo,
      "--site-url",
      "https://custody.example",
      "--issuer-id",
      "custody-house",
      "--issuer-name",
      "Custody House",
      "--vault",
      "Private",
    ],
    { cwd: repo, env: { ...process.env, INNSIGLE_OP_BIN: wrapper } },
  );
}

describe("keys rotate keeps custody honest (audit finding 2)", () => {
  it("refuses to rotate a 1Password-backed human key when no custody is selected", () => {
    const { dir: opDir, wrapper } = stubOp();
    const repo = mkdtempSync(join(tmpdir(), "innsigle-f2-repo-"));
    try {
      const init = initOnePassword(repo, wrapper);
      assert.equal(init.status, 0, init.stderr + init.stdout);

      const keysPath = join(repo, ".innsigle/public/keys.json");
      const configPath = join(repo, ".innsigle/config.json");
      const keysBefore = readFileSync(keysPath, "utf8");
      const configBefore = readFileSync(configPath, "utf8");

      // Documented invocation: `innsigle keys rotate --role human` with neither
      // --local nor --onepassword must NOT publish a new public key whose
      // private half lands nowhere.
      const r = run(["keys", "rotate", "--role", "human"], {
        cwd: repo,
        env: { ...process.env, INNSIGLE_OP_BIN: wrapper },
      });
      assert.notEqual(r.status, 0, "rotate must refuse instead of discarding the private key");
      assert.match(r.stderr, /--onepassword|--local/i);
      assert.equal(readFileSync(keysPath, "utf8"), keysBefore, "keys.json must not change");
      assert.equal(readFileSync(configPath, "utf8"), configBefore, "config.json must not change");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(opDir, { recursive: true, force: true });
    }
  });

  it("refuses --onepassword combined with --role build, which stores no private key", () => {
    const { dir: opDir, wrapper } = stubOp();
    const repo = mkdtempSync(join(tmpdir(), "innsigle-f2-build-"));
    try {
      const init = initOnePassword(repo, wrapper);
      assert.equal(init.status, 0, init.stderr + init.stdout);
      const keysPath = join(repo, ".innsigle/public/keys.json");
      const keysBefore = readFileSync(keysPath, "utf8");

      const r = run(["keys", "rotate", "--role", "build", "--onepassword"], {
        cwd: repo,
        env: { ...process.env, INNSIGLE_OP_BIN: wrapper },
      });
      assert.notEqual(r.status, 0, "build rotation cannot use 1Password custody");
      assert.equal(readFileSync(keysPath, "utf8"), keysBefore, "keys.json must not change");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(opDir, { recursive: true, force: true });
    }
  });
});

describe("init --force preserves issuer keys (audit finding 3)", () => {
  it("refreshes metadata only: keys.json and the local private key survive", () => {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-f3-repo-"));
    try {
      const init = run(
        [
          "init",
          "--local",
          "--dir",
          repo,
          "--site-url",
          "https://first.example",
          "--issuer-id",
          "force-house",
          "--issuer-name",
          "Force House",
        ],
        { cwd: repo },
      );
      assert.equal(init.status, 0, init.stderr + init.stdout);

      const keysPath = join(repo, ".innsigle/public/keys.json");
      const configPath = join(repo, ".innsigle/config.json");
      const privPath = join(repo, ".innsigle/keys/human/ed25519.priv.pem");
      const keysBefore = readFileSync(keysPath, "utf8");
      const privBefore = readFileSync(privPath, "utf8");
      const cfgBefore = JSON.parse(readFileSync(configPath, "utf8"));

      const r = run(
        ["init", "--local", "--force", "--dir", repo, "--site-url", "https://second.example"],
        { cwd: repo },
      );
      assert.equal(r.status, 0, r.stderr + r.stdout);

      assert.equal(readFileSync(keysPath, "utf8"), keysBefore, "keys.json must not be replaced");
      assert.equal(readFileSync(privPath, "utf8"), privBefore, "private key must not be overwritten");
      const cfgAfter = JSON.parse(readFileSync(configPath, "utf8"));
      assert.equal(cfgAfter.issuer.key_id, cfgBefore.issuer.key_id, "key_id must not change");
      assert.equal(cfgAfter.issuer.public_key, cfgBefore.issuer.public_key);
      // Metadata the operator asked for IS refreshed.
      assert.equal(cfgAfter.issuer.key_url, "https://second.example/.well-known/innsigle/keys.json");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("rotation writes keys.json and config.json atomically enough", () => {
  it("restores both documents when the config write fails mid-rotation", () => {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-partial-repo-"));
    try {
      const init = run(
        ["init", "--local", "--dir", repo, "--site-url", "https://partial.example", "--issuer-id", "p-house"],
        { cwd: repo },
      );
      assert.equal(init.status, 0, init.stderr + init.stdout);

      const keysPath = join(repo, ".innsigle/public/keys.json");
      const configPath = join(repo, ".innsigle/config.json");
      const keysBefore = readFileSync(keysPath, "utf8");
      const configBefore = readFileSync(configPath, "utf8");

      // Force the config write to fail without touching real tooling.
      chmodSync(configPath, 0o444);
      let r;
      try {
        r = run(["keys", "rotate", "--role", "human", "--local"], { cwd: repo });
      } finally {
        chmodSync(configPath, 0o644);
      }
      assert.notEqual(r.status, 0, "a failed rotation must not exit ok");
      assert.match(r.stderr, /abort|restore/i);
      assert.equal(readFileSync(keysPath, "utf8"), keysBefore, "keys.json must roll back");
      assert.equal(readFileSync(configPath, "utf8"), configBefore, "config.json must be unchanged");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("review follow-ups", () => {
  const env = { ...process.env, INNSIGLE_CONFIG_HOME: mkdtempSync(join(tmpdir(), "innsigle-home-")) };

  function withRepo(extra, fn) {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-followup-"));
    const inRepo = (args) => run(args, { cwd: repo, env });
    try {
      const init = inRepo(["init", "--local", "--issuer-id", "f-house", ...extra]);
      assert.equal(init.status, 0, init.stderr);
      fn(repo, inRepo, (p) => readFileSync(join(repo, ".innsigle", p), "utf8"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it("leaves config.json intact when its writes are partial and keep failing", () => {
    withRepo([], (repo, inRepo, read) => {
      const preload = join(repo, "partial-write.mjs");
      writeFileSync(
        preload,
        // mock.module, not syncBuiltinESMExports: Bun 1.4 (CI) does not
        // propagate the latter to named imports.
        `import { mock } from "bun:test";
import * as fs from "node:fs";
const real = { ...fs };
const writeFileSync = (path, data, ...rest) => {
  if (!String(path).includes("config.json")) return real.writeFileSync(path, data, ...rest);
  real.writeFileSync(path, String(data).slice(0, 10));
  throw new Error("ENOSPC: simulated");
};
mock.module("node:fs", () => ({ ...real, writeFileSync }));
`,
      );
      const before = [read("config.json"), read("public/keys.json")];
      const r = spawnSync(process.execPath, ["--preload", preload, cli, "keys", "rotate", "--local"], {
        cwd: repo,
        env,
        encoding: "utf8",
      });
      assert.match(r.stderr, /simulated/);
      assert.deepEqual([read("config.json"), read("public/keys.json")], before);
    });
  });

  it("refuses init --build-key when the active build key is at a versioned path", () => {
    withRepo([], (repo, inRepo, read) => {
      assert.equal(inRepo(["keys", "rotate", "--role", "build"]).status, 0);
      const before = [read("config.json"), read("public/keys.json")];
      const r = inRepo(["init", "--build-key"]);
      assert.match(r.stderr, /already configured/);
      assert.notEqual(r.status, 0);
      assert.deepEqual([read("config.json"), read("public/keys.json")], before);
    });
  });

  it("bare --force renames the public issuer and rejects options it would skip", () => {
    withRepo([], (repo, inRepo, read) => {
      const r = inRepo(["init", "--force", "--issuer-name", "Renamed"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(read("public/keys.json")).issuer_name, "Renamed");
      const skipped = inRepo(["init", "--force", "--build-key", "--issuer-name", "Again"]);
      assert.notEqual(skipped.status, 0);
      assert.match(skipped.stderr, /cannot apply --issuer-name/);
    });
  });

  it("keeps both issuer names when the config write fails during a rename", () => {
    withRepo([], (repo, inRepo, read) => {
      const before = [read("config.json"), read("public/keys.json")];
      chmodSync(join(repo, ".innsigle/config.json"), 0o444);
      const r = inRepo(["init", "--force", "--issuer-name", "Renamed"]);
      assert.notEqual(r.status, 0);
      assert.deepEqual([read("config.json"), read("public/keys.json")], before);
    });
  });

  it("rejects setup flags before enrolling a build key", () => {
    withRepo([], (repo, inRepo, read) => {
      const before = [read("config.json"), read("public/keys.json")];
      const r = inRepo(["init", "--force", "--build-key", "--hugo", "--content-root", "articles"]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /cannot apply --content-root, --hugo/);
      assert.deepEqual([read("config.json"), read("public/keys.json")], before);
    });
  });
});

describe("init refuses to overwrite surviving key material", () => {
  it("refuses init when keys remain but config.json is gone, even with --force", () => {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-nocfg-repo-"));
    try {
      const init = run(
        ["init", "--local", "--dir", repo, "--site-url", "https://nocfg.example", "--issuer-id", "n-house"],
        { cwd: repo },
      );
      assert.equal(init.status, 0, init.stderr + init.stdout);

      const keysPath = join(repo, ".innsigle/public/keys.json");
      const privPath = join(repo, ".innsigle/keys/human/ed25519.priv.pem");
      const keysBefore = readFileSync(keysPath, "utf8");
      const privBefore = readFileSync(privPath, "utf8");
      rmSync(join(repo, ".innsigle/config.json"));

      for (const extra of [[], ["--force"]]) {
        const r = run(["init", "--local", "--dir", repo, ...extra], { cwd: repo });
        assert.notEqual(r.status, 0, `init ${extra.join(" ")} must refuse over surviving keys`);
        assert.match(r.stderr, /surviving issuer keys|refusing/i);
      }
      assert.equal(readFileSync(keysPath, "utf8"), keysBefore, "keys.json must survive");
      assert.equal(readFileSync(privPath, "utf8"), privBefore, "private key must survive");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses init --build-key over an existing build PEM instead of stranding its public entry", () => {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-bldkey-repo-"));
    try {
      const init = run(
        ["init", "--local", "--build-key", "--dir", repo, "--site-url", "https://bld.example", "--issuer-id", "b-house"],
        { cwd: repo },
      );
      assert.equal(init.status, 0, init.stderr + init.stdout);

      const keysPath = join(repo, ".innsigle/public/keys.json");
      const buildPriv = join(repo, ".innsigle/keys/build/ed25519.priv.pem");
      const keysBefore = readFileSync(keysPath, "utf8");
      const privBefore = readFileSync(buildPriv, "utf8");

      const r = run(["init", "--build-key", "--force", "--dir", repo], { cwd: repo });
      assert.notEqual(r.status, 0, "re-running init --build-key must refuse, not overwrite the PEM");
      assert.match(r.stderr, /already exists|refusing/i);
      assert.equal(readFileSync(buildPriv, "utf8"), privBefore, "build private key must survive");
      assert.equal(readFileSync(keysPath, "utf8"), keysBefore, "keys.json must keep exactly one build key");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});