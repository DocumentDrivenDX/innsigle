/**
 * Key lifecycle commands:
 *   innsigle keys template --issuer-id ... --issuer-name ... --public-key ... --key-id ... [--out file]
 *   innsigle keys add      (--public-key <b64url> | --from-key <priv.pem> | --generate) [--role human|build]
 *   innsigle keys rotate   [--role human|build] [--local | --onepassword]
 *   innsigle keys revoke   --key-id <id> [--reason compromised|superseded]
 *   innsigle keys card     [--keys <keys.json>] [--key-url <url>]
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  b64url,
  b64urlDecode,
  generateEd25519,
  keyIdFromPublicKey,
  publicKeyFromPrivatePem,
} from "./crypto.mjs";
import { loadProject, PATHS, writeConfig, writeFileAtomic } from "./config.mjs";
import { createHouseKeyItem } from "./onepassword.mjs";
import { runEndorse } from "./endorse.mjs";

const EXIT = { ok: 0, usage: 1, badKey: 4, badSchema: 5 };
const KEY_ID_RE = /^ed25519:[0-9a-f]{32}$/;

function arg(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

function nowIsoDefault() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function writeOut(path, data) {
  const s = data.endsWith("\n") ? data : data + "\n";
  if (path) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, s);
  } else {
    process.stdout.write(s);
  }
}

function writePrivateKeyFile(filePath, pem) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, pem);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* ignore on platforms without POSIX modes */
  }
}

function ensureLocalKeysGitignored(repoRoot) {
  const giPath = join(repoRoot, ".innsigle", ".gitignore");
  const cur = existsSync(giPath) ? readFileSync(giPath, "utf8") : "";
  if (!/(^|\n)keys\/(\n|$)/.test(cur)) {
    const next = cur ? `${cur.replace(/\n*$/, "\n")}keys/\n` : "debug/\nprovenance/\nkeys/\npublic/verified.json\n";
    writeFileSync(giPath, next);
  }
}

/**
 * Format an ADR-003 D7.2 issuer card for social profiles / GitHub bios.
 * @param {{ issuerName: string, keyId: string, keyUrl: string, howUrl?: string }} p
 */
export function formatIssuerCard({ issuerName, keyId, keyUrl, howUrl }) {
  const lines = [`Innsigle · ${issuerName}`, `key ${keyId}`, `keys ${keyUrl}`];
  if (howUrl) lines.push(`how ${howUrl}`);
  return lines.join("\n");
}

/** The key_id for `publicKey`, or null (reported) when it or `suppliedId` is wrong. */
function boundKeyId(publicKey, suppliedId, err) {
  const raw = b64urlDecode(publicKey);
  if (raw.length !== 32) {
    err("INVALID: --public-key must decode to 32 raw Ed25519 bytes");
    return null;
  }
  const keyId = keyIdFromPublicKey(raw);
  if (suppliedId !== undefined && suppliedId !== keyId) {
    err(`INVALID: --key-id does not match the fingerprint of --public-key (expected ${keyId})`);
    return null;
  }
  return keyId;
}

export function cmdKeysTemplate(args, deps = {}) {
  const nowIso = deps.nowIso || nowIsoDefault;
  const err = deps.err || ((s) => console.error(s));
  const issuerId = arg(args, "--issuer-id");
  const issuerName = arg(args, "--issuer-name");
  const publicKey = arg(args, "--public-key");
  const keyId = arg(args, "--key-id");
  if (!issuerId || !issuerName || !publicKey || !keyId) {
    err(
      "Usage: innsigle keys template --issuer-id <id> --issuer-name <name> --public-key <b64url> --key-id <id> [--role human|build] [--out file]",
    );
    return EXIT.usage;
  }
  if (!boundKeyId(publicKey, keyId, err)) return EXIT.badKey;
  const role = arg(args, "--role");
  const entry = {
    key_id: keyId,
    alg: "ed25519",
    public_key: publicKey,
    created_at: nowIso(),
    revoked_at: null,
    ...(role ? { role } : {}),
  };
  const doc = {
    innsigle_issuer: "1",
    issuer_id: issuerId,
    issuer_name: issuerName,
    keys: [entry],
    endorsements: [],
  };
  writeOut(arg(args, "--out"), JSON.stringify(doc, null, 2));
  return EXIT.ok;
}

export function cmdKeysAdd(args, deps = {}) {
  const nowIso = deps.nowIso || nowIsoDefault;
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const project = loadProject();
  const keysPath = arg(args, "--keys") || project?.keysPath;
  if (!keysPath || !existsSync(keysPath)) {
    err("INVALID: no issuer keys.json found (run innsigle init or pass --keys <file>)");
    return EXIT.usage;
  }
  const role = arg(args, "--role") || "human";
  if (role !== "human" && role !== "build") {
    err("INVALID: --role must be human|build");
    return EXIT.badSchema;
  }

  let publicKeyB64;
  let keyId;
  let savedPrivRel = null;
  if (args.includes("--generate")) {
    const gen = generateEd25519();
    publicKeyB64 = b64url(gen.publicKeyRaw);
    keyId = gen.keyId;
    const outPriv =
      arg(args, "--out-key") ||
      (project
        ? join(project.repoRoot, ".innsigle/keys", `${role}-${keyId.slice(8, 16)}`, "ed25519.priv.pem")
        : null);
    if (!outPriv) {
      err("INVALID: pass --out-key <path> when using --generate outside a project");
      return EXIT.usage;
    }
    writePrivateKeyFile(outPriv, gen.privateKeyPem);
    if (project) {
      ensureLocalKeysGitignored(project.repoRoot);
      savedPrivRel = outPriv.startsWith(project.repoRoot)
        ? outPriv.slice(project.repoRoot.length + 1)
        : outPriv;
    }
    log(`private=${outPriv}`);
  } else if (arg(args, "--from-key")) {
    const pem = readFileSync(resolve(arg(args, "--from-key")), "utf8");
    const pub = publicKeyFromPrivatePem(pem);
    publicKeyB64 = b64url(pub.publicKeyRaw);
    keyId = pub.keyId;
  } else if (arg(args, "--public-key")) {
    publicKeyB64 = arg(args, "--public-key");
    keyId = boundKeyId(publicKeyB64, arg(args, "--key-id"), err);
    if (!keyId) return EXIT.badKey;
  } else {
    err(
      "Usage: innsigle keys add (--public-key <b64url> | --from-key <priv.pem> | --generate) [--role human|build] [--label <name>]",
    );
    return EXIT.usage;
  }

  const keysDoc = JSON.parse(readFileSync(keysPath, "utf8"));
  keysDoc.keys = Array.isArray(keysDoc.keys) ? keysDoc.keys : [];
  if (keysDoc.keys.some((k) => k.key_id === keyId)) {
    err(`INVALID: key ${keyId} already exists in ${keysPath}`);
    return EXIT.badSchema;
  }
  const label = arg(args, "--label");
  keysDoc.keys.push({
    key_id: keyId,
    alg: "ed25519",
    public_key: publicKeyB64,
    created_at: nowIso(),
    revoked_at: null,
    role,
    ...(label ? { label } : {}),
  });
  writeFileSync(keysPath, JSON.stringify(keysDoc, null, 2) + "\n");

  // Optionally register build key or reviewer key in config.json.
  if (project?.config && !arg(args, "--keys")) {
    let configChanged = false;
    if (role === "build" && savedPrivRel && !project.config.keys?.build) {
      project.config.keys = project.config.keys || {};
      project.config.keys.build = { key_id: keyId, role: "build", signing_key: savedPrivRel };
      configChanged = true;
    } else if (role === "human" && args.includes("--reviewer")) {
      project.config.review = project.config.review || {};
      const list = new Set(project.config.review.reviewer_key_ids || []);
      list.add(keyId);
      project.config.review.reviewer_key_ids = [...list];
      configChanged = true;
    }
    if (configChanged) writeConfig(project.configPath, project.config);
  }

  log(`ok: added ${role} key ${keyId}`);
  return EXIT.ok;
}

export function cmdKeysRotate(args, deps = {}) {
  const nowIso = deps.nowIso || nowIsoDefault;
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const project = loadProject();
  if (!project?.config?.issuer || !existsSync(project.keysPath)) {
    err("INVALID: no .innsigle/config.json — run innsigle init first");
    return EXIT.usage;
  }
  const role = arg(args, "--role") || "human";
  if (role !== "human" && role !== "build") {
    err("INVALID: --role must be human|build");
    return EXIT.badSchema;
  }
  const useOp = args.includes("--onepassword") || args.includes("--1password");
  const useLocal = args.includes("--local") || (!useOp && (role === "build" || !project.config.onepassword?.private_key_ref));

  // Rotation must never publish a public key whose private half lands nowhere:
  // every custody combination below stores the new private key somewhere, or we
  // refuse before touching keys.json / config.json.
  if (useOp && role !== "human") {
    err("INVALID: --onepassword custody applies only to --role human; build keys use --local");
    return EXIT.usage;
  }
  if (!useOp && !useLocal) {
    err(
      "INVALID: this house uses 1Password custody (config.json \u2192 onepassword.private_key_ref); " +
        "rotating without --onepassword or --local would publish a new public key while discarding " +
        "the private half. Pass --onepassword (keep 1Password custody) or --local (gitignored local key).",
    );
    return EXIT.usage;
  }

  const ts = nowIso();
  const { publicKeyRaw, privateKeyPem, keyId } = generateEd25519();
  const publicKeyB64 = b64url(publicKeyRaw);
  // Keep the previous bytes of both documents so a failed write can roll back.
  const prevKeysRaw = readFileSync(project.keysPath, "utf8");
  const prevConfigRaw = readFileSync(project.configPath, "utf8");
  const keysDoc = JSON.parse(prevKeysRaw);
  keysDoc.keys = Array.isArray(keysDoc.keys) ? keysDoc.keys : [];

  const prevKeyId =
    project.config.keys?.[role]?.key_id || (role === "human" ? project.config.issuer.key_id : null);

  let opItem = null;
  let relPrivPath = null;
  if (useOp && role === "human") {
    try {
      const title = arg(args, "--title") || `Innsigle · ${project.config.issuer.id} (${ts.slice(0, 10)})`;
      opItem = createHouseKeyItem({
        title,
        vault: arg(args, "--vault") || project.config.onepassword?.vault || undefined,
        privateKeyPem,
        keyId,
        publicKeyB64url: publicKeyB64,
        issuerId: project.config.issuer.id,
        account: arg(args, "--op-account"),
      });
    } catch (e) {
      err(`INVALID: ${e.message}`);
      return EXIT.usage;
    }
  } else if (useLocal) {
    ensureLocalKeysGitignored(project.repoRoot);
    relPrivPath = `.innsigle/keys/${role}-${keyId.slice(8, 16)}/ed25519.priv.pem`;
    writePrivateKeyFile(join(project.repoRoot, relPrivPath), privateKeyPem);
  }

  // Mark previous active key of this role as retired (preserves historical seals
  // dated before retired_at while rejecting new seals signed after rotation).
  for (const k of keysDoc.keys) {
    if (k.key_id === prevKeyId && !k.revoked_at && !k.retired_at) {
      k.retired_at = ts;
    }
  }
  keysDoc.keys.push({
    key_id: keyId,
    alg: "ed25519",
    public_key: publicKeyB64,
    created_at: ts,
    revoked_at: null,
    role,
  });

  project.config.keys = project.config.keys || {};
  if (role === "human") {
    project.config.issuer.key_id = keyId;
    project.config.issuer.public_key = publicKeyB64;
    if (opItem) {
      project.config.onepassword = {
        vault: opItem.vault?.name || project.config.onepassword?.vault || null,
        item_title: opItem.title,
        item_id: opItem.id,
        private_key_ref: opItem.privateKeyRef,
      };
      project.config.keys.human = { key_id: keyId, role: "human" };
    } else if (relPrivPath) {
      project.config.keys.human = { key_id: keyId, role: "human", signing_key: relPrivPath };
      delete project.config.onepassword;
    }
  } else {
    project.config.keys.build = {
      key_id: keyId,
      role: "build",
      ...(relPrivPath ? { signing_key: relPrivPath } : {}),
    };
  }
  // keys.json and config.json must land together: if the second write fails
  // after the first, the still-configured signer would already be retired and
  // signing would break. Writes are atomic, so only a file that did change
  // needs restoring.
  try {
    writeFileAtomic(project.keysPath, JSON.stringify(keysDoc, null, 2) + "\n");
    writeConfig(project.configPath, project.config);
  } catch (e) {
    const unrestored = [];
    for (const [path, prev] of [
      [project.keysPath, prevKeysRaw],
      [project.configPath, prevConfigRaw],
    ]) {
      try {
        if (readFileSync(path, "utf8") !== prev) writeFileAtomic(path, prev);
      } catch (restoreError) {
        unrestored.push(`${path} (${restoreError.message})`);
      }
    }
    if (unrestored.length) {
      err(
        `INVALID: rotation failed (${e.message}) AND ROLLBACK FAILED for ${unrestored.join(", ")}; ` +
          "restore these files from version control before signing",
      );
    } else {
      err(`INVALID: rotation aborted and the previous key state was restored (${e.message})`);
    }
    return EXIT.usage;
  }

  log(`ok: rotated ${role} key`);
  if (prevKeyId) log(`retired=${prevKeyId}`);
  log(`key_id=${keyId}`);
  if (relPrivPath) log(`private=${relPrivPath}`);
  if (opItem) log(`onepassword=${opItem.privateKeyRef}`);

  // When rotating the build key, try endorsing it with the human key if available.
  if (role === "build" && !args.includes("--no-endorse")) {
    const endorseArgs = ["--subject-key-id", keyId, "--purpose", "build-signing"];
    const opAccount = arg(args, "--op-account");
    if (opAccount) endorseArgs.push("--op-account", opAccount);
    const rc = runEndorse(endorseArgs, { nowIso });
    if (rc !== 0) {
      log(`note: build key not yet endorsed; run: innsigle endorse --subject-key-id ${keyId}`);
    }
  }
  return EXIT.ok;
}

export function cmdKeysRevoke(args, deps = {}) {
  const nowIso = deps.nowIso || nowIsoDefault;
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const keyId = arg(args, "--key-id");
  if (!keyId || !KEY_ID_RE.test(keyId)) {
    err("Usage: innsigle keys revoke --key-id <ed25519:…> [--reason compromised|superseded] [--keys <file>]");
    return EXIT.usage;
  }
  const reason = arg(args, "--reason");
  if (reason && reason !== "compromised" && reason !== "superseded") {
    err("INVALID: --reason must be compromised|superseded");
    return EXIT.badSchema;
  }
  const project = loadProject();
  const keysPath = arg(args, "--keys") || project?.keysPath;
  if (!keysPath || !existsSync(keysPath)) {
    err("INVALID: no issuer keys.json found (run innsigle init or pass --keys <file>)");
    return EXIT.usage;
  }
  const keysDoc = JSON.parse(readFileSync(keysPath, "utf8"));
  const key = (keysDoc.keys || []).find((k) => k.key_id === keyId);
  if (!key) {
    err(`INVALID: key ${keyId} not found in ${keysPath}`);
    return EXIT.badKey;
  }
  key.revoked_at = nowIso();
  if (reason) key.revocation_reason = reason;
  writeFileSync(keysPath, JSON.stringify(keysDoc, null, 2) + "\n");
  log(`ok: revoked ${keyId}${reason ? ` (${reason})` : ""} at ${key.revoked_at}`);
  return EXIT.ok;
}

export function cmdKeysCard(args, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(s + "\n"));
  const err = deps.err || ((s) => console.error(s));
  const project = loadProject();
  const keysPath = arg(args, "--keys") || project?.keysPath;
  let issuerName = project?.config?.issuer?.name;
  let keyId = arg(args, "--key-id") || project?.config?.keys?.human?.key_id || project?.config?.issuer?.key_id;
  let keyUrl = arg(args, "--key-url") || project?.config?.issuer?.key_url;

  if (keysPath && existsSync(keysPath)) {
    try {
      const doc = JSON.parse(readFileSync(keysPath, "utf8"));
      if (!issuerName) issuerName = doc.issuer_name || doc.issuer_id;
      if (!keyId) {
        const activeHuman = (doc.keys || []).find((k) => !k.revoked_at && !k.retired_at && k.role !== "build");
        const activeAny = (doc.keys || []).find((k) => !k.revoked_at && !k.retired_at);
        keyId = (activeHuman || activeAny)?.key_id;
      }
    } catch {
      err(`INVALID: cannot parse ${keysPath}`);
      return EXIT.badSchema;
    }
  }
  if (!issuerName || !keyId || !keyUrl) {
    err("Usage: innsigle keys card [--keys <keys.json>] [--key-url <https://…>] [--key-id <id>]");
    return EXIT.usage;
  }
  out(
    formatIssuerCard({
      issuerName,
      keyId,
      keyUrl,
      howUrl: arg(args, "--how"),
    }),
  );
  return EXIT.ok;
}

export function runKeys(args, deps = {}) {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "template") return cmdKeysTemplate(rest, deps);
  if (sub === "add") return cmdKeysAdd(rest, deps);
  if (sub === "rotate") return cmdKeysRotate(rest, deps);
  if (sub === "revoke") return cmdKeysRevoke(rest, deps);
  if (sub === "card") return cmdKeysCard(rest, deps);
  (deps.err || console.error)("Usage: innsigle keys template|add|rotate|revoke|card …");
  return EXIT.usage;
}
