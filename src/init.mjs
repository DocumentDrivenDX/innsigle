import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { b64url, generateEd25519 } from "./crypto.mjs";
import {
  CONFIG_BASENAME,
  CONFIG_SCHEMA,
  DIR_NAME,
  PATHS,
  defaultIssuerId,
  writeConfig,
  writeFileAtomic,
} from "./config.mjs";
import { createHouseKeyItem } from "./onepassword.mjs";
import { scaffoldHugo } from "./hugo.mjs";
import { runEndorse } from "./endorse.mjs";

function writePrivateKeyFile(filePath, pem) {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  writeFileSync(filePath, pem);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
}

/** Recursively collect private PEM files under dir (missing dir → []). */
function collectPemFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...collectPemFiles(p));
    else if (e.name.endsWith(".pem")) out.push(p);
  }
  return out;
}

/**
 * Add (and endorse) an ADR-004 build key on a repo that already has config.json.
 */
function addBuildKeyToRepo({ dir, configPath, nowIso, log, err, opAccount, humanPem }) {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const keysPath = join(dir, PATHS.keys);
  if (!existsSync(keysPath)) {
    err(`INVALID: ${PATHS.keys} missing`);
    return 1;
  }
  // A configured build key may live at a versioned path (after rotation) or
  // only in CI, so check config.json as well as the fixed path below.
  const keysDoc = JSON.parse(readFileSync(keysPath, "utf8"));
  const configured = config.keys?.build;
  const entry = keysDoc.keys?.find((k) => k.key_id === configured?.key_id);
  if (configured && !entry?.revoked_at && !entry?.retired_at) {
    err(`INVALID: an active build key is already configured (${configured.key_id}); refusing to add another`);
    err("To rotate instead: innsigle keys rotate --role build [--local]");
    return 1;
  }
  // The build PEM lives at a fixed path: minting again would overwrite it while
  // its public entry stays active in keys.json, stranding seals signed with the
  // old half. Refuse instead (--force does not replace keys).
  const relPriv = ".innsigle/keys/build/ed25519.priv.pem";
  if (existsSync(join(dir, relPriv))) {
    err(`INVALID: build key already exists at ${relPriv}; refusing to overwrite it (--force does not replace keys)`);
    err("To rotate instead: innsigle keys rotate --role build [--local]");
    return 1;
  }
  const { publicKeyRaw, privateKeyPem, keyId } = generateEd25519();
  const publicKeyB64 = b64url(publicKeyRaw);
  writePrivateKeyFile(join(dir, relPriv), privateKeyPem);

  const giPath = join(dir, DIR_NAME, ".gitignore");
  const curGi = existsSync(giPath) ? readFileSync(giPath, "utf8") : "";
  if (!/(^|\n)keys\/(\n|$)/.test(curGi)) {
    writeFileSync(giPath, curGi ? `${curGi.replace(/\n*$/, "\n")}keys/\n` : "debug/\nprovenance/\nkeys/\npublic/verified.json\n");
  }

  keysDoc.keys = Array.isArray(keysDoc.keys) ? keysDoc.keys : [];
  keysDoc.keys.push({
    key_id: keyId,
    alg: "ed25519",
    public_key: publicKeyB64,
    created_at: nowIso(),
    revoked_at: null,
    role: "build",
  });
  writeFileSync(keysPath, JSON.stringify(keysDoc, null, 2) + "\n");

  config.keys = config.keys || {};
  if (!config.keys.human && config.issuer?.key_id) {
    config.keys.human = { key_id: config.issuer.key_id, role: "human" };
  }
  config.keys.build = {
    key_id: keyId,
    role: "build",
    signing_key: relPriv,
  };
  writeConfig(configPath, config);

  log(`ok: minted build key ${keyId}`);
  log(`build_private=${relPriv} (gitignored; add to CI as INNSIGLE_BUILD_KEY)`);

  // Endorse the build key with the human key when we can load it cleanly.
  const prevCwd = process.cwd();
  try {
    process.chdir(dir);
    const endorseArgs = ["--subject-key-id", keyId, "--purpose", "build-signing"];
    if (opAccount) endorseArgs.push("--op-account", opAccount);
    const rc = runEndorse(endorseArgs, {
      nowIso,
      ...(humanPem ? { loadKey: () => humanPem } : {}),
    });
    if (rc !== 0) {
      log(`note: build key not endorsed yet; run: innsigle endorse --subject-key-id ${keyId}`);
    }
  } finally {
    process.chdir(prevCwd);
  }
  return 0;
}

/**
 * @param {string[]} args
 * @param {{ nowIso: () => string, log?: (s: string) => void, err?: (s: string) => void }} deps
 * @returns {number} exit code
 */
export function runInit(args, deps) {
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));

  const hasOnePassword = args.includes("--onepassword") || args.includes("--1password");
  const hasLocal = args.includes("--local");
  const hasBuildKey = args.includes("--build-key");

  const dir = resolve(arg(args, "--dir") || process.cwd());
  if (!existsSync(dir)) {
    err(`INVALID: --dir does not exist: ${dir}`);
    return 1;
  }

  const innsigleDir = join(dir, DIR_NAME);
  const configPath = join(innsigleDir, CONFIG_BASENAME);

  // A bare `init --force` refreshes metadata and needs no custody flag.
  const bareRefresh = args.includes("--force") && existsSync(configPath);
  if (!hasOnePassword && !hasLocal && !hasBuildKey && !bareRefresh) {
    err("init requires --local (gitignored local key) or --onepassword (1Password custody)");
    err("Usage: innsigle init (--local | --onepassword) [--build-key] [--dir <repo>] \\");
    err("         [--issuer-id <id>] [--issuer-name <name>] [--site-url <https://…>] \\");
    err("         [--content-root <dir>] [--content-glob <glob>]... [--hugo] \\");
    err("         [--vault <name>] [--title <item title>] [--op-account <account>] [--force]");
    err("       innsigle init --force [--issuer-name <name>] [--site-url <https://…>]   # metadata only");
    return 1;
  }

  // Standalone `innsigle init --build-key` on an already-initialized repo.
  if (hasBuildKey && !hasOnePassword && !hasLocal) {
    // Enrollment applies none of the setup options; refuse before minting.
    const skipped = [
      "--issuer-id",
      "--issuer-name",
      "--site-url",
      "--key-url",
      "--key-url-base",
      "--content-root",
      "--content-glob",
      "--hugo",
      "--vault",
      "--title",
    ].filter((f) => args.includes(f));
    if (skipped.length) {
      err(`INVALID: init --build-key only enrolls a build key; it cannot apply ${skipped.join(", ")}`);
      return 1;
    }
    if (!existsSync(configPath)) {
      err(`INVALID: ${PATHS.config} missing — run innsigle init --local (or --onepassword) first`);
      return 1;
    }
    return addBuildKeyToRepo({
      dir,
      configPath,
      nowIso: deps.nowIso,
      log,
      err,
      opAccount: arg(args, "--op-account"),
    });
  }

  // Surviving issuer key material without config.json must never be silently
  // replaced by a fresh init (with or without --force): that discards the old
  // private half and orphans historical seals.
  if (!existsSync(configPath)) {
    const leftoverKeys =
      existsSync(join(innsigleDir, "public", "keys.json")) ||
      collectPemFiles(join(dir, DIR_NAME, "keys")).length > 0;
    if (leftoverKeys) {
      err(
        `INVALID: ${DIR_NAME}/ holds existing key material (${PATHS.keys} or .pem files under ${DIR_NAME}/keys/) but ${PATHS.config} is missing — refusing init because it would overwrite surviving issuer keys`,
      );
      err("Restore or recreate config.json, or deliberately remove the stale key material first");
      return 1;
    }
  }

  if (existsSync(configPath)) {
    if (!args.includes("--force")) {
      err(
        `INVALID: ${PATHS.config} already exists (use --force to refresh metadata; keys are never replaced)`,
      );
      return 1;
    }
    // Re-running init on an initialized repo must never mint a new issuer
    // keypair or overwrite keys.json / the local private key: that would
    // orphan historical seals and destroy the old private half. --force here
    // refreshes editable metadata only.
    return refreshMetadata({ dir, configPath, args, log, err });
  }

  const unused = (hasOnePassword ? ["--local"] : ["--vault", "--title", "--op-account"]).filter((f) =>
    args.includes(f),
  );
  if (unused.length) {
    const custody = hasOnePassword ? "--onepassword" : "--local";
    err(`INVALID: init ${custody} cannot apply ${unused.join(", ")}`);
    return 1;
  }

  const issuerId = arg(args, "--issuer-id") || defaultIssuerId(dir);
  const issuerName =
    arg(args, "--issuer-name") ||
    basename(dir).replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) ||
    issuerId;

  const siteUrl = arg(args, "--site-url") || arg(args, "--key-url-base");
  let keyUrl = arg(args, "--key-url");
  if (!keyUrl && siteUrl) {
    const base = siteUrl.replace(/\/+$/, "");
    keyUrl = `${base}/.well-known/innsigle/keys.json`;
  }
  if (keyUrl) {
    try {
      const u = new URL(keyUrl);
      if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "file:") {
        err("INVALID: --key-url must be absolute https (or http/file for tests)");
        return 5;
      }
    } catch {
      err("INVALID: --key-url must be an absolute URL");
      return 5;
    }
  } else {
    keyUrl = "https://example.invalid/.well-known/innsigle/keys.json";
    log(
      `warn: no --site-url / --key-url; wrote placeholder key_url — edit ${PATHS.config} before signing claims`,
    );
  }

  const vault = arg(args, "--vault");
  const title = arg(args, "--title") || `Innsigle · ${issuerId}`;

  const { publicKeyRaw, privateKeyPem, keyId } = generateEd25519();
  const publicKeyB64url = b64url(publicKeyRaw);

  let opItem = null;
  let localPrivRel = null;
  if (hasOnePassword) {
    try {
      opItem = createHouseKeyItem({
        title,
        vault,
        privateKeyPem,
        keyId,
        publicKeyB64url,
        issuerId,
        account: arg(args, "--op-account"),
      });
    } catch (e) {
      err(`INVALID: ${e.message}`);
      return 1;
    }
  } else {
    localPrivRel = ".innsigle/keys/human/ed25519.priv.pem";
    writePrivateKeyFile(join(dir, localPrivRel), privateKeyPem);
  }

  const publicDir = join(dir, DIR_NAME, "public");
  const claimsDir = join(publicDir, "claims");
  mkdirSync(claimsDir, { recursive: true });

  // .innsigle-scoped gitignore: debug sidecars (seal --debug-claim),
  // transcript-derived provenance L2 data, local private keys, and the seal
  // check results stay local.
  writeFileSync(join(dir, DIR_NAME, ".gitignore"), "debug/\nprovenance/\nkeys/\npublic/verified.json\n");

  const issuerDoc = {
    innsigle_issuer: "1",
    issuer_id: issuerId,
    issuer_name: issuerName,
    keys: [
      {
        key_id: keyId,
        alg: "ed25519",
        public_key: publicKeyB64url,
        created_at: deps.nowIso(),
        revoked_at: null,
        role: "human",
      },
    ],
    endorsements: [],
  };
  writeFileSync(join(publicDir, "keys.json"), JSON.stringify(issuerDoc, null, 2) + "\n");
  writeFileSync(join(dir, PATHS.readme), buildReadme({ issuerId, keyId, keyUrl, localPrivRel }));
  writeFileSync(join(dir, PATHS.agents), buildAgentsDoc({ issuerId, keyId, keyUrl }));

  const config = {
    schema_version: CONFIG_SCHEMA,
    issuer: {
      id: issuerId,
      name: issuerName,
      key_id: keyId,
      key_url: keyUrl,
      public_key: publicKeyB64url,
    },
    /** Staging for publish: map this tree to site `/.well-known/innsigle/`. */
    paths: {
      public: PATHS.public,
      keys: PATHS.keys,
      claims_dir: PATHS.claims_dir,
    },
    publish: {
      /** Required public URL path for keys.json after deploy. */
      site_keys_path: "/.well-known/innsigle/keys.json",
      /** Copy rule agents should implement (source → deploy destination). */
      copy: {
        from: PATHS.public,
        to: ".well-known/innsigle",
      },
    },
    ...(opItem
      ? {
          onepassword: {
            vault: opItem.vault?.name || vault || null,
            item_title: opItem.title,
            item_id: opItem.id,
            private_key_ref: opItem.privateKeyRef,
          },
        }
      : {
          keys: {
            human: {
              key_id: keyId,
              role: "human",
              signing_key: localPrivRel,
            },
          },
        }),
  };
  const contentRoot = arg(args, "--content-root");
  const contentGlobs = argAll(args, "--content-glob");
  if (contentRoot) config.content_root = contentRoot;
  if (contentGlobs.length) config.content_globs = contentGlobs;
  else if (contentRoot) config.content_globs = [`${contentRoot.replace(/\/+$/, "")}/**/*.md`];
  // Assume unmarked content is model-primary so introducing Innsigle requires
  // no human signing hassle; pages opt into `composition: mixed` or
  // `composition: human-authored` explicitly when humans author/edit them.
  if (contentRoot || contentGlobs.length || args.includes("--hugo")) {
    config.kind_from_frontmatter = { field: "composition" };
    config.default_composition = "model-primary";
  }
  writeConfig(configPath, config);

  log(`ok: wrote ${PATHS.config}`);
  log(`ok: wrote ${PATHS.keys}`);
  log(`ok: wrote ${PATHS.readme} and ${PATHS.agents}`);
  log(`key_id=${keyId}`);
  if (opItem) {
    log(`onepassword=${opItem.privateKeyRef}`);
    log(`item_id=${opItem.id}`);
  } else {
    log(`private=${localPrivRel} (gitignored)`);
  }
  if (hasBuildKey) {
    const rc = addBuildKeyToRepo({
      dir,
      configPath,
      nowIso: deps.nowIso,
      log,
      err,
      opAccount: arg(args, "--op-account"),
      humanPem: privateKeyPem,
    });
    if (rc !== 0) return rc;
  }
  if (args.includes("--hugo")) {
    try {
      const { wrote, skipped, manual } = scaffoldHugo({
        siteDir: dir,
        contentRoot: config.content_root || "content",
        log,
      });
      for (const f of wrote) log(`ok: hugo ${f}`);
      for (const f of skipped) log(`skip: hugo ${f}`);
      for (const m of manual) log(`todo: ${m}`);
      log("check the wiring with: innsigle doctor --hugo");
    } catch (e) {
      err(`INVALID: --hugo scaffolding failed: ${e.message}`);
      return 1;
    }
  }

  if (keyUrl.includes("example.invalid")) {
    log(`next: set issuer.key_url in ${PATHS.config} to your public HTTPS keys URL`);
  } else {
    log(
      "next: innsigle seal --all && innsigle publish <site-root>  (see .innsigle/AGENTS.md)",
    );
  }
  return 0;
}

/**
 * `init --force` on an already-initialized repo: update issuer metadata only.
 * Never touches keys, private key files, or 1Password; a rename also updates
 * the public issuer_name in keys.json.
 */
function refreshMetadata({ dir, configPath, args, log, err }) {
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    err(`INVALID: cannot parse ${PATHS.config}: ${e.message}`);
    return 1;
  }
  const onePassword = Boolean(config.onepassword?.private_key_ref);
  const skipped = [
    "--build-key",
    "--hugo",
    "--content-root",
    "--content-glob",
    "--vault",
    "--title",
    "--op-account",
    ...(onePassword ? ["--local"] : ["--onepassword", "--1password"]),
  ].filter((f) => args.includes(f));
  const issuerId = arg(args, "--issuer-id");
  if (issuerId && issuerId !== config.issuer?.id) skipped.push("--issuer-id");
  if (skipped.length) {
    err(`INVALID: init --force only refreshes issuer name and key_url; it cannot apply ${skipped.join(", ")}`);
    return 1;
  }
  const issuerName = arg(args, "--issuer-name");
  const siteUrl = arg(args, "--site-url") || arg(args, "--key-url-base");
  let keyUrl = arg(args, "--key-url");
  if (!keyUrl && siteUrl) {
    keyUrl = `${siteUrl.replace(/\/+$/, "")}/.well-known/innsigle/keys.json`;
  }
  if (keyUrl && config.issuer?.key_url !== keyUrl) {
    try {
      const u = new URL(keyUrl);
      if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "file:") {
        err("INVALID: --key-url must be absolute https (or http/file for tests)");
        return 5;
      }
    } catch {
      err("INVALID: --key-url must be an absolute URL");
      return 5;
    }
    config.issuer.key_url = keyUrl;
    log(`ok: updated issuer.key_url`);
  }
  const keysPath = join(dir, PATHS.keys);
  let keysDoc;
  if (issuerName) {
    try {
      keysDoc = JSON.parse(readFileSync(keysPath, "utf8"));
    } catch (e) {
      err(`INVALID: cannot read ${PATHS.keys}: ${e.message}`);
      return 1;
    }
    config.issuer.name = issuerName;
  }
  // config.json goes first and is restored if keys.json then fails, so the two
  // issuer names cannot diverge.
  const prevConfigRaw = readFileSync(configPath, "utf8");
  try {
    writeConfig(configPath, config);
    if (keysDoc && keysDoc.issuer_name !== issuerName) {
      keysDoc.issuer_name = issuerName;
      writeFileAtomic(keysPath, JSON.stringify(keysDoc, null, 2) + "\n");
      log(`ok: updated issuer_name in ${PATHS.keys} (republish it)`);
    }
  } catch (e) {
    try {
      if (readFileSync(configPath, "utf8") !== prevConfigRaw) writeFileAtomic(configPath, prevConfigRaw);
      err(`INVALID: refresh aborted, nothing changed (${e.message})`);
    } catch (restoreError) {
      err(
        `INVALID: refresh failed (${e.message}) AND ROLLBACK FAILED for ${PATHS.config} (${restoreError.message}); restore it from version control`,
      );
    }
    return 1;
  }
  log(`ok: refreshed metadata only — signing keys and private key files untouched`);
  log(
    "next: to mint a new signing key run: innsigle keys rotate --role human [--onepassword|--local]",
  );
  return 0;
}

function buildReadme({ issuerId, keyId, keyUrl, localPrivRel }) {
  const custodyLine = localPrivRel
    ? `- **Private key:** local gitignored file \`${localPrivRel}\` (never commit \`.innsigle/keys/\`)`
    : `- **Private key:** 1Password only (see \`config.json\` → \`onepassword.private_key_ref\`)`;
  return `# Innsigle project state

This directory is owned by the Innsigle CLI. **Do not commit private keys.**

| Path | Purpose |
|------|---------|
| \`config.json\` | Issuer metadata, key fingerprint, custody ref (commit-safe) |
| \`public/\` | **Public** files to publish at site \`/.well-known/innsigle/\` |
| \`public/keys.json\` | Issuer document (public keys only) |
| \`public/claims/\` | Optional attestations after you sign content |
| \`keys/\` | Optional local private keys — **local only**, gitignored |
| \`provenance/\` | Transcript-derived session data (prompt counts, file paths) — **local only**, gitignored; publish only deliberately after review |
| \`AGENTS.md\` | Instructions for agents wiring this into a build |

## Custody

${custodyLine}
- **Public key / fingerprint:** \`config.json\` and \`public/keys.json\`
- **key_id:** \`${keyId}\`
- **issuer_id:** \`${issuerId}\`
- **Published key_url (after deploy):** \`${keyUrl}\`

## Publish contract

Innsigle does **not** know Quarto, Hugo, Next, GitHub Pages, etc.

Your build (or an agent) MUST copy:

\`\`\`text
.innsigle/public/  →  <site-root>/.well-known/innsigle/
\`\`\`

so that \`keys.json\` is served at:

\`\`\`text
https://<your-host>/.well-known/innsigle/keys.json
\`\`\`

That URL must match \`issuer.key_url\` in \`config.json\` (frozen into signed claims).

See **AGENTS.md** for a checklist agents can follow.
`;
}

function buildAgentsDoc({ issuerId, keyId, keyUrl }) {
  return `# Agent instructions: Innsigle publish + seal

You are wiring Innsigle into this repository. Innsigle stores all project state
under \`.innsigle/\` and does **not** detect or modify framework-specific publish
trees (\`static/\`, \`public/\`, \`docs/\`, \`_site/\`, etc.).

## Layout (source of truth)

\`\`\`text
.innsigle/
  config.json          # issuer id, key_id, key_url, op:// private key ref
  public/
    keys.json          # public issuer document
    claims/            # put *.attestation.json here when sealing pages
  provenance/          # transcript-derived L2 session data — stays local (gitignored)
  README.md
  AGENTS.md            # this file
\`\`\`

Private keys are **never** in the repo. Credentials come from 1Password via
\`config.json\` → \`onepassword.private_key_ref\`.

## Required build step

Before or as part of deploy, copy the public staging tree to the **site root**
well-known path (adjust only the left side if your tool needs a different
source path — the **destination path is fixed**):

\`\`\`bash
innsigle publish "$SITE_ROOT"
# equivalent: cp -a .innsigle/public/. "$SITE_ROOT/.well-known/innsigle/"
\`\`\`

Examples (illustrative only — pick what this repo uses):

| Tool | Typical SITE_ROOT / hook |
|------|---------------------------|
| Quarto | Copy into \`static/.well-known/innsigle/\` so render includes it, **or** post-copy into \`_site/.well-known/innsigle/\` |
| Hugo | \`static/.well-known/innsigle/\` |
| plain static | project \`public/\` or deploy rsync source |
| GitHub Pages (Actions) | step after build: copy into artifact root |

**Do not** invent alternate URL paths. Signed claims use:

- \`key_url\`: \`${keyUrl}\`
- site path: \`/.well-known/innsigle/keys.json\`

If the public host differs, update \`.innsigle/config.json\` \`issuer.key_url\`
**before** signing new claims (old seals keep their frozen URL).

## Seal a whole microsite (Helix pattern)

Set \`content_root\` + \`content_globs\` in config (init \`--content-root\`), then:

\`\`\`bash
innsigle seal --all --role build   # model-primary (default): runs hands-free in CI with INNSIGLE_BUILD_KEY
innsigle seal --all --role human   # only pages explicitly marked composition: mixed|human-authored
innsigle publish SITE_ROOT         # copies .innsigle/public → SITE_ROOT/.well-known/innsigle
innsigle verify --all              # CI gate
\`\`\`

Hugo: mount \`.innsigle/public\` at \`static/.well-known/innsigle\` and use
\`integrations/hugo/layouts/_partials/innsigle-colophon.html\`.

Hugo and Quarto templates show only seals the last check verified. Run
\`innsigle verify --all --write-results\` before every site build.

## Model-by-default and update hygiene

Innsigle assumes unmarked content is **\`model-primary\`** so introducing it adds
zero human friction:

- **Model-primary pages (default):** CI re-seals them automatically on push
  with the build key (\`innsigle seal --all --role build\`). Do **not** ask the
  operator for 1Password approval on model-generated edits unless they
  explicitly ask to capture local session provenance (\`--auto\`).
- **Keeping signed content honest when files change:**
  - If an agent edits a \`model-primary\` file, leave it \`model-primary\`; CI
    re-seals it automatically (or run \`innsigle seal --all --auto --role build\`
    when a build key is available to capture the editing model/harness from
    local transcripts).
  - If an agent edits a file marked \`composition: human-authored\`, it is no
    longer \`human-authored\` (FR-4a). Update its frontmatter \`composition:\` to
    \`mixed\` or \`model-primary\`, run \`innsigle provenance sync <file>\` to record
    the change, and note that the human seal (and any \`innsigle review\` mark)
    is now \`STALE\` for when the operator chooses to re-seal or review.
  - Existing valid claims on unchanged bytes (including richer \`--auto\`
    colophons) are preserved by \`innsigle seal --all\` unless \`--force\` is passed.
  - Deleting a file cleans up its orphan claim on the next \`innsigle seal --all\`;
    renaming with \`git mv\` preserves transcript provenance history.

## Seal one file

Finalize the **exact bytes** you will publish, then:

\`\`\`bash
innsigle seal path/to/page.html
# optional: --kind model-primary|human-authored|mixed
# or commit a default colophon at .innsigle/colo.json

innsigle verify path/to/page.html
# finds attestation + keys under .innsigle/ (or public/.well-known/)
\`\`\`

Colophons MAY carry the optional \`human_input\` measure (integer percent,
method hi1, declared from the operator's session journal — proposed
automatically by \`innsigle seal <file> --auto\`). NEVER edit its component
counts to reach a target percent: the CLI recomputes the headline from the
counts and refuses mismatches (exit 5). No journal evidence → omit the object
entirely. Shape reference: \`innsigle colo example --kind model-primary --human-input\`.

Issuer metadata and the private key ref come from \`.innsigle/config.json\` +
1Password. Attestation lands in \`.innsigle/public/claims/\` — include that tree
in the publish copy step.

## 1Password bridging (env)

- \`INNSIGLE_OP_BIN\` may contain arguments, e.g. \`INNSIGLE_OP_BIN="mac op"\`
  to bridge to the host CLI from a VM (OrbStack).
- \`OP_ACCOUNT=<account>\` (or \`innsigle seal --op-account <account>\`) selects
  the 1Password account; it is passed as \`--account\` to \`op read\`.

## Identity (this repo)

- issuer_id: \`${issuerId}\`
- key_id: \`${keyId}\`
- key_url: \`${keyUrl}\`

## Non-goals for agents

- Do not commit PEM private keys or \`op\` session tokens.
- Do not re-run \`innsigle init\` unless the operator asked (creates a new key).
- Do not rewrite Innsigle crypto or move keys outside \`.innsigle/\` + 1Password.
`;
}

/** Collect every occurrence of a repeatable flag, in order. */
function argAll(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]);
  }
  return out;
}

function arg(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}
