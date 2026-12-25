import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { COMPOSITIONS, publishedContentUri } from "./site-pages.mjs";
import { DOC_ID_PATTERN, docIdOf } from "./frontmatter.mjs";

/**
 * Check the config keys this CLI actually reads.
 *
 * Nothing validated config before, so a typo like `{ "feild": "composition" }`
 * left the feature quietly off. Unknown keys inside a known object are
 * therefore errors, not warnings.
 *
 * @param {object} config
 * @returns {string[]} human-readable problems; empty means valid
 */
export function validateConfig(config) {
  const problems = [];

  const kff = config?.kind_from_frontmatter;
  if (kff !== undefined && typeof kff !== "boolean") {
    if (typeof kff !== "object" || kff === null || Array.isArray(kff)) {
      problems.push('kind_from_frontmatter must be true, false, or { "field": "<name>" }');
    } else {
      const unknown = Object.keys(kff).filter((k) => k !== "field");
      if (unknown.length) {
        problems.push(`kind_from_frontmatter: unknown key(s): ${unknown.join(", ")}`);
      }
      if (typeof kff.field !== "string" || !kff.field.trim()) {
        problems.push("kind_from_frontmatter.field must be a non-empty string");
      }
    }
  }

  const dc = config?.default_composition;
  if (dc !== undefined && !COMPOSITIONS.includes(dc)) {
    problems.push(`default_composition must be one of: ${COMPOSITIONS.join(", ")}`);
  }

  const globs = config?.content_globs;
  if (globs !== undefined) {
    if (!Array.isArray(globs) || globs.some((g) => typeof g !== "string")) {
      problems.push("content_globs must be an array of strings");
    }
  }

  const ak = config?.attestation_key;
  if (ak !== undefined) {
    if (typeof ak !== "object" || ak === null || Array.isArray(ak)) {
      problems.push('attestation_key must be { "frontmatter": "<dotted.path>" }');
    } else {
      const unknown = Object.keys(ak).filter((k) => k !== "frontmatter");
      if (unknown.length) problems.push(`attestation_key: unknown key(s): ${unknown.join(", ")}`);
      if (typeof ak.frontmatter !== "string" || !/^[A-Za-z0-9_.-]+$/.test(ak.frontmatter)) {
        problems.push("attestation_key.frontmatter must be a dotted key path such as ddx.id");
      }
    }
  }

  const rv = config?.review;
  if (rv !== undefined) {
    if (typeof rv !== "object" || rv === null || Array.isArray(rv)) {
      problems.push("review must be an object");
    } else {
      const known = ["reviewer_name", "reviewer_key_ids", "expiry_days", "paths"];
      const unknown = Object.keys(rv).filter((k) => !known.includes(k));
      if (unknown.length) problems.push(`review: unknown key(s): ${unknown.join(", ")}`);
      if (rv.reviewer_name !== undefined && (typeof rv.reviewer_name !== "string" || !rv.reviewer_name.trim())) {
        problems.push("review.reviewer_name must be a non-empty string");
      }
      if (
        rv.reviewer_key_ids !== undefined &&
        (!Array.isArray(rv.reviewer_key_ids) ||
          rv.reviewer_key_ids.some((k) => !/^ed25519:[0-9a-f]{32}$/.test(k)))
      ) {
        problems.push("review.reviewer_key_ids must be an array of ed25519:<32 hex> ids");
      }
      if (rv.expiry_days !== undefined && !(Number.isInteger(rv.expiry_days) && rv.expiry_days > 0)) {
        problems.push("review.expiry_days must be a positive integer");
      }
      if (rv.paths !== undefined && (!Array.isArray(rv.paths) || rv.paths.some((g) => typeof g !== "string"))) {
        problems.push("review.paths must be an array of glob strings");
      }
    }
  }

  return problems;
}

/** realpathSync that tolerates a path that does not exist yet. */
export function realpathish(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Directory under the repo that owns all Innsigle project state. */
export const DIR_NAME = ".innsigle";
/** Config filename inside DIR_NAME. */
export const CONFIG_BASENAME = "config.json";
export const CONFIG_SCHEMA = "1";

/** Relative paths written by init (posix-style in config). */
export const PATHS = {
  config: `${DIR_NAME}/${CONFIG_BASENAME}`,
  /** Staging tree: copy contents to site `/.well-known/innsigle/`. */
  public: `${DIR_NAME}/public`,
  keys: `${DIR_NAME}/public/keys.json`,
  claims_dir: `${DIR_NAME}/public/claims`,
  /** Written by `verify --all --write-results`; read by the Hugo and Quarto templates. */
  verified: `${DIR_NAME}/public/verified.json`,
  /** Optional default colophon for `innsigle seal`. */
  colo: `${DIR_NAME}/colo.json`,
  readme: `${DIR_NAME}/README.md`,
  agents: `${DIR_NAME}/AGENTS.md`,
};

/**
 * Walk up from startDir looking for .innsigle/config.json.
 * @param {string} startDir
 * @returns {string | null} absolute path to config.json
 */
export function findConfigPath(startDir = process.cwd()) {
  let dir = resolve(startDir);
  for (;;) {
    const candidate = join(dir, DIR_NAME, CONFIG_BASENAME);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Repo root that contains `.innsigle/` (parent of config file's directory).
 * @param {string} [configPath]
 * @returns {string | null}
 */
export function findRepoRoot(configPath) {
  const p = configPath || findConfigPath();
  if (!p) return null;
  return resolve(p, "..", "..");
}

/**
 * @param {string} [path]
 * @returns {object | null}
 */
export function loadConfig(path) {
  const p = path || findConfigPath();
  if (!p || !existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8"));
}

/**
 * Replace a file via temp file + rename, so a failed write cannot truncate it.
 * Keeps the target's mode, follows symlinks, and refuses read-only targets.
 * @param {string} path
 * @param {string} data
 */
export function writeFileAtomic(path, data) {
  const target = realpathish(path);
  const exists = existsSync(target);
  if (exists) accessSync(target, constants.W_OK);
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, data);
    if (exists) chmodSync(tmp, statSync(target).mode);
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * @param {string} path
 * @param {object} config
 */
export function writeConfig(path, config) {
  const body = JSON.stringify(config, null, 2) + "\n";
  writeFileAtomic(path, body);
}

/**
 * Per-user config: ~/.config/innsigle/config.json
 * Optional fields: default_composition, onepassword.vault, site_url defaults for init.
 * @returns {{ path: string, config: object | null }}
 */
export function userConfigPath() {
  const base =
    process.env.INNSIGLE_CONFIG_HOME ||
    process.env.XDG_CONFIG_HOME ||
    join(homedir(), ".config");
  return join(base, "innsigle", "config.json");
}

/**
 * @returns {object}
 */
export function loadUserConfig() {
  const p = userConfigPath();
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Ensure user config directory exists; merge-write shallow keys.
 * @param {object} patch
 */
export function updateUserConfig(patch) {
  const p = userConfigPath();
  mkdirSync(dirname(p), { recursive: true });
  const cur = loadUserConfig();
  const next = { ...cur, ...patch };
  if (patch.onepassword || cur.onepassword) {
    next.onepassword = { ...(cur.onepassword || {}), ...(patch.onepassword || {}) };
  }
  writeFileSync(p, JSON.stringify(next, null, 2) + "\n");
  return next;
}

/**
 * Resolved project context for short commands.
 * @param {string} [startDir]
 */
export function loadProject(startDir = process.cwd()) {
  const configPath = findConfigPath(startDir);
  if (!configPath) return null;
  const repoRoot = findRepoRoot(configPath);
  const config = loadConfig(configPath);
  const user = loadUserConfig();
  return {
    configPath,
    repoRoot,
    config,
    user,
    keysPath: join(repoRoot, PATHS.keys),
    claimsDir: join(repoRoot, PATHS.claims_dir),
    coloPath: join(repoRoot, PATHS.colo),
    publicDir: join(repoRoot, PATHS.public),
  };
}

/**
 * Canonical attestation slug (PLAN-001 A1): project-relative content path,
 * every non-alphanumeric run collapsed to "-", trimmed.
 * e.g. posts/x/index.qmd → posts-x-index-qmd
 * @param {string} repoRoot
 * @param {string} contentPath
 */
export function attestationSlug(repoRoot, contentPath, opts = {}) {
  // Stable document id (ADR-005 D5): when configured and the file carries an
  // id, the key follows the id, so renaming the file keeps its seal. Files
  // without an id fall back to the path key; seal enforces presence.
  if (opts.idKey) {
    const id = docIdOf(resolve(contentPath), opts.idKey);
    if (id && DOC_ID_PATTERN.test(id)) return `id-${id}`;
  }
  // realpath both sides: an unresolved repoRoot against a resolved contentPath
  // (macOS /var -> /private/var) matches no base, silently falls through to
  // basename() below, and produces a slug missing its directory prefix — so
  // seal writes one filename and verify looks for another.
  const abs = realpathish(resolve(contentPath));
  const root = realpathish(resolve(repoRoot));
  const bases = [];
  if (opts.contentRoot) bases.push(resolve(root, opts.contentRoot));
  bases.push(root);
  let rel = "";
  for (const base of bases) {
    const r = relative(base, abs);
    if (!r.startsWith("..")) {
      rel = r;
      break;
    }
  }
  if (!rel) rel = basename(contentPath);
  const slug = rel
    .split(sep)
    .join("/")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "content";
}

/**
 * Whether a claim whose document is gone is proven to have a current name: its
 * signed uri must be the default uri of a document with a file extension and
 * this claim name. An `id-<id>` name can never be proven, because the uri does
 * not hold the id.
 * @param {ReturnType<typeof loadProject>} project
 * @param {string} name claim filename without .attestation.json
 * @param {string | undefined} uri signed subject uri
 */
export function isCurrentName({ config, repoRoot }, name, uri) {
  const root = realpathish(resolve(repoRoot));
  const contentRoot = config?.content_root;
  const home = contentRoot ? join(contentRoot, "index.md") : "index.html";
  const site = guessContentUri(config, root, join(root, home));
  if (!site || typeof uri !== "string" || !uri.startsWith(site)) return false;
  const path = uri.slice(site.length).replace(/\/$/, "");
  const candidates = contentRoot
    ? [path, `curated/${path}`, `generated/${path.replace(/^reference\//, "")}`]
        .flatMap((p) => [p, `${p}.md`, `${p}/index.md`])
        .map((p) => join(root, contentRoot, p))
    : ["", "public", "_site", "dist", "site"]
        .flatMap((dir) => [join(root, dir, path), join(root, dir, path, "index.html")]);
  return candidates.some(
    (p) =>
      extname(p) &&
      guessContentUri(config, root, p) === uri &&
      attestationSlug(root, p, { contentRoot }) === name,
  );
}

/** Slug options from a loaded project (Helix: content_root = docs/website/content). */
export function slugOpts(project) {
  return {
    contentRoot: project?.config?.content_root,
    idKey: project?.config?.attestation_key?.frontmatter,
  };
}

/**
 * Legacy (pre-A1) attestation filename: basename minus extension.
 * Read by `verify <file>` only; status and seal report such a file as LEGACY.
 * @param {string} contentPath
 */
export function legacyAttestationName(contentPath) {
  const base = basename(contentPath).replace(/\.[^.]+$/, "") || "content";
  return `${base}.attestation.json`;
}

/**
 * Default attestation path for a content file under .innsigle/public/claims/.
 * Uses the canonical slug (project-relative path).
 * @param {string} repoRoot
 * @param {string} contentPath
 */
export function defaultAttestationPath(repoRoot, contentPath, opts = {}) {
  return join(
    repoRoot,
    PATHS.claims_dir,
    `${attestationSlug(repoRoot, contentPath, opts)}.attestation.json`,
  );
}

/**
 * Guess content URI from issuer key_url origin + relative path from repo root.
 * @param {object} config repo config
 * @param {string} repoRoot
 * @param {string} contentPath
 * @returns {string | undefined}
 */
export function guessContentUri(config, repoRoot, contentPath) {
  const keyUrl = config?.issuer?.key_url;
  if (!keyUrl) return undefined;
  // Markdown under content_root publishes at the site path, not the source path
  // (Helix / innsigle microsite). Other files keep the older origin+rel guess.
  if (config?.content_root) {
    const uri = publishedContentUri(config, repoRoot, resolve(contentPath));
    if (uri) return uri;
  }
  try {
    const origin = new URL(keyUrl).origin;
    // Resolve symlinks on both sides: on macOS /var is a symlink to
    // /private/var, so diffing an unresolved root against a resolved path
    // produced a "../../../.." chain that was then signed into the claim.
    let rel = relative(realpathish(repoRoot), realpathish(resolve(contentPath)))
      .split(sep)
      .join("/");
    // Outside the repo entirely: no derivable published location.
    if (!rel || rel.startsWith("..")) return undefined;
    // common publish trees: public/, _site/, dist/ strip for site URL
    rel = rel.replace(/^(public|_site|dist|site)\//, "");
    if (rel === "index.html") return `${origin}/`;
    if (rel.endsWith("/index.html")) {
      return `${origin}/${rel.slice(0, -"index.html".length)}`;
    }
    return `${origin}/${rel}`;
  } catch {
    return undefined;
  }
}



/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function defaultIssuerId(repoRoot) {
  const base = repoRoot.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "issuer";
  return (
    base
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "issuer"
  );
}
