import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { b64urlDecode, checkKeyStatus, keyIdFromPublicKey, sha256Hex, verifyPayload } from "./crypto.mjs";
import {
  attestationSlug,
  findRepoRoot,
  isCurrentName,
  legacyAttestationName,
  loadProject,
  PATHS,
  realpathish,
  slugOpts,
} from "./config.mjs";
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
  if (!payload?.innsigle || !Array.isArray(attestation.signatures) || !attestation.signatures[0]) {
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

/**
 * Scan .innsigle/public/claims/*.attestation.json. A claim belongs to the
 * document whose current claim name it has. States: VALID | STALE | ORPHAN |
 * AMBIGUOUS (several documents have that name and the claim covers none of
 * them) | LEGACY (the pre-A1 name of a document, or no document and a name that
 * its signed uri does not prove, see isCurrentName) | INVALID (unparsable claim file).
 * `attestation` is undefined for a LEGACY file and for one that is not JSON.
 * `candidates` are the rivals for the claim's name; more than one means the name
 * clashes.
 * Also lists UNSEALED files for config.content_globs. `rivalsOf(path)` gives the
 * other documents with the same claim name: those in content_globs (any file
 * when none are configured) and those whose bytes the stored claim covers.
 *
 * @param {ReturnType<typeof loadProject>} project
 * @returns {{ entries: Array<{ name: string, fname: string, claimPath: string,
 *   sha256?: string, attestation?: any, state: string, source: string | null, candidates?: string[],
 *   oldName?: boolean }>,
 *   unsealed: string[], rivalsOf: (path: string) => string[] }}
 */
export function collectStatus(project) {
  const { repoRoot, claimsDir } = project;
  const files = listRepoFiles(repoRoot);
  const globs = project.config?.content_globs;
  const regexes = Array.isArray(globs) ? globs.map((g) => globToRegExp(g)) : [];
  const content = new Set(
    regexes.length ? files.filter((rel) => regexes.some((re) => re.test(rel))) : files,
  );
  const nameOf = (path) => attestationSlug(repoRoot, path, slugOpts(project));
  // Claim name → real path → file: a symlink and its target are one document.
  const byName = new Map();
  for (const rel of new Set([...content, ...files])) {
    const path = join(repoRoot, rel);
    const name = nameOf(path);
    if (!byName.has(name)) byName.set(name, new Map());
    const documents = byName.get(name);
    const real = realpathish(path);
    if (!documents.has(real)) documents.set(real, rel);
  }
  const legacyNames = new Set(files.map((rel) => legacyAttestationName(rel)));
  const claimDigests = new Map();
  const isCovered = (rel, name) => {
    try {
      return sha256Hex(readFileSync(join(repoRoot, rel))) === claimDigests.get(name);
    } catch {
      return false;
    }
  };
  const isRival = (rel, name) => content.has(rel) || isCovered(rel, name);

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
    const named = [...(byName.get(name)?.values() ?? [])];
    const legacy = { name, fname, claimPath, sha256, state: "LEGACY", source: null };
    if (!named.length && legacyNames.has(fname)) {
      entries.push({ ...legacy, oldName: true });
      continue;
    }
    const subject = attestation?.payload?.subjects?.[0];
    const claimDigest = subject?.digest?.value;
    if (claimDigest) claimDigests.set(name, claimDigest);
    const candidates = named.filter((rel) => isRival(rel, name));
    if (!claimDigest) {
      entries.push({ name, fname, claimPath, sha256, attestation, state: "INVALID", source: null, candidates });
      continue;
    }
    if (!named.length) {
      const orphan = { name, fname, claimPath, sha256, attestation, state: "ORPHAN", source: null };
      entries.push(isCurrentName(project, name, subject.uri) ? orphan : legacy);
      continue;
    }
    const covered = candidates.find((rel) => isCovered(rel, name));
    const possible = candidates.length ? candidates : named;
    const source = covered ?? (possible.length === 1 ? possible[0] : null);
    const state = covered ? "VALID" : source ? "STALE" : "AMBIGUOUS";
    entries.push({ name, fname, claimPath, sha256, attestation, state, source, candidates });
  }

  const sealed = new Set(entries.map((e) => e.source));
  const unsealed = regexes.length ? [...content].filter((rel) => !sealed.has(rel)) : [];
  const rivalsOf = (path) => {
    const name = nameOf(path);
    const self = realpathish(path);
    return [...(byName.get(name) ?? [])]
      .filter(([real, rel]) => real !== self && isRival(rel, name))
      .map(([, rel]) => rel);
  };
  return { entries, unsealed, rivalsOf };
}

function nowIsoDefault() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** One report line for a collectStatus entry. */
export function formatLine(e) {
  const line = `${e.state} ${e.source || "-"} (${e.fname})`;
  if (e.state !== "LEGACY") return line;
  const fix = e.oldName
    ? "rename it to the current name of its document, or seal the document again and delete this file"
    : "no document has this claim name: if its document is gone, delete this file; if the document still exists, seal it again and then delete this file";
  return `${line}: ${fix}`;
}

/**
 * innsigle status — report VALID / STALE / ORPHAN / AMBIGUOUS / LEGACY per claim, plus UNSEALED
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
    `ambiguous=${count("AMBIGUOUS")} legacy=${count("LEGACY")}`;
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
 * (STALE, ORPHAN, LEGACY, INVALID, bad signature, or UNSEALED content). With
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
    let line = formatLine({ ...e, state });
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
