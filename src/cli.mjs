#!/usr/bin/env bun
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  b64url,
  b64urlDecode,
  checkKeyStatus,
  generateEd25519,
  keyIdFromPublicKey,
  publicKeyFromPrivatePem,
  sha256Hex,
  signPayload,
  verifyPayload,
} from "./crypto.mjs";
import { jcs } from "./canonical.mjs";
import { loadConfig, loadProject, PATHS } from "./config.mjs";
import { runInit } from "./init.mjs";
import { runKeys } from "./keys-cli.mjs";
import { readPrivateKeyPem } from "./onepassword.mjs";
import { runSeal, runPublish, resolveVerifyPaths } from "./seal.mjs";
import { runEndorse } from "./endorse.mjs";
import { runDoctor } from "./doctor.mjs";
import { runStatus, runVerifyAll } from "./status.mjs";
import { loadEndorsements, makeRoles, reviewStateOf, runReview } from "./review.mjs";
import { runDerive, runVerifyDerived } from "./derive.mjs";
import { checkTrustPath, isHttpUrl, loadRemoteVerifyInputs } from "./verify-remote.mjs";
import {
  loadJournal,
  mergeJournals,
  buildProvenance,
  proposeColo,
  cmdProvenanceImport,
  runProvenanceSync,
  validateHumanInput,
} from "./provenance/index.mjs";
import { PLAIN_TYPE } from "./profile.mjs";
import { attachEvidence, checkEvidence, evidenceLines } from "./evidence.mjs";
import { runProfile } from "./profile-cli.mjs";

const EXIT = { ok: 0, usage: 1, badSig: 2, contentMismatch: 3, badKey: 4, badSchema: 5 };

/** Version of the running CLI, so callers can pin without a wrapper script. */
function packageVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(join(here, "../package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

function usage(msg) {
  if (msg) console.error(msg);
  console.error(`innsigle — content origin seal (CONTRACT-001)

Common (uses .innsigle/ + local key or 1Password + optional ~/.config/innsigle/config.json):
  innsigle init (--local | --onepassword) [--build-key] --site-url https://example.com
                                       # choose custody: gitignored file or 1Password
  innsigle init --build-key            # enroll a CI build key in an initialized repo
  innsigle init --force [--issuer-name <name>] [--site-url <url>]   # metadata only, keys kept
  innsigle seal <content-file> [--kind model-primary|human-authored|mixed]
                [--force] [--debug-claim] [--op-account <account>]
  innsigle seal <file> --auto [--yes] [--save-colo] [--provenance-uri <uri>] [--harness auto|claude-code|antigravity|codex|cursor|gemini|opencode]
                                       # colophon proposed from agent transcripts
  innsigle seal --stale                # re-seal claims whose content drifted
  innsigle seal --all [--role human|build] [--auto]  # default: model-primary (build); explicit mixed/human (human)
  innsigle endorse --subject-key-id <id> [--subject-key-url <url>] [--subject-issuer-id <id>]
  innsigle review <file> | --all | --stale   # human key signs "a human read this" (ADR-005)
                [--scope full|<id,id>] [--expires 90d] [--reviewer-name N | --anonymous] [--yes]
  innsigle derive --tree <built-dir> --from <src>… --output <path>…   # build key; embeds the human review
  innsigle verify --derived <built-dir> [--source-root <repo>] [--cover <glob>]
  innsigle verify --all --require-review     # CI gate: every claim needs a valid human review (exit 6)
  innsigle status --reviews            # add REVIEWED | UNREVIEWED | REVIEW-STALE | REVIEW-EXPIRED
  innsigle publish [site-dir]          # copy .innsigle/public → site/.well-known/innsigle
  innsigle status                      # VALID | STALE | ORPHAN | UNSEALED per claim
  innsigle verify <content-file|https://…> [--pin <key_id>]… [--provenance <l2.json>] [--evidence <ledger.json>]
  innsigle keys add|rotate|revoke|card …     # key lifecycle and social issuer card
  innsigle init (--local | --onepassword) --hugo   # also scaffold the Hugo integration
  innsigle doctor [--hugo] [site-dir]  # check config, keys, claims (and Hugo wiring)
  innsigle --version                   # pin without a wrapper script
  innsigle verify --all                # CI gate: nonzero if anything not VALID

Low-level:
  innsigle keygen --out-dir <dir>
  innsigle keys template --issuer-id <id> --issuer-name <name> --public-key <b64url> --key-id <id> [--out file]
  innsigle claim build --content <file> [--uri <uri>] --colo <colo.json> [issuer flags…] [--out file]
                       [--evidence <ledger.json>] [--evidence-uri <uri>]
  innsigle sign --claim <file> [--key <private.pem>] [--op-account <account>] [--out file]
  innsigle verify --attestation <file|url> --content <file|url> [--keys <file|url> | --fetch-keys]
  innsigle seal <file> --evidence <ledger.json> [--evidence-uri <uri>]
  innsigle verify <file> --evidence <ledger.json>   # also check the signed evidence ledger
  innsigle colo example --kind model-primary|human-authored|mixed [--human-input]
                                       # --human-input: include a valid example of the optional
                                       # declared human_input measure (method hi1, CONTRACT-001 v1.1)
  innsigle provenance build|propose-colo …
  innsigle provenance import claude-code|antigravity|codex|cursor|gemini|opencode <transcript> [--out journal.jsonl]
  innsigle provenance sync <content-file> [--harness auto|claude-code|antigravity|codex|cursor|gemini|opencode] [--transcript-dir <dir>] [--out <l2.json>]
  innsigle profile init --id <slug> --name <name> [--out-dir DIR]
  innsigle profile add --title <title> --kind mixed|human-authored|model-primary [--url URL] [--model NAME]
  innsigle profile render|footer|bio|validate|claim …

  profile  maker page + plain (unsigned) seals; no keys required
  seal     claim+sign in one step; attestation → .innsigle/public/claims/
  verify   short form finds att + keys from .innsigle/ (or public/.well-known/)
           both print human_input=NN% (declared, method hi1) when the colophon
           carries the optional human-input measure; seal refuses a measure
           whose percent does not recompute from its own recorded counts
  init     house key in a local file or 1Password; repo state under .innsigle/ only
`);
  process.exit(EXIT.usage);
}

function arg(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

/** Prefer --colo; accept --bill as transitional alias. */
function argColoPath(args) {
  return arg(args, "--colo") ?? arg(args, "--bill");
}

function requireArg(args, name) {
  const v = arg(args, name);
  if (!v) usage(`missing ${name}`);
  return v;
}

function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function writeOut(path, data) {
  const s = data.endsWith("\n") ? data : data + "\n";
  if (path) writeFileSync(path, s);
  else process.stdout.write(s);
}

function cmdKeygen(args) {
  const outDir = requireArg(args, "--out-dir");
  mkdirSync(outDir, { recursive: true });
  const { publicKeyRaw, privateKeyPem, publicKeyPem, keyId } = generateEd25519();
  const privPath = join(outDir, "ed25519.priv.pem");
  writeFileSync(privPath, privateKeyPem);
  try {
    chmodSync(privPath, 0o600);
  } catch {
    /* ignore */
  }
  writeFileSync(join(outDir, "ed25519.pub.pem"), publicKeyPem);
  writeFileSync(join(outDir, "ed25519.pub.raw.b64url"), b64url(publicKeyRaw) + "\n");
  writeFileSync(join(outDir, "key-id.txt"), keyId + "\n");
  console.error(`key_id=${keyId}`);
  console.error(`private=${privPath}`);
}

/** ADR-003: absolute key_url for signed claims (https production; http/file test). */
function assertAbsoluteKeyUrl(keyUrl) {
  let u;
  try {
    u = new URL(keyUrl);
  } catch {
    console.error("INVALID: key_url must be absolute URL (ADR-003)");
    process.exit(EXIT.badSchema);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "file:") {
    console.error("INVALID: key_url scheme must be https (or http/file for tests)");
    process.exit(EXIT.badSchema);
  }
  if (!u.protocol || (!u.host && u.protocol !== "file:")) {
    console.error("INVALID: key_url incomplete");
    process.exit(EXIT.badSchema);
  }
  return keyUrl;
}

function cmdKeysTemplate(args) {
  const doc = {
    innsigle_issuer: "1",
    issuer_id: requireArg(args, "--issuer-id"),
    issuer_name: requireArg(args, "--issuer-name"),
    keys: [
      {
        key_id: requireArg(args, "--key-id"),
        alg: "ed25519",
        public_key: requireArg(args, "--public-key"),
        created_at: nowIso(),
        revoked_at: null,
      },
    ],
    endorsements: [],
  };
  writeOut(arg(args, "--out"), JSON.stringify(doc, null, 2));
}

function repoConfig() {
  return loadConfig();
}

function cmdClaimBuild(args) {
  const contentPath = requireArg(args, "--content");
  const coloPath = argColoPath(args);
  if (!coloPath) usage("missing --colo <colo.json>");
  if (!existsSync(contentPath) || !existsSync(coloPath)) usage("content or colo file missing");
  const colophon = JSON.parse(readFileSync(coloPath, "utf8"));
  if (!colophon.composition || !Array.isArray(colophon.ingredients)) {
    console.error("INVALID: colophon schema");
    process.exit(EXIT.badSchema);
  }
  // CONTRACT-001 v1.1: a declared human_input must be arithmetically honest.
  if (colophon.human_input !== undefined) {
    try {
      validateHumanInput(colophon.human_input);
    } catch (e) {
      console.error(`INVALID: colophon ${e.message}`);
      process.exit(EXIT.badSchema);
    }
  }
  colophon.schema_version = "1";
  try {
    attachEvidence(colophon, {
      path: arg(args, "--evidence"),
      uri: arg(args, "--evidence-uri"),
      contentDigest: sha256Hex(readFileSync(contentPath)),
    });
  } catch (e) {
    console.error(`INVALID: ${e.message}`);
    process.exit(EXIT.badSchema);
  }
  const uri = arg(args, "--uri");
  const cfg = repoConfig();
  const issuerId = arg(args, "--issuer-id") || cfg?.issuer?.id;
  const issuerName = arg(args, "--issuer-name") || cfg?.issuer?.name;
  const keyId = arg(args, "--key-id") || cfg?.issuer?.key_id;
  const keyUrlRaw = arg(args, "--key-url") || cfg?.issuer?.key_url;
  if (!issuerId || !issuerName || !keyId || !keyUrlRaw) {
    usage(
      "missing issuer fields (pass flags or run innsigle init; prefer: innsigle seal <file>)",
    );
  }
  const keyUrl = assertAbsoluteKeyUrl(keyUrlRaw);
  const payload = {
    innsigle: "1",
    type: "https://innsigle.dev/claim/colophon/v1",
    issued_at: nowIso(),
    issuer: {
      id: issuerId,
      name: issuerName,
      key_id: keyId,
      key_url: keyUrl,
    },
    subjects: [
      {
        ...(uri ? { uri } : {}),
        digest: { alg: "sha256", value: sha256Hex(readFileSync(contentPath)) },
      },
    ],
    colophon,
  };
  writeOut(arg(args, "--out"), JSON.stringify(payload, null, 2));
}

function loadSigningKeyPem(args) {
  const keyPath = arg(args, "--key");
  if (keyPath) return readFileSync(keyPath, "utf8");
  const account = arg(args, "--op-account");
  const ref = arg(args, "--op-ref");
  if (ref) {
    try {
      return readPrivateKeyPem(ref, { account });
    } catch (e) {
      console.error(`INVALID: ${e.message}`);
      process.exit(EXIT.usage);
    }
  }
  const cfg = repoConfig();
  const cfgRef = cfg?.onepassword?.private_key_ref;
  if (cfgRef) {
    try {
      return readPrivateKeyPem(cfgRef, { account });
    } catch (e) {
      console.error(`INVALID: ${e.message}`);
      process.exit(EXIT.usage);
    }
  }
  usage("missing --key (or innsigle init --local / --onepassword / --op-ref)");
}

function cmdSign(args) {
  const payload = JSON.parse(readFileSync(requireArg(args, "--claim"), "utf8"));
  if (!payload?.issuer?.key_url) {
    console.error("INVALID: claim missing issuer.key_url (ADR-003)");
    process.exit(EXIT.badSchema);
  }
  assertAbsoluteKeyUrl(payload.issuer.key_url);
  const privateKeyPem = loadSigningKeyPem(args);
  try {
    const derived = publicKeyFromPrivatePem(privateKeyPem).keyId;
    if (payload.issuer.key_id && derived !== payload.issuer.key_id) {
      console.error(
        `INVALID: signing key (${derived}) does not match claim issuer.key_id (${payload.issuer.key_id})`,
      );
      process.exit(EXIT.badKey);
    }
  } catch (e) {
    console.error(`INVALID: unreadable private key (${e.message})`);
    process.exit(EXIT.badKey);
  }
  const sig = signPayload(payload, privateKeyPem);
  const attestation = {
    payload,
    payload_encoding: "json",
    signatures: [
      {
        key_id: payload.issuer.key_id,
        alg: "ed25519",
        sig: b64url(sig),
        signed_at: nowIso(),
      },
    ],
  };
  writeOut(arg(args, "--out"), JSON.stringify(attestation, null, 2));
}

async function cmdVerify(args) {
  // Repo form: innsigle verify --all (CI gate over .innsigle/public/claims/)
  if (args.includes("--all")) {
    process.exit(runVerifyAll(args, {}));
  }
  // Built-tree form (ADR-005): innsigle verify --derived <dir>
  if (args.includes("--derived")) {
    process.exit(runVerifyDerived(args, {}));
  }

  const contentFlag = arg(args, "--content");
  const attFlag = arg(args, "--attestation");
  const keysFlag = arg(args, "--keys");
  const fetchKeys = args.includes("--fetch-keys");
  const firstPositional = (() => {
    const valueFlags = new Set([
      "--attestation",
      "--content",
      "--keys",
      "--evidence",
      "--provenance",
      "--pin",
      "--max-depth",
      "--endorsements-dir",
    ]);
    for (let i = 0; i < args.length; i++) {
      if (args[i].startsWith("-")) {
        if (valueFlags.has(args[i])) i++;
        continue;
      }
      return args[i];
    }
    return undefined;
  })();

  const remoteMode =
    isHttpUrl(firstPositional) ||
    isHttpUrl(contentFlag) ||
    isHttpUrl(attFlag) ||
    isHttpUrl(keysFlag) ||
    fetchKeys;

  let attestation;
  let keys;
  let contentBytes;
  let embeddedSourceSeal = false;

  if (remoteMode) {
    try {
      const loaded = await loadRemoteVerifyInputs({
        contentArg: contentFlag || firstPositional,
        attArg: attFlag,
        keysArg: keysFlag,
        fetchKeys,
      });
      attestation = loaded.attestation;
      keys = loaded.keysDoc;
      contentBytes = loaded.contentBytes;
      embeddedSourceSeal = Boolean(loaded.embeddedSourceSeal);
    } catch (e) {
      console.error(`INVALID: ${e.message}`);
      process.exit(EXIT.usage);
    }
  } else {
    // Short form: innsigle verify <content>
    // Long form: --attestation --content --keys
    const hasLong = Boolean(attFlag || contentFlag || keysFlag);
    let contentPath;
    let attPath;
    let keysPath;

    if (!hasLong && firstPositional) {
      const resolved = resolveVerifyPaths(args);
      contentPath = resolved.content;
      attPath = resolved.att;
      keysPath = resolved.keys;
      if (!contentPath || !attPath || !keysPath) {
        console.error(
          "INVALID: could not resolve attestation/keys for short verify (need .innsigle/ or --attestation/--keys)",
        );
        if (contentPath) console.error(`content=${contentPath}`);
        if (attPath) console.error(`attestation=${attPath}`);
        if (keysPath) console.error(`keys=${keysPath}`);
        process.exit(EXIT.usage);
      }
    } else if (!attFlag && firstPositional) {
      const resolved = resolveVerifyPaths(args);
      contentPath = contentFlag || resolved.content;
      attPath = attFlag || resolved.att;
      keysPath = keysFlag || resolved.keys;
    } else {
      contentPath = requireArg(args, "--content");
      attPath = requireArg(args, "--attestation");
      keysPath = requireArg(args, "--keys");
    }

    if (!contentPath || !attPath || !keysPath) {
      usage("verify <content|https://…>   or   verify --attestation … --content … --keys …");
    }

    try {
      attestation = JSON.parse(readFileSync(attPath, "utf8"));
      keys = JSON.parse(readFileSync(keysPath, "utf8"));
      contentBytes = readFileSync(contentPath);
    } catch {
      console.error("INVALID: schema/parse");
      process.exit(EXIT.badSchema);
    }
  }

  const payload = attestation.payload;
  if (
    payload?.type === PLAIN_TYPE ||
    attestation?.type === PLAIN_TYPE ||
    payload?.innsigle_profile ||
    attestation?.innsigle_profile
  ) {
    console.error(
      "INVALID: plain seal / maker profile is an unsigned declaration; not a signed attestation",
    );
    process.exit(EXIT.badSchema);
  }
  if (!payload?.innsigle || !attestation.signatures?.length) {
    console.error("INVALID: schema");
    process.exit(EXIT.badSchema);
  }
  if (payload.type && payload.type !== "https://innsigle.dev/claim/colophon/v1") {
    console.error(`INVALID: unexpected claim type ${payload.type}`);
    process.exit(EXIT.badSchema);
  }
  if (!payload.issuer?.key_url) {
    console.error("INVALID: missing issuer.key_url in signed payload");
    process.exit(EXIT.badSchema);
  }
  try {
    assertAbsoluteKeyUrl(payload.issuer.key_url);
  } catch {
    /* assertAbsoluteKeyUrl already exits */
  }
  if (!keys.keys && !keys.innsigle_issuer && !keys.innsigle_keys) {
    console.error("INVALID: issuer document schema");
    process.exit(EXIT.badSchema);
  }
  const sigBlock = attestation.signatures[0];
  if (sigBlock.alg && sigBlock.alg !== "ed25519") {
    console.error(`INVALID: unsupported signature alg ${sigBlock.alg}`);
    process.exit(EXIT.badSchema);
  }
  if (payload.issuer.key_id && sigBlock.key_id !== payload.issuer.key_id) {
    console.error("INVALID: key_mismatch (signature key_id differs from payload.issuer.key_id)");
    process.exit(EXIT.badSchema);
  }
  const key = keys.keys?.find((k) => k.key_id === sigBlock.key_id);
  if (!key) {
    console.error("INVALID: unknown_key");
    process.exit(EXIT.badKey);
  }
  const keyStatus = checkKeyStatus(key, payload.issued_at);
  if (!keyStatus.ok) {
    console.error(`INVALID: ${keyStatus.reason}`);
    process.exit(EXIT.badKey);
  }
  if (payload.colophon?.human_input !== undefined) {
    try {
      validateHumanInput(payload.colophon.human_input);
    } catch (e) {
      console.error(`INVALID: colophon ${e.message}`);
      process.exit(EXIT.badSchema);
    }
  }
  const pubRaw = b64urlDecode(key.public_key || "");
  if (pubRaw.length !== 32) {
    console.error("INVALID: bad_key (public_key must be 32 raw Ed25519 bytes)");
    process.exit(EXIT.badKey);
  }
  if (keyIdFromPublicKey(pubRaw) !== sigBlock.key_id) {
    console.error("INVALID: key_fingerprint_mismatch (issuer key_id is not the fingerprint of the listed public key)");
    process.exit(EXIT.badKey);
  }
  const contentHash = sha256Hex(contentBytes);
  const subject = payload.subjects?.[0];
  if (!subject?.digest?.value || subject.digest.value !== contentHash) {
    console.error("INVALID: content_mismatch");
    if (embeddedSourceSeal) {
      const uri = subject?.uri ? ` (subject uri ${JSON.stringify(subject.uri)})` : "";
      console.error(`note: the seal embedded in this page covers the source file, not this HTML${uri}`);
      console.error("verify the source file: innsigle verify --attestation <file> --content <source> --keys <file>");
    }
    console.error(`composition=${payload.colophon?.composition ?? "?"}`);
    process.exit(EXIT.contentMismatch);
  }
  let ok = false;
  try {
    ok = verifyPayload(payload, b64urlDecode(sigBlock.sig || ""), pubRaw);
  } catch {
    ok = false;
  }
  if (!ok) {
    console.error("INVALID: bad_signature");
    process.exit(EXIT.badSig);
  }
  const evidence = payload.colophon?.evidence;
  const evidencePath = arg(args, "--evidence");
  if (args.includes("--evidence")) {
    if (!evidencePath || !evidence) {
      console.error(`INVALID: ${evidence ? "--evidence needs a ledger file" : "the claim carries no evidence"}`);
      process.exit(EXIT.badSchema);
    }
    try {
      checkEvidence(evidence, evidencePath, subject.digest.value);
    } catch (e) {
      console.error("INVALID: evidence_mismatch");
      console.error(e.message);
      process.exit(EXIT.contentMismatch);
    }
  }
  const provRef = payload.colophon?.provenance;
  const provPath = arg(args, "--provenance");
  if (args.includes("--provenance")) {
    if (!provPath || !provRef?.digest?.value) {
      console.error(`INVALID: ${provRef ? "--provenance needs an L2 JSON file" : "the claim carries no provenance pointer"}`);
      process.exit(EXIT.badSchema);
    }
    let rawProv;
    let parsedProv;
    try {
      rawProv = readFileSync(provPath);
      parsedProv = JSON.parse(rawProv.toString("utf8"));
    } catch {
      console.error(`INVALID: cannot read provenance file ${provPath}`);
      process.exit(EXIT.badSchema);
    }
    const rawHex = sha256Hex(rawProv);
    const jcsHex = sha256Hex(jcs(parsedProv));
    if (provRef.digest.value !== rawHex && provRef.digest.value !== jcsHex) {
      console.error("INVALID: provenance_mismatch (digest differs from signed colophon.provenance.digest)");
      process.exit(EXIT.contentMismatch);
    }
  }

  console.log("VALID");
  if (keyStatus.note) console.log(`key_note=${keyStatus.note}`);
  console.log(`issuer=${payload.issuer.id}`);
  console.log(`key_url=${payload.issuer.key_url}`);
  console.log(`composition=${payload.colophon.composition}`);
  if (payload.colophon.human_input) {
    console.log(
      `human_input=${payload.colophon.human_input.percent}% (declared, method ${payload.colophon.human_input.method})`,
    );
  }
  if (evidence) for (const line of evidenceLines(evidence, Boolean(evidencePath))) console.log(line);
  if (provPath) console.log(`provenance=checked (${provRef.digest.alg}:${provRef.digest.value.slice(0, 12)}…)`);
  console.log(`key_id=${sigBlock.key_id}`);

  if (Array.isArray(attestation.reviews) && attestation.reviews.length) {
    const project = loadProject();
    const endoDirs = [];
    if (project) endoDirs.push(join(project.repoRoot, PATHS.public, "endorsements"));
    const extraEndoDir = arg(args, "--endorsements-dir");
    if (extraEndoDir) endoDirs.push(extraEndoDir);
    const roles = makeRoles({
      config: project?.config,
      keysDoc: keys,
      endorsements: loadEndorsements(endoDirs),
    });
    const st = reviewStateOf(attestation, {
      contentDigest: subject.digest.value,
      keysDoc: keys,
      roles,
      now: Date.now(),
    });
    const who = st.best?.review?.reviewer?.name || st.best?.key_id || "";
    console.log(
      `review=${st.state}${st.reason ? `(${st.reason})` : ""}${who ? ` by ${who}` : ""}`,
    );
  }

  const pins = multiArg(args, "--pin");
  if (pins.length) {
    const project = loadProject();
    const endoDirs = [];
    if (project) endoDirs.push(join(project.repoRoot, PATHS.public, "endorsements"));
    const extraEndoDir = arg(args, "--endorsements-dir");
    if (extraEndoDir) endoDirs.push(extraEndoDir);
    const maxDepthRaw = arg(args, "--max-depth");
    const maxDepth = maxDepthRaw ? Number.parseInt(maxDepthRaw, 10) : 3;
    const trust = await checkTrustPath({
      targetKeyId: sigBlock.key_id,
      targetKeyUrl: payload.issuer.key_url,
      pins,
      maxDepth: Number.isFinite(maxDepth) && maxDepth >= 0 ? maxDepth : 3,
      keysDocs: [keys],
      localEndorsementDirs: endoDirs,
      allowRemote: remoteMode,
    });
    console.log(
      `trust=${trust.mode}${trust.path.length ? ` (${trust.path.join(" -> ")})` : ""}`,
    );
    if (!trust.recognized) {
      console.error("INVALID: issuer key not recognized by --pin set");
      process.exit(EXIT.badKey);
    }
  }
  process.exit(EXIT.ok);
}

function multiArg(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) out.push(args[++i]);
  }
  return out;
}

function cmdProvenanceBuild(args) {
  const journalPaths = multiArg(args, "--journal");
  if (!journalPaths.length) usage("missing --journal <jsonl>");
  const artifacts = multiArg(args, "--artifact");
  const generatedAt = requireArg(args, "--generated-at");
  const out = arg(args, "--out");
  const sessionId = arg(args, "--session-id");
  const cwd = arg(args, "--cwd") || process.cwd();
  try {
    const lists = journalPaths.map((p) => loadJournal(p));
    const events = lists.length === 1 ? lists[0] : mergeJournals(lists);
    const l2 = buildProvenance(events, {
      generatedAt,
      sessionId,
      artifactPaths: artifacts.length ? artifacts : undefined,
      cwd,
      generator: {
        name: "innsigle-provenance",
        version: packageVersion(),
        uri: null,
      },
      harness: { name: arg(args, "--harness") || "cli", version: null },
    });
    const body = JSON.stringify(l2, null, 2) + "\n";
    writeOut(out, body);
    if (out) {
      console.error(`sha256=${sha256Hex(body)}`);
    }
  } catch (e) {
    console.error(`INVALID: ${e.message}`);
    process.exit(EXIT.badSchema);
  }
}

function cmdProvenanceProposeColo(args) {
  const provPath = requireArg(args, "--provenance");
  if (!existsSync(provPath)) usage("provenance file missing");
  const out = arg(args, "--out");
  const force = args.includes("--force-composition");
  const notes = arg(args, "--notes");
  const uri = arg(args, "--uri");
  try {
    const raw = readFileSync(provPath);
    const l2 = JSON.parse(raw.toString("utf8"));
    const digestHex = sha256Hex(raw);
    const colo = proposeColo(l2, {
      provenanceDigestHex: digestHex,
      provenanceUri: uri || null,
      forceComposition: force,
      notes: notes || null,
      composition: arg(args, "--composition") || undefined,
    });
    writeOut(out, JSON.stringify(colo, null, 2) + "\n");
  } catch (e) {
    console.error(`INVALID: ${e.message}`);
    process.exit(EXIT.badSchema);
  }
}

function cmdColoExample(args) {
  const kind = requireArg(args, "--kind");
  const colos = {
    "model-primary": {
      schema_version: "1",
      composition: "model-primary",
      ingredients: [
        { kind: "model", name: "Claude", role: "draft" },
        { kind: "tool", name: "sloptimizer", role: "rewrite" },
        { kind: "human", name: "operator", role: "structure-edit" },
      ],
      notes: null,
    },
    "human-authored": {
      schema_version: "1",
      composition: "human-authored",
      ingredients: [{ kind: "human", name: "operator", role: "author" }],
      notes: null,
    },
    mixed: {
      schema_version: "1",
      composition: "mixed",
      ingredients: [
        { kind: "human", name: "operator", role: "outline" },
        { kind: "model", name: "Claude", role: "expand" },
        { kind: "human", name: "operator", role: "final-edit" },
      ],
      notes: null,
    },
  };
  if (!colos[kind]) usage("kind must be model-primary|human-authored|mixed");
  const colo = colos[kind];
  if (args.includes("--human-input")) {
    // Valid worked example (session-provenance.md "Human-input measure (hi1)"):
    // percent recomputes from the counts, so this seals as-is. Hand-authored
    // measures MUST keep that property — tooling refuses fudged arithmetic.
    colo.human_input = {
      method: "hi1",
      basis: "session-journal",
      percent: 48,
      weights: { direction: 25, contribution: 40, review: 35 },
      direction: { percent: 100, user_prompts: 3, model_write_bursts: 3 },
      contribution: {
        percent: 0,
        human_chars: 0,
        model_chars: 812,
        human_write_events: 0,
        coverage: "full",
      },
      review: { percent: 67, post_output_prompts: 2, review_events: 0 },
    };
  }
  writeOut(undefined, JSON.stringify(colo, null, 2));
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);

switch (cmd) {
  case "version":
  case "--version":
  case "-v": {
    process.stdout.write(`${packageVersion()}\n`);
    process.exit(0);
    break;
  }
  case "doctor": {
    const code = runDoctor(rest, {});
    process.exit(code);
    break;
  }
  case "init": {
    const code = runInit(rest, { nowIso });
    process.exit(code);
    break;
  }
  case "seal": {
    const code = runSeal(rest, { nowIso });
    process.exit(code);
    break;
  }
  case "publish": {
    const code = runPublish(rest, {});
    process.exit(code);
    break;
  }
  case "review": {
    const code = runReview(rest, { nowIso });
    process.exit(code);
    break;
  }
  case "derive": {
    const code = runDerive(rest, { nowIso });
    process.exit(code);
    break;
  }
  case "endorse": {
    const code = runEndorse(rest, { nowIso });
    process.exit(code);
    break;
  }
  case "keygen":
    cmdKeygen(rest);
    break;
  case "keys":
    process.exit(runKeys(rest, { nowIso }));
    break;
  case "claim":
    if (rest[0] !== "build") usage();
    cmdClaimBuild(rest.slice(1));
    break;
  case "sign":
    cmdSign(rest);
    break;
  case "verify":
    await cmdVerify(rest);
    break;
  case "status": {
    const code = runStatus(rest, {});
    process.exit(code);
    break;
  }
  case "colo":
  case "bill": // transitional alias
    if (rest[0] !== "example") usage();
    cmdColoExample(rest.slice(1));
    break;
  case "provenance":
    if (rest[0] === "build") cmdProvenanceBuild(rest.slice(1));
    else if (rest[0] === "propose-colo") cmdProvenanceProposeColo(rest.slice(1));
    else if (rest[0] === "import") process.exit(cmdProvenanceImport(rest.slice(1), {}));
    else if (rest[0] === "sync") process.exit(runProvenanceSync(rest.slice(1), { nowIso }));
    else usage("provenance build|propose-colo|import|sync");
    break;
  case "profile":
    process.exit(runProfile(rest, { nowIso }));
    break;
  default:
    usage();
}
