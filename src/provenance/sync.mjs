/**
 * Session discovery + accumulation (PLAN-001 B2).
 *
 * `innsigle provenance sync <content-file> [--transcript-dir <dir>] [--out <l2.json>]`
 *
 * Finds the Claude Code transcripts for this repo (default:
 * ~/.claude/projects/<cwd with every non-alphanumeric character replaced by
 * "-">/), imports every session (*.jsonl) whose file_write events touch the
 * content file (matched exactly: the repo-relative path, or the absolute path
 * under the repo root), merges them via mergeJournals, builds L2 via
 * buildProvenance, and writes .innsigle/provenance/<slug>.l2.json.
 *
 * Re-running after more conversation folds new sessions/turns into the same
 * L2 — the provenance accumulates. Auto-publish stays off (PROV-08): the
 * L2 lives under .innsigle/provenance/, never under public/.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../crypto.mjs";
import { attestationSlug, DIR_NAME, loadProject } from "../config.mjs";
import { transformTranscriptText } from "./import-claude-code.mjs";
import {
  isAntigravityTranscript,
  transformAntigravityTranscriptText,
} from "./import-antigravity.mjs";
import { detectExtraHarness, EXTRA_HARNESS_IMPORTERS } from "./import-harnesses.mjs";
import { redactText } from "./redact.mjs";
import { mergeJournals } from "./journal.mjs";
import { buildProvenance } from "./build.mjs";

const HARNESSES = new Set(["auto", "claude-code", "antigravity", ...Object.keys(EXTRA_HARNESS_IMPORTERS)]);

function pkgVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(join(here, "../../package.json"), "utf8")).version || "0.8.0";
  } catch {
    return "0.8.0";
  }
}

/**
 * Default Claude Code transcript directory for a working directory:
 * ~/.claude/projects/<cwd with every non-alphanumeric character replaced by "-">/
 * (Claude Code's own escaping rule — dots, underscores, spaces, and slashes
 * all become "-"). e.g. /home/erik/Projects/aibadge →
 * -home-erik-Projects-aibadge, /home/erik/my.site → -home-erik-my-site
 * @param {string} [cwd]
 */
export function defaultTranscriptDir(cwd = process.cwd()) {
  return join(
    homedir(),
    ".claude",
    "projects",
    resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-"),
  );
}

/**
 * Default Antigravity brain directories (App 2.0, CLI, IDE).
 * Each conversation lives at `<brain>/<conversation-id>/.system_generated/logs/`.
 * @param {string} [home]
 */
export function defaultAntigravityDirs(home = homedir()) {
  return [
    join(home, ".gemini", "antigravity", "brain"),
    join(home, ".gemini", "antigravity-cli", "brain"),
    join(home, ".gemini", "antigravity-ide", "brain"),
  ];
}

/**
 * Find Antigravity transcript files under one or more brain directories (or a
 * single logs directory). Prefers `transcript_full.jsonl` over
 * `transcript.jsonl` so tool call content lengths are untruncated.
 * @param {string[]} dirs
 * @returns {{ file: string, label: string, harness: "antigravity" }[]}
 */
export function findAntigravityTranscripts(dirs) {
  const out = [];
  const seen = new Set();
  const add = (file, label) => {
    if (seen.has(file)) return;
    seen.add(file);
    out.push({ file, label, harness: "antigravity" });
  };
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    // Direct logs dir containing transcript_full.jsonl / transcript.jsonl
    const directFull = join(dir, "transcript_full.jsonl");
    const directShort = join(dir, "transcript.jsonl");
    if (existsSync(directFull)) {
      add(directFull, basename(dir) + "/transcript_full.jsonl");
      continue;
    }
    if (existsSync(directShort)) {
      add(directShort, basename(dir) + "/transcript.jsonl");
      continue;
    }
    let entries;
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const sub = join(dir, entry);
      let st;
      try {
        st = statSync(sub);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      const logsDir = join(sub, ".system_generated", "logs");
      const full = join(logsDir, "transcript_full.jsonl");
      const short = join(logsDir, "transcript.jsonl");
      if (existsSync(full)) add(full, `${entry}/transcript_full.jsonl`);
      else if (existsSync(short)) add(short, `${entry}/transcript.jsonl`);
    }
  }
  return out;
}

/** Fast substring pre-check before JSON-parsing large transcripts. */
function rawMentionsAnyPath(raw, rel, aliases) {
  const needles = [rel, ...aliases];
  for (const n of needles) {
    if (raw.includes(n) || raw.includes(n.replaceAll("/", "\\\\"))) return true;
  }
  return false;
}

/**
 * Repo-relative content path, posix separators. Content outside the repo root
 * cannot be attributed (event paths are redacted and matching would be
 * meaningless) — refuse it with a clear error (F4).
 */
function contentRelPath(repoRoot, contentPath) {
  const rel = relative(repoRoot, resolve(contentPath));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `content must be inside the repository: ${resolve(contentPath)} ` +
        `(repo root: ${resolve(repoRoot)})`,
    );
  }
  return rel.split(sep).join("/");
}

/**
 * Does an event path match the repo-relative content path? Exact matches only
 * (F2): the event path must equal relPath, or be the absolute path of relPath
 * under the repo root (also in its home-redacted form, since imported events
 * pass through redactEvents). Suffix matching would attribute mirror-tree
 * writes (site/docs/index.md) to the source file (docs/index.md).
 */
function pathMatches(eventPath, relPath, repoRoot) {
  const p = String(eventPath).replace(/\\/g, "/");
  if (p === relPath) return true;
  // Compare against both the given root and its canonical form. A repo
  // reached through a symlink (macOS /var -> /private/var, or a symlinked
  // project dir) records the resolved path in the transcript, and comparing
  // only the unresolved root silently drops every session in it.
  for (const root of rootForms(repoRoot)) {
    if (p === `${root}/${relPath}`) return true;
  }
  // Last resort for a symlinked root: compare canonical forms. Both sides
  // must resolve to the very same file, so this stays an exact match and
  // still refuses a mirror-tree write (F2).
  if (isAbsolute(p)) {
    const canonical = realpathish(p);
    if (canonical !== p) {
      for (const root of rootForms(repoRoot)) {
        if (canonical === realpathish(`${root}/${relPath}`)) return true;
      }
    }
  }
  return false;
}

/** Every spelling of the repo root an event path might legitimately use. */
function rootForms(repoRoot) {
  const out = new Set();
  const abs = resolve(repoRoot);
  for (const candidate of [abs, realpathish(abs)]) {
    const root = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
    out.add(root);
    const redacted = redactText(root);
    if (redacted !== root) out.add(redacted);
  }
  return out;
}

/** realpathSync, but never throws for a path that does not exist yet. */
function realpathish(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Earlier repo-relative paths of the content file, from `git log --follow`.
 * A renamed post keeps its provenance: writes recorded under the old path are
 * the same artifact. Empty when git is unavailable, the repo has no history,
 * or the file is untracked. Never a hard failure.
 */
export function historicalPaths(repoRoot, relPath) {
  try {
    const r = spawnSync(
      "git",
      ["log", "--follow", "--name-only", "--format=", "--", relPath],
      { cwd: repoRoot, encoding: "utf8" },
    );
    if (r.status !== 0 || !r.stdout) return [];
    const seen = new Set();
    for (const line of r.stdout.split("\n")) {
      const p = line.trim().replace(/\\/g, "/");
      if (p && p !== relPath) seen.add(p);
    }
    return [...seen];
  } catch {
    return [];
  }
}

function matchesAny(eventPath, relPath, repoRoot, aliases) {
  if (pathMatches(eventPath, relPath, repoRoot)) return true;
  return aliases.some((a) => pathMatches(eventPath, a, repoRoot));
}

/**
 * Does this journal contain a file_write touching the content file, under its
 * current path or any earlier path it was renamed from?
 */
export function sessionTouchesFile(events, relPath, repoRoot, aliases = []) {
  return events.some(
    (e) => e.type === "file_write" && e.path && matchesAny(e.path, relPath, repoRoot, aliases),
  );
}

/**
 * Discover + import + merge + build + write the L2 for one content file.
 *
 * @param {object} opts
 * @param {string} opts.contentPath content file the L2 describes
 * @param {"auto"|"claude-code"|"antigravity"} [opts.harness] which harness(es) to scan (default: "auto")
 * @param {string} [opts.transcriptDir] override the default transcript dir
 * @param {string[]} [opts.antigravityDirs] override default Antigravity brain dirs (tests)
 * @param {string} [opts.outPath] override .innsigle/provenance/<slug>.l2.json
 * @param {string} [opts.repoRoot] project root (defaults to .innsigle lookup, then cwd)
 * @param {string} [opts.cwd]
 * @param {string} opts.generatedAt ISO timestamp for the L2
 * @returns {{ l2: object, outPath: string, body: string, digestHex: string,
 *             sessions: string[], rel: string, aliases: string[] }}
 */
export function syncProvenance(opts) {
  const cwd = opts.cwd || process.cwd();
  const repoRoot = opts.repoRoot || loadProject(cwd)?.repoRoot || resolve(cwd);
  const contentPath = opts.contentPath;
  const harness = opts.harness || "auto";
  if (!HARNESSES.has(harness)) {
    throw new Error(`unknown --harness: ${harness} (expected ${[...HARNESSES].join(", ")})`);
  }
  if (!contentPath || !existsSync(contentPath)) {
    throw new Error(`content missing: ${contentPath}`);
  }

  // Collect candidate transcript files: { file, label, harness: "claude-code"|"antigravity"|"auto" }
  const candidates = [];
  let explicitDir = opts.transcriptDir || null;
  let checkedClaudeOnly = false;

  if (explicitDir) {
    if (!existsSync(explicitDir)) {
      if (harness === "antigravity") {
        throw new Error(`no Antigravity transcript dir: ${explicitDir} (pass --transcript-dir)`);
      }
      throw new Error(`no Claude Code transcript dir: ${explicitDir} (pass --transcript-dir)`);
    }
    const agyNested =
      harness === "auto" || harness === "antigravity"
        ? findAntigravityTranscripts([explicitDir])
        : [];
    for (const c of agyNested) candidates.push(c);
    // Flat *.jsonl / *.json files in explicitDir (skip transcript.jsonl if transcript_full.jsonl already added)
    const flatFiles = readdirSync(explicitDir)
      .filter((f) => f.endsWith(".jsonl") || f.endsWith(".json"))
      .sort();
    const hasBothDirect =
      flatFiles.includes("transcript_full.jsonl") && flatFiles.includes("transcript.jsonl");
    for (const f of flatFiles) {
      if (hasBothDirect && f === "transcript.jsonl") continue;
      const full = join(explicitDir, f);
      if (candidates.some((c) => c.file === full)) continue;
      candidates.push({
        file: full,
        label: f,
        harness: harness === "auto" ? "auto" : harness,
      });
    }
    checkedClaudeOnly = harness === "claude-code" || (harness === "auto" && agyNested.length === 0);
  } else {
    const claudeDir = defaultTranscriptDir(cwd);
    const agyDirs = opts.antigravityDirs || defaultAntigravityDirs();
    const hasClaudeDir = (harness === "auto" || harness === "claude-code") && existsSync(claudeDir);
    const existingAgyDirs =
      harness === "auto" || harness === "antigravity"
        ? agyDirs.filter((d) => existsSync(d))
        : [];
    if (!hasClaudeDir && existingAgyDirs.length === 0) {
      if (harness === "antigravity") {
        throw new Error(
          `no Antigravity transcript dir under ~/.gemini/antigravity*/brain (pass --transcript-dir)`,
        );
      }
      if (harness === "claude-code") {
        throw new Error(
          `no Claude Code transcript dir: ${claudeDir} (pass --transcript-dir)`,
        );
      }
      throw new Error(
        `no Claude Code transcript dir: ${claudeDir} and no Antigravity transcripts found (pass --transcript-dir)`,
      );
    }
    if (hasClaudeDir) {
      for (const f of readdirSync(claudeDir).filter((x) => x.endsWith(".jsonl")).sort()) {
        candidates.push({ file: join(claudeDir, f), label: f, harness: "claude-code" });
      }
    }
    for (const c of findAntigravityTranscripts(existingAgyDirs)) candidates.push(c);
    checkedClaudeOnly = harness === "claude-code";
  }

  const rel = contentRelPath(repoRoot, contentPath);
  const aliases = historicalPaths(repoRoot, rel);

  const lists = [];
  const sessions = [];
  const matchedHarnesses = new Set();
  for (const cand of candidates) {
    let raw;
    try {
      raw = readFileSync(cand.file, "utf8");
    } catch {
      continue;
    }
    const kind =
      cand.harness === "auto"
        ? isAntigravityTranscript(raw)
          ? "antigravity"
          : detectExtraHarness(raw) || "claude-code"
        : cand.harness;
    if (kind === "antigravity" && !rawMentionsAnyPath(raw, rel, aliases)) continue;
    let events;
    try {
      events =
        kind === "antigravity"
          ? transformAntigravityTranscriptText(raw, { transcriptPath: cand.file })
          : EXTRA_HARNESS_IMPORTERS[kind]
            ? EXTRA_HARNESS_IMPORTERS[kind](raw, { transcriptPath: cand.file })
            : transformTranscriptText(raw);
    } catch {
      continue; // unreadable/drifted transcript never blocks the sync
    }
    if (!sessionTouchesFile(events, rel, repoRoot, aliases)) continue;
    lists.push(events);
    sessions.push(cand.label);
    matchedHarnesses.add(kind);
  }
  if (!lists.length) {
    const where = explicitDir ? ` under ${explicitDir}` : "";
    if (harness === "antigravity") {
      throw new Error(`no Antigravity sessions touching ${rel}${where}`);
    }
    if (checkedClaudeOnly) {
      throw new Error(`no Claude Code sessions touching ${rel}${where}`);
    }
    throw new Error(`no agent sessions touching ${rel}${where}`);
  }

  // Normalize matching file_write paths (absolute or relative) to the
  // repo-relative path so one content file is one artifact across sessions.
  const normalized = lists.map((events) =>
    events.map((e) =>
      e.type === "file_write" && e.path && matchesAny(e.path, rel, repoRoot, aliases)
        ? { ...e, path: rel }
        : e,
    ),
  );
  const merged = mergeJournals(normalized);
  const harnessName =
    matchedHarnesses.size === 1 ? [...matchedHarnesses][0] : "mixed";
  const l2 = buildProvenance(merged, {
    generatedAt: opts.generatedAt,
    cwd: repoRoot,
    generator: { name: "innsigle-provenance", version: pkgVersion(), uri: null },
    harness: { name: harnessName, version: null },
  });
  const outPath =
    opts.outPath ||
    join(
      repoRoot,
      DIR_NAME,
      "provenance",
      `${attestationSlug(repoRoot, contentPath)}.l2.json`,
    );
  const body = JSON.stringify(l2, null, 2) + "\n";
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, body);
  return { l2, outPath, body, digestHex: sha256Hex(body), sessions, rel, aliases };
}

/**
 * `innsigle provenance sync <content-file> [--harness auto|claude-code|antigravity] [--transcript-dir <dir>] [--out <l2.json>]`
 * @param {string[]} args argv slice after `sync`
 * @param {object} [deps]
 * @returns {number} exit code
 */
export function runProvenanceSync(args, deps = {}) {
  const log = deps.log || ((s) => console.error(s));
  const err = deps.err || ((s) => console.error(s));
  const nowIso =
    deps.nowIso || (() => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));

  let contentPath;
  let harness;
  let transcriptDir;
  let outPath;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--harness") harness = args[++i];
    else if (a === "--transcript-dir") transcriptDir = args[++i];
    else if (a === "--out") outPath = args[++i];
    else if (a.startsWith("-")) {
      err(`unknown flag: ${a}`);
      return 1;
    } else if (!contentPath) contentPath = a;
    else {
      err(`unexpected argument: ${a}`);
      return 1;
    }
  }
  if (!contentPath) {
    err(
      "Usage: innsigle provenance sync <content-file> [--harness auto|claude-code|antigravity] [--transcript-dir <dir>] [--out <l2.json>]",
    );
    return 1;
  }

  let res;
  try {
    res = syncProvenance({ contentPath, harness, transcriptDir, outPath, generatedAt: nowIso() });
  } catch (e) {
    err(`INVALID: ${e.message}`);
    return 1;
  }
  log(`ok: synced ${res.sessions.length} session(s) for ${res.rel}`);
  log(`provenance=${res.outPath}`);
  log(`harness=${res.l2.session.harness.name}`);
  log(`models=${res.l2.models.map((m) => m.name).join(",")}`);
  log(`user_prompts=${res.l2.metrics.user_prompts}`);
  log(`sha256=${res.digestHex}`);
  return 0;
}
