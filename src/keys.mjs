/**
 * Human vs build signing material (ADR-004).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { publicKeyFromPrivatePem } from "./crypto.mjs";
import { readPrivateKeyPem } from "./onepassword.mjs";

function arg(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

/** mixed / human-authored → human; model-primary → build */
export function roleForComposition(composition) {
  return composition === "model-primary" ? "build" : "human";
}

/**
 * @returns {{ pem: string, keyId: string }}
 */
export function loadPrivateKeyForRole(args, project, role) {
  const cfg = project?.config || {};
  const slot = cfg.keys?.[role] || {};
  const envName = role === "build" ? "INNSIGLE_BUILD_KEY" : "INNSIGLE_HUMAN_KEY";
  const envVal = process.env[envName];
  let pem;
  let explicitSource = false;
  const keyFlag = arg(args, "--key");
  const flagRole = arg(args, "--role") || "human";
  if (keyFlag && flagRole === role) {
    pem = readFileSync(resolve(project.repoRoot, keyFlag), "utf8");
    explicitSource = true;
  } else if (envVal && String(envVal).includes("BEGIN")) {
    pem = String(envVal);
    explicitSource = true;
  } else if (slot.signing_key) {
    const abs = resolve(project.repoRoot, slot.signing_key);
    if (!existsSync(abs)) throw new Error(`${role} signing key missing: ${slot.signing_key}`);
    pem = readFileSync(abs, "utf8");
  } else if (role === "human" && cfg.signing_key) {
    const abs = resolve(project.repoRoot, cfg.signing_key);
    if (!existsSync(abs)) throw new Error(`signing key missing: ${cfg.signing_key}`);
    pem = readFileSync(abs, "utf8");
  } else if (role === "human") {
    const opRefFlag = arg(args, "--op-ref");
    const ref = opRefFlag || slot.onepassword || cfg.onepassword?.private_key_ref;
    if (ref) {
      pem = readPrivateKeyPem(ref, { account: arg(args, "--op-account") });
      if (opRefFlag) explicitSource = true;
    }
  }
  if (!pem && role === "build" && !cfg.keys?.build) {
    // Legacy single-key houses: the human key still seals model-primary.
    return loadPrivateKeyForRole(args, project, "human");
  }
  if (!pem) {
    throw new Error(
      role === "build"
        ? "no build key: set INNSIGLE_BUILD_KEY or keys.build.signing_key"
        : "no human key: keys.human.signing_key, signing_key, or innsigle init --local / --onepassword",
    );
  }
  // Multi-author & mismatch safety: derive the real key_id from the loaded
  // PEM so another team member passing --key / --op-ref / INNSIGLE_HUMAN_KEY
  // signs under their own key_id without editing .innsigle/config.json.
  let derivedKeyId = null;
  try {
    derivedKeyId = publicKeyFromPrivatePem(pem).keyId;
  } catch {
    derivedKeyId = null;
  }
  const configuredKeyId =
    slot.key_id || (role === "human" ? cfg.issuer?.key_id : undefined);
  const keyId = explicitSource && derivedKeyId ? derivedKeyId : configuredKeyId || derivedKeyId;
  if (!keyId) {
    throw new Error(`keys.${role}.key_id missing in .innsigle/config.json`);
  }
  if (!explicitSource && derivedKeyId && configuredKeyId && derivedKeyId !== configuredKeyId) {
    throw new Error(
      `${role} private key mismatch: loaded key is ${derivedKeyId}, config expects ${configuredKeyId}`,
    );
  }
  return { pem, keyId };
}

/**
 * Load signing material without throwing, keeping the reason when it fails.
 *
 * The reason matters: a missing or locked 1Password CLI raises an actionable
 * message ("Install: …" / "Run: op signin"), and discarding it leaves
 * `seal --all` printing an unexplained "skip (… key missing)" per file and
 * exiting 0.
 *
 * @returns {{ key: { pem: string, keyId: string } | null, error: Error | null }}
 */
export function tryLoadPrivateKeyForRole(args, project, role) {
  try {
    return { key: loadPrivateKeyForRole(args, project, role), error: null };
  } catch (error) {
    return { key: null, error };
  }
}

export function issuerForKey(project, keyId) {
  const iss = project.config.issuer;
  return {
    id: iss.id,
    name: iss.name,
    key_id: keyId,
    key_url: iss.key_url,
  };
}

/** One-hop: does keys.json list an endorsement of this key? */
export function endorsementIndexEntry(keysDoc, subjectKeyId) {
  const list = keysDoc?.endorsements;
  if (!Array.isArray(list)) return null;
  return list.find((e) => e.subject_key_id === subjectKeyId) || null;
}
