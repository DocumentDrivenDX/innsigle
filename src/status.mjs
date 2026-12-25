import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { b64urlDecode, checkKeyStatus, keyIdFromPublicKey, sha256Hex, verifyPayload } from "./crypto.mjs";
import { attestationSlug, findRepoRoot, loadProject, PATHS, slugOpts } from "./config.mjs";
import { validateColophonPayload } from "./colophon-claim.mjs";
import { validateHumanInput } from "./provenance/index.mjs";
import {
  annotateReviews,
  reviewColumnWanted,
  reviewLabel,
  writeJsonAtomic,
} from "./review.mjs";

/** Directories never scanned for content sources. */
const SKIP_DIRS = new Set([".git", "node_modules", ".innsigle"]);

/**
 * Verify an attestation document against an issuer keys document and
 * (optionally) content bytes. Pure check — no exits, no I/O.
 * @param {{ attestation: object, keysDoc: object, contentBytes?: Buffer }} p
 * @returns {{ ok: boolean, reason?: string, note?: string }}
 */
export function checkAttestation({ attestation, keysDoc, contentBytes }) {
  const payload = attestation?.payload;
  if (!payload?.innsigle || !Array.isArray(attestation.signatures) || !attestation.signatures.length) {
    return { ok: false, reason: "schema" };
  }
  const sigBlock = attestation.signatures[0];
  if (sigBlock.alg && sigBlock.alg !== "ed25519") {
    return { ok: false, reason: "unsupported_alg" };
  }
  if (payload.issuer?.key_id && sigBlock.key_id !== payload.issuer.key_id) {
    return { ok: false, reason: "key_mismatch" };
  }
  const key = keysDoc?.keys?.find((k) => k.key_id === sigBlock.key_id);
  if (!key) return { ok: false, reason: "unknown_key" };
  const keyStatus = checkKeyStatus(key, payload.issued_at);
  if (!keyStatus.ok) return { ok: false, reason: keyStatus.reason };
  if (payload.colophon?.human_input !== undefined) {
    try {
      validateHumanInput(payload.colophon.human_input);
    } catch {
      return { ok: false, reason: "invalid_human_input" };
    }
  }
  if (contentBytes !== undefined) {
    const digest = sha256Hex(contentBytes);
    const subject = payload.subjects?.[0];
    if (!subject?.digest?.value || subject.digest.value !== digest) {
      return { ok: false, reason: "content_mismatch" };
    }
  }
  const pubRaw = b64urlDecode(key.public_key || "");
  if (pubRaw.length !== 32) return { ok: false, reason: "bad_key" };
  if (keyIdFromPublicKey(pubRaw) !== sigBlock.key_id) {
    return { ok: false, reason: "key_fingerprint_mismatch" };
  }
  let ok = false;
  try {
    ok = verifyPayload(payload, b64urlDecode(sigBlock.sig || ""), pubRaw);
  } catch {
    ok = false;
  }
  if (!ok) return { ok: false, reason: "bad_signature" };
  return keyStatus.note ? { ok: true, note: keyStatus.note } : { ok: true };
}

/**
 * checkAttestation for a colophon claim: its schema must hold first.
 * @param {{ attestation: object, keysDoc: object, contentBytes?: Buffer }} p
 * @returns {{ ok: boolean, reason?: string, note?: string }}
 */
export function checkColophonAttestation(p) {
  const problem = validateColophonPayload(p.attestation?.payload);
  return problem ? { ok: false, reason: `schema: ${problem}` } : checkAttestation(p);
}

/**
 * All regular files under repoRoot as posix-relative paths, skipping
 * .git/node_modules/.innsigle.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function listRepoFiles(repoRoot) {
  const out = [];
  const walk = (dir, relDir) => {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (SKIP_DIRS.has(name)) continue;
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      const rel = relDir ? `${relDir}/${name}` : name;
      if (st.isDirectory()) walk(p, rel);
      else if (st.isFile()) out.push(rel);
    }
  };
  walk(repoRoot, "");
  return out.sort();
}

/**
 * Minimal glob → RegExp for content_globs (supports **, *, ?).
 * Matches posix-relative paths.
 * @param {string} glob
 */
/**
 * Posix-relative repo files matching any of the globs.
 * @param {string} repoRoot
 * @param {string[]} globs
 */
export function filesMatchingGlobs(repoRoot, globs) {
  if (!Array.isArray(globs) || !globs.length) return [];
  const regexes = globs.map((g) => globToRegExp(g));
  return listRepoFiles(repoRoot).filter((rel) => regexes.some((re) => re.test(rel)));
}

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:[^/]+/)*";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

function legacyBase(relPath) {
  return basename(relPath).replace(/\.[^.]+$/, "") || "content";
}

/** Try to invert the slug via the subject uri path (A1). */
function sourceFromUri(repoRoot, uri, claimName, slugOf) {
  if (!uri) return null;
  let path;
  try {
    path = decodeURIComponent(new URL(uri).pathname);
  } catch {
    return null;
  }
  if (path.endsWith("/")) path += "index.html";
  path = path.replace(/^\/+/, "");
  if (!path) return null;
  const candidates = [path, `public/${path}`, `_site/${path}`, `dist/${path}`, `site/${path}`];
  for (const rel of candidates) {
    if (!existsSync(join(repoRoot, rel))) continue;
    if (slugOf(rel) === claimName || legacyBase(rel) === claimName) return rel;
  }
  return null;
}

/**
 * Scan .innsigle/public/claims/*.attestation.json and map each subject back
 * to a source file. States: VALID | STALE | ORPHAN | AMBIGUOUS (plus INVALID
 * for unparsable claim files). AMBIGUOUS means several files share the claim's
 * slug/legacy key and none matches the claim digest — never resolved by guess.
 * `attestation` is undefined only for a file that is not JSON.
 * Also lists UNSEALED files for config.content_globs.
 *
 * @param {ReturnType<typeof loadProject>} project
 * @returns {{ entries: Array<{ name: string, fname: string, claimPath: string,
 *   sha256?: string, attestation: any, state: string, source: string | null }>,
 *   unsealed: string[] }}
 */
export function collectStatus(project) {
  const { repoRoot, claimsDir } = project;
  const files = listRepoFiles(repoRoot);
  const slugOf = (rel) => attestationSlug(repoRoot, join(repoRoot, rel), slugOpts(project));
  // Multi-candidate maps: slugs and legacy basenames can collide across
  // distinct files, so keep every candidate and disambiguate per claim.
  const slugCandidates = new Map();
  const legacyCandidates = new Map();
  for (const rel of files) {
    const slug = slugOf(rel);
    if (!slugCandidates.has(slug)) slugCandidates.set(slug, []);
    slugCandidates.get(slug).push(rel);
    const base = legacyBase(rel);
    if (!legacyCandidates.has(base)) legacyCandidates.set(base, []);
    legacyCandidates.get(base).push(rel);
  }

  const entries = [];
  const fnames = existsSync(claimsDir)
    ? readdirSync(claimsDir)
        .filter((n) => n.endsWith(".attestation.json"))
        .sort()
    : [];
  for (const fname of fnames) {
    const name = fname.slice(0, -".attestation.json".length);
    const claimPath = join(claimsDir, fname);
    let sha256;
    let attestation;
    try {
      const claimBytes = readFileSync(claimPath);
      sha256 = sha256Hex(claimBytes);
      attestation = JSON.parse(claimBytes.toString("utf8"));
    } catch {
      attestation = undefined;
    }
    if (!attestation?.payload?.subjects?.[0]?.digest?.value) {
      entries.push({ name, fname, claimPath, sha256, attestation, state: "INVALID", source: null });
      continue;
    }
    const uri = attestation.payload.subjects[0].uri;
    const claimDigest = attestation.payload.subjects[0].digest.value;
    // Candidate sources, in preference order: explicit uri mapping, then the
    // canonical slug key, then the legacy basename key.
    const uriSource = sourceFromUri(repoRoot, uri, name, slugOf);
    let keyKind = null;
    let candidates = [];
    if (uriSource) {
      keyKind = "uri";
      candidates = [uriSource];
    } else if (slugCandidates.has(name)) {
      keyKind = "slug";
      candidates = slugCandidates.get(name);
    } else if (legacyCandidates.has(name)) {
      keyKind = "legacy";
      candidates = legacyCandidates.get(name);
    }
    if (!candidates.length) {
      entries.push({ name, fname, claimPath, sha256, attestation, state: "ORPHAN", source: null });
      continue;
    }
    const digestOf = (rel) => {
      try {
        return sha256Hex(readFileSync(join(repoRoot, rel)));
      } catch {
        return null;
      }
    };
    // A claim resolves to a file only when the digest confirms it, or when
    // the mapping is unambiguous. Never guess among colliding candidates.
    const digestMatches = candidates.filter((rel) => digestOf(rel) === claimDigest);
    if (digestMatches.length) {
      entries.push({
        name, fname, claimPath, sha256, attestation, state: "VALID", source: digestMatches[0],
      });
      continue;
    }
    const single = candidates.length === 1 ? candidates[0] : null;
    const staleSource =
      keyKind === "uri"
        ? candidates[0]
        : keyKind === "slug"
          ? single
          : single && slugOf(single) === name // legacy key: require slug confirmation
            ? single
            : null;
    if (staleSource) {
      entries.push({
        name, fname, claimPath, sha256, attestation, state: "STALE", source: staleSource,
      });
      continue;
    }
    entries.push({
      name, fname, claimPath, sha256, attestation, state: "AMBIGUOUS", source: null,
      candidates: [...candidates],
    });
  }

  const globs = project.config?.content_globs;
  const unsealed = [];
  if (Array.isArray(globs) && globs.length) {
    const sealed = new Set(entries.map((e) => e.source).filter(Boolean));
    const regexes = globs.map((g) => globToRegExp(g));
    for (const rel of files) {
      if (sealed.has(rel)) continue;
      if (regexes.some((re) => re.test(rel))) unsealed.push(rel);
    }
  }
  return { entries, unsealed };
}

function nowIsoDefault() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function formatLine(e) {
  if (e.source) return `${e.state} ${e.source} (${e.fname})`;
  return `${e.state} - (${e.fname})`;
}

/**
 * innsigle status — report VALID / STALE / ORPHAN / AMBIGUOUS per claim, plus UNSEALED
 * content_globs matches. Reporting only; always exit 0 once the project loads.
 * @returns {number} exit code
 */
export function runStatus(args, deps = {}) {
  const out = deps.out || ((s) => console.log(s));
  const err = deps.err || ((s) => console.error(s));
  const project = loadProject();
  if (!project?.config) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword");
    return 1;
  }
  const { entries, unsealed } = collectStatus(project);
  // Review column (ADR-005): shown only when asked for or when the project
  // uses reviews, so existing output is byte-identical for existing sites.
  const showReview = reviewColumnWanted(args, project, entries);
  if (showReview) {
    let keysDoc = null;
    try {
      keysDoc = JSON.parse(readFileSync(project.keysPath, "utf8"));
    } catch {
      err(`INVALID: cannot read issuer keys: ${project.keysPath}`);
      return 4;
    }
    const nowMs = Date.parse((deps.nowIso || nowIsoDefault)());
    annotateReviews(project, entries, { keysDoc, now: nowMs });
  }
  for (const e of entries) {
    const base = formatLine(e);
    out(showReview && e.review ? `${base} ${reviewLabel(e)}` : base);
  }
  for (const rel of unsealed) out(`UNSEALED ${rel}`);
  const count = (s) => entries.filter((e) => e.state === s).length;
  let line =
    `total=${entries.length} valid=${count("VALID")} stale=${count("STALE")} ` +
    `orphan=${count("ORPHAN")} unsealed=${unsealed.length} ` +
    `ambiguous=${count("AMBIGUOUS")}`;
  if (showReview) {
    const rc = (s) => entries.filter((e) => e.review?.state === s).length;
    line +=
      ` reviewed=${rc("REVIEWED")} unreviewed=${rc("UNREVIEWED")}` +
      ` review-stale=${rc("REVIEW-STALE")} review-expired=${rc("REVIEW-EXPIRED")}` +
      ` review-invalid=${rc("REVIEW-INVALID")}`;
  }
  out(line);
  return 0;
}

/**
 * innsigle verify --all — CI gate. Signature-verifies every VALID claim
 * against .innsigle/public/keys.json; exits nonzero if anything is not VALID
 * (STALE, ORPHAN, INVALID, bad signature, or UNSEALED content). With
 * --write-results it also records the outcome per claim file, keyed to that
 * file's digest, in .innsigle/public/verified.json for the site templates; an
 * earlier file is removed first, from the working directory up to the project
 * root, so none is left when the config or the keys are missing or unreadable.
 * @returns {number} exit code
 */
export function runVerifyAll(args, deps = {}) {
  const out = deps.out || ((s) => console.log(s));
  const err = deps.err || ((s) => console.error(s));
  const writeResults = args.includes("--write-results");
  if (writeResults) {
    const repoRoot = findRepoRoot();
    for (let dir = process.cwd(); ; dir = dirname(dir)) {
      rmSync(join(dir, PATHS.verified), { force: true });
      if (dir === repoRoot || dir === dirname(dir)) break;
    }
  }
  const project = loadProject();
  if (!project?.config) {
    err("INVALID: no .innsigle/config.json — run: innsigle init --onepassword");
    return 1;
  }
  let keysDoc = null;
  try {
    keysDoc = JSON.parse(readFileSync(project.keysPath, "utf8"));
  } catch {
    err(`INVALID: cannot read issuer keys: ${project.keysPath}`);
    return 4;
  }
  const { entries, unsealed } = collectStatus(project);
  const requireReview = args.includes("--require-review");
  const showReview = reviewColumnWanted(args, project, entries);
  if (showReview) {
    const nowMs = Date.parse((deps.nowIso || nowIsoDefault)());
    annotateReviews(project, entries, {
      keysDoc,
      now: nowMs,
      fullScope: args.includes("--require-full-scope"),
    });
  }
  let failures = 0;
  let reviewFailures = 0;
  const results = {};
  for (const e of entries) {
    let state = e.state;
    const problem = e.attestation !== undefined && validateColophonPayload(e.attestation?.payload);
    if (problem) {
      state = `INVALID(schema: ${problem})`;
    } else if (state === "VALID") {
      const contentBytes = readFileSync(join(project.repoRoot, e.source));
      const check = checkAttestation({ attestation: e.attestation, keysDoc, contentBytes });
      if (!check.ok) state = `INVALID(${check.reason})`;
    }
    const verified = state === "VALID";
    if (!verified) failures++;
    results[e.fname] = {
      sha256: e.sha256,
      verified,
      reviews: verified
        ? (e.review?.results ?? []).flatMap((r, i) =>
            r.state !== "REVIEW-INVALID" || r.reason === "scope_not_full" ? [i] : [])
        : [],
    };
    let line = e.source ? `${state} ${e.source} (${e.fname})` : `${state} - (${e.fname})`;
    if (showReview && e.review) {
      line += ` ${reviewLabel(e)}`;
      // Only count review gaps on claims that are otherwise VALID, so a
      // review-only failure is distinguishable (exit 6) from a broken seal.
      if (requireReview && state === "VALID" && e.reviewInScope && e.review.state !== "REVIEWED") {
        reviewFailures++;
      }
    }
    out(line);
  }
  for (const rel of unsealed) {
    failures++;
    out(`UNSEALED ${rel}`);
  }
  if (writeResults) {
    writeJsonAtomic(join(project.repoRoot, PATHS.verified), { innsigle_verified: "1", claims: results });
  }
  if (failures) {
    err(`INVALID: ${failures} claim(s)/file(s) not VALID`);
    if (reviewFailures) err(`INVALID: ${reviewFailures} claim(s) without a valid human review`);
    return 1;
  }
  if (reviewFailures) {
    err(`INVALID: ${reviewFailures} claim(s) without a valid, unexpired human review (--require-review)`);
    return 6;
  }
  out(`VALID all (${entries.length} claim(s))`);
  if (requireReview) out(`REVIEWED all (${entries.filter((e) => e.reviewInScope).length} in scope)`);
  return 0;
}
