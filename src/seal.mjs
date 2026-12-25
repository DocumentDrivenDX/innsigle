import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { jcs } from "./canonical.mjs";
import { b64url, sha256Hex, signPayload } from "./crypto.mjs";
import {
  DIR_NAME,
  PATHS,
  attestationSlug,
  defaultAttestationPath,
  guessContentUri,
  legacyAttestationName,
  loadProject,
  slugOpts,
  validateConfig,
} from "./config.mjs";
import { proposeColo, syncProvenance, validateHumanInput } from "./provenance/index.mjs";
import { checkAttestation, collectStatus, fileDigest, filesMatchingGlobs, globToRegExp, groupBySlug } from "./status.mjs";
import { carryOver, confirmTTY } from "./review.mjs";
import { attachEvidence, evidenceLines } from "./evidence.mjs";
import { DOC_ID_PATTERN, docIdOf } from "./frontmatter.mjs";
import { COMPOSITIONS, kindFromFrontmatter } from "./site-pages.mjs";
import {
  issuerForKey,
  loadPrivateKeyForRole,
  roleForComposition,
  tryLoadPrivateKeyForRole,
} from "./keys.mjs";

const EXAMPLE_COLO = {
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

function arg(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

function positionalContent(args) {
  // first non-flag token
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-")) {
      if (
        a === "--colo" ||
        a === "--bill" ||
        a === "--kind" ||
        a === "--uri" ||
        a === "--out" ||
        a === "--key" ||
        a === "--op-ref" ||
        a === "--op-account" ||
        a === "--transcript-dir" ||
        a === "--harness" ||
        a === "--provenance-uri" ||
        a === "--evidence" ||
        a === "--evidence-uri"
      ) {
        i++; // skip value
      }
      continue;
    }
    return a;
  }
  return undefined;
}

/**
 * Resolve colophon object for seal (PLAN-001 A6).
 * Order: --colo file → <content-dir>/colo.json → .innsigle/colo.json →
 * --kind / user default_composition → model-primary
 */
function resolveColophon(args, project, contentPath) {
  const coloFile = arg(args, "--colo") ?? arg(args, "--bill");
  if (coloFile) {
    if (!existsSync(coloFile)) throw new Error(`colo file missing: ${coloFile}`);
    return JSON.parse(readFileSync(coloFile, "utf8"));
  }
  if (contentPath) {
    const sidecar = join(dirname(resolve(contentPath)), "colo.json");
    if (existsSync(sidecar)) {
      return JSON.parse(readFileSync(sidecar, "utf8"));
    }
  }
  if (project && existsSync(project.coloPath)) {
    return JSON.parse(readFileSync(project.coloPath, "utf8"));
  }
  const kind =
    arg(args, "--kind") ||
    project?.user?.default_composition ||
    project?.config?.default_composition ||
    "model-primary";
  if (!EXAMPLE_COLO[kind]) {
    throw new Error(`kind must be model-primary|human-authored|mixed (got ${kind})`);
  }
  return structuredClone(EXAMPLE_COLO[kind]);
}

/** The payload of the claim being replaced, if it can be read. */
function previousPayload(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8")).payload;
  } catch {
    return undefined;
  }
}

function loadPrivateKey(args, project, role = "human") {
  return loadPrivateKeyForRole(args, project, role).pem;
}

function issuerFromProject(project, err) {
  const issuer = project?.config?.issuer;
  if (!issuer) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword --site-url https://…");
    return null;
  }
  if (!issuer.id || !issuer.name || !issuer.key_id || !issuer.key_url) {
    err("INVALID: .innsigle/config.json issuer incomplete");
    return null;
  }
  return issuer;
}

function buildClaim({ issuer, uri, digestHex, colophon, nowIso }) {
  return {
    innsigle: "1",
    type: "https://innsigle.dev/claim/colophon/v1",
    issued_at: nowIso(),
    issuer: {
      id: issuer.id,
      name: issuer.name,
      key_id: issuer.key_id,
      key_url: issuer.key_url,
    },
    subjects: [
      {
        ...(uri ? { uri } : {}),
        digest: { alg: "sha256", value: digestHex },
      },
    ],
    colophon,
  };
}

function signAttestation(claim, privateKeyPem, nowIso) {
  const sig = signPayload(claim, privateKeyPem);
  return {
    payload: claim,
    payload_encoding: "json",
    signatures: [
      {
        key_id: claim.issuer.key_id,
        alg: "ed25519",
        sig: b64url(sig),
        signed_at: nowIso(),
      },
    ],
  };
}

/**
 * With `attestation_key.frontmatter` configured, every sealed file needs a
 * valid, unique id — otherwise the seal would silently fall back to the path
 * key and orphan on the next rename. Every file also needs a claim name of its
 * own. With `explicitOut` the default claim path is not used, so only an id
 * shared among content_globs counts. Returns a problem string or null.
 */
function claimNameProblem(project, abs, rel, bySlug, explicitOut = false) {
  const keyPath = project.config?.attestation_key?.frontmatter;
  const id = keyPath && docIdOf(abs, keyPath);
  if (keyPath) {
    if (!id) return `${rel}: no ${keyPath} in front matter (attestation_key is configured)`;
    if (!DOC_ID_PATTERN.test(id)) {
      return `${rel}: ${keyPath} ${JSON.stringify(id)} must match ${DOC_ID_PATTERN} (lowercase, [a-z0-9._-])`;
    }
  }
  if (!explicitOut) return slugClash(project, abs, rel, bySlug);
  if (!keyPath || !project.config.content_globs?.length) return null;
  const slug = attestationSlug(project.repoRoot, abs, slugOpts(project));
  const clash = othersNamed(project, abs, slug, bySlug).filter(
    (r) => inContentGlobs(project, r) && docIdOf(join(project.repoRoot, r), keyPath) === id,
  );
  return clash.length ? `${rel}: ${keyPath} ${JSON.stringify(id)} is also used by ${clash.join(", ")}` : null;
}

function othersNamed(project, abs, slug, bySlug) {
  const self = realpathSync(abs);
  return (bySlug.get(slug) || []).filter((r) => realpathSync(join(project.repoRoot, r)) !== self);
}

function inContentGlobs(project, rel) {
  const globs = project.config.content_globs;
  return !Array.isArray(globs) || !globs.length || globs.some((g) => globToRegExp(g).test(rel));
}

/**
 * Problem string when another document seals to the same claim name: one that
 * is project content, or whose current bytes the claim already there covers.
 * With `candidate`, `rel` is only a possible source of a claim: outside
 * content_globs it clashes only with a document sealed under the name.
 */
function slugClash(project, abs, rel, bySlug, candidate = false) {
  const slug = attestationSlug(project.repoRoot, abs, slugOpts(project));
  const others = othersNamed(project, abs, slug, bySlug);
  if (!others.length) return null;
  const stored = previousPayload(join(project.claimsDir, `${slug}.attestation.json`));
  const sealed = stored?.subjects?.[0]?.digest?.value;
  const contentCounts = !candidate || inContentGlobs(project, rel);
  const clash = others.filter(
    (r) => (contentCounts && inContentGlobs(project, r)) || fileDigest(join(project.repoRoot, r)) === sealed,
  );
  if (!clash.length) return null;
  return `${rel}: claim name ${slug} is also used by ${clash.join(", ")}; ${nameFix(project)}`;
}

function nameFix(project) {
  const keyPath = project.config?.attestation_key?.frontmatter;
  return keyPath ? `give each document its own ${keyPath}` : "rename one or configure attestation_key.frontmatter";
}

function loadKeysDoc(project) {
  return JSON.parse(readFileSync(project.keysPath, "utf8"));
}

/**
 * Write the attestation to a temp file in the same directory, self-verify
 * THAT file, then rename it over outPath only on success. On failure only the
 * temp file is removed — a pre-existing attestation at outPath always
 * survives a failed seal (F9).
 * @returns {{ ok: boolean, reason?: string }}
 */
function writeVerified({ outPath, attestation, project, contentBytes }) {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = join(
    dirname(outPath),
    `.${basename(outPath)}.tmp-${process.pid}-${Date.now()}`,
  );
  const cleanup = () => {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
  };
  // Merge, never overwrite: human reviews already in the file survive a
  // reseal (by any role). Edited content leaves them REVIEW-STALE by digest.
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(outPath, "utf8"));
  } catch {
    /* no previous file */
  }
  attestation = carryOver(prev, attestation);
  try {
    writeFileSync(tmpPath, JSON.stringify(attestation, null, 2) + "\n");
  } catch (e) {
    cleanup();
    return { ok: false, reason: `cannot write attestation: ${e.message}` };
  }
  let keysDoc;
  try {
    keysDoc = loadKeysDoc(project);
  } catch {
    cleanup();
    return { ok: false, reason: `cannot read ${PATHS.keys}` };
  }
  let check;
  try {
    const written = JSON.parse(readFileSync(tmpPath, "utf8"));
    check = checkAttestation({ attestation: written, keysDoc, contentBytes });
  } catch {
    check = { ok: false, reason: "unreadable written attestation" };
  }
  if (!check.ok) {
    cleanup();
    return check;
  }
  try {
    renameSync(tmpPath, outPath);
  } catch (e) {
    cleanup();
    return { ok: false, reason: `cannot replace attestation: ${e.message}` };
  }
  return { ok: true };
}

/**
 * innsigle seal --stale — re-seal every STALE claim, reusing each claim's
 * existing colophon and uri; reads the private key once (PLAN-001 A5).
 * @returns {number} exit code
 */
function runSealStale(args, deps) {
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const nowIso = deps.nowIso;

  const project = loadProject();
  if (!project?.config?.issuer) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword --site-url https://…");
    return 1;
  }
  const issuer = issuerFromProject(project, err);
  if (!issuer) return 5;

  const { entries, bySlug } = collectStatus(project);
  let failures = 0;
  // AMBIGUOUS claims (colliding slug/legacy keys, no digest match) are never
  // resealed: signing would risk asserting the wrong file's provenance and
  // deleting the correct claim (F1). Skip with a warning; resolve manually.
  // A shared claim name is reported whatever the state of the claim; STALE
  // claims are checked below, just before each one is written.
  for (const e of entries) {
    if (e.state === "STALE") continue;
    if (e.state === "AMBIGUOUS") {
      const cands = (e.candidates || []).join(", ");
      log(
        `warn: skipping AMBIGUOUS claim ${e.fname}: multiple candidate sources` +
          (cands ? ` (${cands})` : "") +
          " and none matches the claim digest — not resealing, not deleting",
      );
    }
    const sources = e.source ? [e.source] : e.candidates || bySlug.get(e.name) || [];
    const clash = sources
      .map((r) => slugClash(project, join(project.repoRoot, r), r, bySlug, !e.source))
      .find(Boolean);
    if (clash) {
      err(`INVALID: ${clash}`);
      failures++;
    }
  }
  const stale = entries.filter((e) => e.state === "STALE");
  if (!stale.length && !failures) {
    log("up to date: no stale claims");
    return 0;
  }

  for (const e of stale) {
    const srcAbs = join(project.repoRoot, e.source);
    const outPath = defaultAttestationPath(project.repoRoot, srcAbs, slugOpts(project));
    // A legacy-named claim moves to outPath, which may hold another document's claim.
    const holder = entries.find((x) => x.claimPath === outPath && x.source !== e.source);
    const clash =
      slugClash(project, srcAbs, e.source, bySlug) ||
      (holder &&
        `${e.source}: ${basename(outPath)} already holds the claim of ${holder.source || "another document"}; ${nameFix(project)}`);
    if (clash) {
      err(`INVALID: ${clash}`);
      failures++;
      continue;
    }
    const contentBytes = readFileSync(srcAbs);
    const old = e.attestation.payload;
    if (old.colophon?.evidence) {
      // The signed counts describe the old bytes; only a rebuilt ledger can replace them.
      log(`skip (evidence describes the old content; rebuild the ledger and seal with --evidence): ${e.source}`);
      continue;
    }
    const role = roleForComposition(old.colophon?.composition);
    let material;
    try {
      material = loadPrivateKeyForRole(args, project, role);
    } catch (ex) {
      err(`INVALID: reseal ${e.source}: ${ex.message}`);
      failures++;
      continue;
    }
    const claim = buildClaim({
      issuer: issuerForKey(project, material.keyId),
      uri: old.subjects?.[0]?.uri,
      digestHex: sha256Hex(contentBytes),
      colophon: old.colophon,
      nowIso,
    });
    const attestation = carryOver(e.attestation, signAttestation(claim, material.pem, nowIso));
    const res = writeVerified({ outPath, attestation, project, contentBytes });
    if (!res.ok) {
      err(`INVALID: reseal self-verify failed for ${e.source} (${res.reason})`);
      failures++;
      continue;
    }
    if (outPath !== e.claimPath && existsSync(e.claimPath)) {
      unlinkSync(e.claimPath); // migrate legacy-named claim to canonical slug
    }
    e.claimPath = outPath;
    log(`ok: resealed ${e.source}`);
    log(`attestation=${outPath}`);
  }
  return failures ? 2 : 0;
}

/**
 * innsigle seal --all — Helix microsite pattern: walk config.content_globs,
 * skip up-to-date claims, pick composition from frontmatter `generated: true`
 * → model-primary else mixed, remove ORPHAN claims. Reads the private key once.
 * @returns {number} exit code
 */
function runSealAll(args, deps) {
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const nowIso = deps.nowIso;
  const project = loadProject();
  if (!project?.config?.issuer) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword --site-url https://…");
    return 1;
  }
  const issuer = issuerFromProject(project, err);
  if (!issuer) return 5;

  // Validate before touching the filesystem: a config typo should be reported
  // as a config typo, not hidden behind "content_globs matched no files".
  const configProblems = validateConfig(project.config);
  if (configProblems.length) {
    for (const problem of configProblems) err(`INVALID: .innsigle/config.json: ${problem}`);
    return 5;
  }

  const globs = project.config.content_globs;
  if (!Array.isArray(globs) || !globs.length) {
    err("INVALID: seal --all needs content_globs in .innsigle/config.json");
    return 5;
  }

  const files = filesMatchingGlobs(project.repoRoot, globs);
  if (!files.length) {
    err("INVALID: content_globs matched no files");
    return 5;
  }
  const bySlug = groupBySlug(project);
  const nameProblems = files
    .map((rel) => claimNameProblem(project, join(project.repoRoot, rel), rel, bySlug))
    .filter(Boolean);
  if (nameProblems.length) {
    for (const problem of nameProblems) err(`INVALID: ${problem}`);
    return 5;
  }

  const roleFilter = arg(args, "--role"); // human | build | undefined (both)
  if (roleFilter && roleFilter !== "human" && roleFilter !== "build") {
    err("INVALID: --role must be human|build");
    return 5;
  }

  const human = tryLoadPrivateKeyForRole(args, project, "human");
  const build = tryLoadPrivateKeyForRole(args, project, "build");
  const humanKey = human.key;
  const buildKey = build.key;
  // Say once why a key is unavailable. Without this the per-file
  // "skip (… key missing)" lines below give the operator nothing to act on.
  for (const [role, slot] of [
    ["human", human],
    ["build", build],
  ]) {
    if (!slot.key && slot.error) log(`note: no ${role} key — ${slot.error.message}`);
  }
  if (roleFilter === "human" && !humanKey) {
    err(`INVALID: no human key${human.error ? `: ${human.error.message}` : ""}`);
    return 1;
  }
  if (roleFilter === "build" && !buildKey) {
    err(`INVALID: no build key${build.error ? `: ${build.error.message}` : ""}`);
    return 1;
  }

  const force = args.includes("--force");
  const auto = args.includes("--auto");
  const kindOverride = arg(args, "--kind");
  if (kindOverride && !EXAMPLE_COLO[kindOverride]) {
    err("INVALID: kind must be model-primary|human-authored|mixed");
    return 5;
  }
  const fmConfig = project.config.kind_from_frontmatter;
  const fromFm = fmConfig !== false;
  const fmField = fmConfig && typeof fmConfig === "object" ? fmConfig.field : undefined;
  // Unmarked content is assumed model-primary (handled automatically by the
  // build key in CI) unless a repo explicitly sets default_composition.
  const fallbackKind = project.config.default_composition || "model-primary";
  const keysDocForCheck = existsSync(project.keysPath) ? loadKeysDoc(project) : null;
  let sealed = 0;
  let skipped = 0;
  let failed = 0;
  let omitted = 0;

  for (const rel of files) {
    const abs = join(project.repoRoot, rel);
    const contentBytes = readFileSync(abs);
    const digestHex = sha256Hex(contentBytes);
    const outPath = defaultAttestationPath(project.repoRoot, abs, slugOpts(project));
    const sidecarPath = join(dirname(abs), "colo.json");
    let sidecarColo = null;
    if (existsSync(sidecarPath)) {
      try {
        sidecarColo = JSON.parse(readFileSync(sidecarPath, "utf8"));
      } catch (e) {
        err(`INVALID: ${rel}: cannot parse sidecar colo.json: ${e.message}`);
        return 5;
      }
    }
    let kind = kindOverride;
    if (!kind && sidecarColo?.composition) {
      kind = sidecarColo.composition;
    }
    if (!kind && fromFm) {
      kind = kindFromFrontmatter(contentBytes.toString("utf8"), {
        field: fmField,
        fallback: fallbackKind,
      });
      if (!kind) {
        err(
          `INVALID: ${rel}: frontmatter ${JSON.stringify(fmField)} must be ${COMPOSITIONS.join("|")}`,
        );
        return 5;
      }
    }
    if (!kind) kind = fallbackKind;
    const role = roleForComposition(kind);
    if (roleFilter && role !== roleFilter) {
      omitted++;
      continue;
    }
    const material = role === "build" ? buildKey : humanKey;
    if (!material) {
      log(`skip (${role} key missing): ${rel}`);
      omitted++;
      continue;
    }
    // A kind that is not one of the three legal compositions used to coerce
    // silently to `mixed`, mislabelling the seal. Fail like --kind does.
    if (!EXAMPLE_COLO[kind]) {
      err(
        `INVALID: ${rel}: composition ${JSON.stringify(kind)} must be model-primary|human-authored|mixed`,
      );
      return 5;
    }
    const previous = existsSync(outPath) ? previousPayload(outPath)?.colophon : undefined;
    if (previous?.evidence) {
      let sameContent = false;
      try {
        sameContent = JSON.parse(readFileSync(outPath, "utf8")).payload.subjects[0].digest.value === digestHex;
      } catch {
        /* treated as changed */
      }
      // A bulk run reads no ledger: it leaves such a claim as it is.
      log(`skip (claim carries evidence; seal this file with --evidence): ${rel}${sameContent ? "" : " (content changed, claim is stale)"}`);
      omitted++;
      continue;
    }
    // Preserve an existing VALID claim on identical bytes and matching
    // composition (unless --force) so CI build-key runs never overwrite a
    // richer --auto / session-provenance colophon over unchanged content.
    if (!force && existsSync(outPath)) {
      try {
        const prev = JSON.parse(readFileSync(outPath, "utf8"));
        if (
          prev?.payload?.subjects?.[0]?.digest?.value === digestHex &&
          prev?.payload?.colophon?.composition === kind &&
          (!sidecarColo || jcs(prev?.payload?.colophon ?? null) === jcs({ ...sidecarColo, schema_version: "1" })) &&
          (!keysDocForCheck || checkAttestation({ attestation: prev, keysDoc: keysDocForCheck, contentBytes }).ok)
        ) {
          skipped++;
          continue;
        }
      } catch {
        /* re-seal */
      }
    }
    // Resolve colophon without silently wiping custom ingredients/notes:
    // sidecar <content-dir>/colo.json → existing colophon of matching
    // composition → repo .innsigle/colo.json (matching composition) → default.
    let colophon;
    if (sidecarColo) {
      colophon = structuredClone(sidecarColo);
      if (kindOverride) colophon.composition = kindOverride;
      colophon.schema_version = "1";
    } else if (previous && previous.composition === kind && !kindOverride) {
      colophon = structuredClone(previous);
      colophon.schema_version = "1";
    } else if (existsSync(project.coloPath)) {
      let repoColo = null;
      try {
        repoColo = JSON.parse(readFileSync(project.coloPath, "utf8"));
      } catch {
        repoColo = null;
      }
      colophon =
        repoColo && repoColo.composition === kind
          ? { ...structuredClone(repoColo), schema_version: "1" }
          : structuredClone(EXAMPLE_COLO[kind]);
    } else {
      colophon = structuredClone(EXAMPLE_COLO[kind]);
    }
    if (!colophon.composition || !Array.isArray(colophon.ingredients)) {
      err(`INVALID: ${rel}: colophon schema invalid`);
      return 5;
    }
    if (colophon.human_input !== undefined) {
      try {
        validateHumanInput(colophon.human_input);
      } catch (e) {
        err(`INVALID: ${rel}: colophon ${e.message}`);
        return 5;
      }
    }
    if (auto) {
      try {
        const synced = syncProvenance({
          contentPath: abs,
          harness: arg(args, "--harness"),
          transcriptDir: arg(args, "--transcript-dir"),
          repoRoot: project.repoRoot,
          cwd: project.repoRoot,
          generatedAt: nowIso(),
        });
        const proposed = proposeColo(synced.l2);
        // FR-4a: never launder model-edited bytes as human-authored.
        if (kind === "human-authored" && proposed.composition !== "human-authored") {
          err(
            `INVALID: ${rel}: frontmatter declares human-authored, but agent transcripts touched it (${proposed.composition}); update composition honestly before sealing`,
          );
          failed++;
          continue;
        }
        colophon = proposed;
      } catch {
        // No local transcripts touched this file; fall back to default colophon.
      }
    }
    const uri = arg(args, "--uri") || guessContentUri(project.config, project.repoRoot, abs);
    const claimIssuer = issuerForKey(project, material.keyId);
    const claim = buildClaim({ issuer: claimIssuer, uri, digestHex, colophon, nowIso });
    const attestation = signAttestation(claim, material.pem, nowIso);
    const res = writeVerified({ outPath, attestation, project, contentBytes });
    if (!res.ok) {
      err(`INVALID: seal self-verify failed for ${rel} (${res.reason})`);
      failed++;
      continue;
    }
    log(`sealed (${kind}/${role}): ${rel}`);
    sealed++;
  }

  const { entries } = collectStatus(project);
  let removed = 0;
  for (const e of entries) {
    if (e.state !== "ORPHAN") continue;
    try {
      unlinkSync(e.claimPath);
      log(`removed orphan claim: ${e.fname}`);
      removed++;
    } catch {
      /* ignore */
    }
  }

  log(
    `innsigle-seal: ${sealed} sealed, ${skipped} up to date, ${failed} failed, ${removed} orphan claims removed, ${omitted} skipped`,
  );
  return failed ? 2 : 0;
}

/**
 * Copy .innsigle/public → <site>/.well-known/innsigle (Helix publish contract).
 * @returns {number}
 */
export function runPublish(args, deps = {}) {
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const project = loadProject();
  if (!project?.config) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword");
    return 1;
  }
  const destArg = args.find((a) => !a.startsWith("-")) || arg(args, "--to") || "site";
  const dest = resolve(project.repoRoot, destArg, ".well-known", "innsigle");
  const src = project.publicDir;
  if (!existsSync(src)) {
    err(`INVALID: missing ${PATHS.public}`);
    return 1;
  }
  mkdirSync(dest, { recursive: true });
  cpRecursive(src, dest);
  log(`ok: copied ${PATHS.public}/ → ${relative(project.repoRoot, dest)}/`);
  return 0;
}

function cpRecursive(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (name === ".gitkeep") continue;
    const from = join(src, name);
    const to = join(dest, name);
    const st = statSync(from);
    if (st.isDirectory()) cpRecursive(from, to);
    else copyFileSync(from, to);
  }
}

/**
 * innsigle seal <content> [--kind …] [--colo …] [--uri …] [--out att.json]
 *                [--force] [--debug-claim] [--op-account <acct>]
 * innsigle seal --stale
 *
 * Uses .innsigle/config.json + 1Password. Writes attestation under
 * .innsigle/public/claims/ by default; idempotent unless --force; verifies
 * its own output against .innsigle/public/keys.json before reporting ok.
 *
 * @returns {number} exit code
 */
export function runSeal(args, deps) {
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const nowIso = deps.nowIso;

  if (args.includes("--stale")) return runSealStale(args, deps);
  if (args.includes("--all")) return runSealAll(args, deps);

  const contentPath = positionalContent(args);
  if (!contentPath) {
    err("Usage: innsigle seal <content-file> [--kind model-primary|human-authored|mixed]");
    err("                              [--colo colo.json] [--uri https://…] [--out att.json]");
    err("                              [--force] [--debug-claim] [--op-account <acct>]");
    err("       innsigle seal <file> --auto [--yes] [--save-colo] [--provenance-uri <uri>] [--harness auto|claude-code|antigravity]");
    err("                                # propose colophon from agent transcripts (Claude Code / Antigravity)");
    err("       innsigle seal --stale   # re-seal drifted claims");
    err("       innsigle seal --all [--role human|build]  # content_globs; role picks the key");
    err("Requires .innsigle/config.json (innsigle init --onepassword). Key from 1Password.");
    return 1;
  }
  if (!existsSync(contentPath)) {
    err(`INVALID: content missing: ${contentPath}`);
    return 1;
  }

  const project = loadProject();
  if (!project?.config?.issuer) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword --site-url https://…");
    return 1;
  }
  const issuer = issuerFromProject(project, err);
  if (!issuer) return 5;

  const nameProblem = claimNameProblem(
    project,
    resolve(contentPath),
    relative(project.repoRoot, resolve(contentPath)).split("\\").join("/"),
    groupBySlug(project),
    Boolean(arg(args, "--out")),
  );
  if (nameProblem) {
    err(`INVALID: ${nameProblem}`);
    return 5;
  }

  const auto = args.includes("--auto");
  let colophon;
  let autoSync = null;
  if (auto) {
    // PLAN-001 B3: sync transcripts → L2 → proposed colophon (PROV-05 gate below).
    try {
      autoSync = syncProvenance({
        contentPath,
        harness: arg(args, "--harness"),
        transcriptDir: arg(args, "--transcript-dir"),
        repoRoot: project.repoRoot,
        generatedAt: nowIso(),
      });
    } catch (e) {
      err(`INVALID: ${e.message}`);
      return 5;
    }
    log(`provenance: ${autoSync.sessions.length} session(s) → ${autoSync.outPath}`);
    const provUri = arg(args, "--provenance-uri");
    try {
      // FR-4a laundering refusal lives in proposeColo and stays intact here.
      colophon = proposeColo(autoSync.l2, {
        provenanceUri: provUri || null,
        provenanceDigestHex: provUri ? autoSync.digestHex : undefined,
      });
    } catch (e) {
      err(`INVALID: ${e.message}`);
      return 5;
    }
    log("proposed colophon:");
    log(`  composition=${colophon.composition}`);
    for (const ing of colophon.ingredients) {
      log(`  ingredient=${ing.kind}:${ing.name} role=${ing.role}`);
    }
    log(`  user_prompts=${autoSync.l2.metrics.user_prompts}`);
    if (colophon.human_input) {
      log(`  human_input=${colophon.human_input.percent}% (method ${colophon.human_input.method})`);
    }
    if (args.includes("--save-colo")) {
      const sidecar = join(dirname(resolve(contentPath)), "colo.json");
      writeFileSync(sidecar, JSON.stringify(colophon, null, 2) + "\n");
      log(`saved colo=${sidecar} (review/edit, then re-run innsigle seal without --save-colo)`);
      return 0;
    }
  } else {
    try {
      colophon = resolveColophon(args, project, contentPath);
    } catch (e) {
      err(`INVALID: ${e.message}`);
      return 5;
    }
  }
  if (!colophon.composition || !Array.isArray(colophon.ingredients)) {
    err("INVALID: colophon schema");
    return 5;
  }
  // CONTRACT-001 v1.1: a declared human_input must be arithmetically honest.
  if (colophon.human_input !== undefined) {
    try {
      validateHumanInput(colophon.human_input);
    } catch (e) {
      err(`INVALID: colophon ${e.message}`);
      return 5;
    }
  }
  colophon.schema_version = "1";

  const uri =
    arg(args, "--uri") || guessContentUri(project.config, project.repoRoot, contentPath);

  const contentBytes = readFileSync(contentPath);
  const digestHex = sha256Hex(contentBytes);
  const outPath =
    arg(args, "--out") ||
    defaultAttestationPath(project.repoRoot, contentPath, slugOpts(project));
  const evidencePath = arg(args, "--evidence");
  if (args.includes("--evidence") && !evidencePath) {
    err("INVALID: --evidence needs a ledger file");
    return 5;
  }
  try {
    attachEvidence(colophon, { path: evidencePath, uri: arg(args, "--evidence-uri"), contentDigest: digestHex });
  } catch (e) {
    err(`INVALID: ${e.message}`);
    return 5;
  }

  // Idempotence (PLAN-001 A2): no-op only when the existing attestation covers
  // identical bytes AND carries the same colophon we are about to sign (F5) —
  // an edited colophon (e.g. the --save-colo review flow) must land.
  if (!args.includes("--force") && existsSync(outPath)) {
    try {
      const prev = JSON.parse(readFileSync(outPath, "utf8"));
      if (
        prev?.payload?.subjects?.[0]?.digest?.value === digestHex &&
        jcs(prev.payload.colophon ?? null) === jcs(colophon)
      ) {
        log(`up to date: ${outPath}`);
        return 0;
      }
    } catch {
      /* unreadable previous attestation — fall through and re-seal */
    }
  }

  // PROV-05: review precedes sign — --auto requires confirmation or --yes.
  if (auto && !args.includes("--yes")) {
    if (!process.stdin.isTTY) {
      err("not sealed: --auto needs confirmation (PROV-05).");
      err("re-run with --yes to accept the proposed colophon, or --save-colo to write it for review");
      return 1;
    }
    const confirm = deps.confirm || confirmTTY;
    if (!confirm("seal with this colophon? [y/N] ")) {
      err("not sealed: declined");
      return 1;
    }
  }

  if (!colophon.evidence && previousPayload(outPath)?.colophon?.evidence) {
    log("warn: the previous claim carried evidence and this one will not (pass --evidence <ledger.json> to keep it)");
  }

  const role = arg(args, "--role") || roleForComposition(colophon.composition);
  let material;
  try {
    material = loadPrivateKeyForRole(args, project, role);
  } catch (e) {
    err(`INVALID: ${e.message}`);
    return 1;
  }
  const claim = buildClaim({
    issuer: issuerForKey(project, material.keyId),
    uri,
    digestHex,
    colophon,
    nowIso,
  });
  const attestation = signAttestation(claim, material.pem, nowIso);
  const res = writeVerified({ outPath, attestation, project, contentBytes });
  if (!res.ok) {
    err(`INVALID: seal self-verify failed (${res.reason}) — attestation not kept`);
    return 2;
  }

  // Debug sidecar (PLAN-001 A4): only with --debug-claim, under .innsigle/debug/.
  if (args.includes("--debug-claim")) {
    const debugDir = join(project.repoRoot, DIR_NAME, "debug");
    mkdirSync(debugDir, { recursive: true });
    const name = basename(outPath).replace(/\.attestation\.json$/i, "");
    const claimSide = join(debugDir, `${name}.claim.json`);
    writeFileSync(claimSide, JSON.stringify(claim, null, 2) + "\n");
    log(`debug claim=${claimSide}`);
  }

  log(`ok: sealed ${contentPath}`);
  log(`attestation=${outPath}`);
  log(`composition=${colophon.composition}`);
  if (colophon.human_input) {
    log(`human_input=${colophon.human_input.percent}% (declared, method ${colophon.human_input.method})`);
  }
  if (colophon.evidence) for (const line of evidenceLines(colophon.evidence, true)) log(line);
  log(`key_id=${issuer.key_id}`);
  if (uri) log(`uri=${uri}`);
  log(`next: copy ${PATHS.public}/ into site /.well-known/innsigle/ (see ${PATHS.agents})`);
  return 0;
}

/**
 * Resolve attestation + keys paths for short verify.
 * Prefers paths next to the content file, then .innsigle/ for the project that
 * owns that file (walk up from content), then cwd project.
 * Attestation lookup tries the canonical slug name first (PLAN-001 A1), then
 * the legacy basename-minus-extension name so existing sites keep verifying.
 * @param {string[]} args
 */
export function resolveVerifyPaths(args) {
  const content =
    arg(args, "--content") ||
    (() => {
      for (const a of args) {
        if (!a.startsWith("-")) return a;
      }
      return undefined;
    })();

  let att = arg(args, "--attestation");
  let keys = arg(args, "--keys");

  // Project for the content file (may differ from cwd)
  const contentAbs = content ? resolve(content) : null;
  const project =
    (contentAbs && loadProject(dirname(contentAbs))) || loadProject();

  if (content && !att) {
    // Candidate filenames: slug (canonical) first, legacy basename second.
    const names = [];
    if (project) {
      names.push(
        `${attestationSlug(project.repoRoot, contentAbs, slugOpts(project))}.attestation.json`,
      );
    }
    names.push(legacyAttestationName(content));
    const candNames = [...new Set(names)];

    // Candidate directories, in preference order:
    // 1) published well-known beside the content file
    // 2) staging claims for that project
    // 3) project publish tree well-known
    const dirs = [resolve(dirname(contentAbs), ".well-known/innsigle/claims")];
    if (project) {
      dirs.push(join(project.repoRoot, PATHS.claims_dir));
      dirs.push(resolve(project.repoRoot, "public/.well-known/innsigle/claims"));
    }
    outer: for (const dir of dirs) {
      for (const name of candNames) {
        const candidate = join(dir, name);
        if (existsSync(candidate)) {
          att = candidate;
          break outer;
        }
      }
    }
  }

  if (!keys) {
    if (contentAbs) {
      const nearKeys = resolve(dirname(contentAbs), ".well-known/innsigle/keys.json");
      if (existsSync(nearKeys)) keys = nearKeys;
    }
    if ((!keys || !existsSync(keys)) && project && existsSync(project.keysPath)) {
      keys = project.keysPath;
    }
    if ((!keys || !existsSync(keys)) && project) {
      const pubKeys = resolve(project.repoRoot, "public/.well-known/innsigle/keys.json");
      if (existsSync(pubKeys)) keys = pubKeys;
    }
  }

  return { content: contentAbs || content, att, keys, project };
}
