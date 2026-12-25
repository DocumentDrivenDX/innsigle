/**
 * The seal a rendered page may show for its source file. Shared by the
 * microsite build and the Eleventy and Astro integrations.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex } from "./crypto.mjs";
import { attestationSlug, loadProject, slugOpts } from "./config.mjs";
import { reviewStateOf, rolesForProject } from "./review.mjs";
import { checkColophonAttestation } from "./status.mjs";

function isObjectList(value) {
  return Array.isArray(value) && value.every((v) => v && typeof v === "object");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Load the claim for `sourcePath` and verify it against the issuer keys and the
 * current source bytes. A claim that fails is warned about once, with a reason.
 * `reviews` holds only reviews that verify (REVIEWED, REVIEW-STALE or
 * REVIEW-EXPIRED results of checkReview).
 *
 * @param {string} sourcePath absolute, or relative to the working directory
 * @param {{ project?: object | null, now?: number, warn?: (line: string) => void }} [opts]
 * @returns {{ ok: true, slug: string, attestation: object, keysDoc: object, reviews: object[] }
 *   | { ok: false, reason?: string }} no reason when the file simply has no claim
 */
export function loadPageSeal(sourcePath, { project = loadProject(), now = Date.now(), warn = console.error } = {}) {
  if (!project || !sourcePath || !existsSync(sourcePath)) return { ok: false };
  const refuse = (reason) => {
    warn(`innsigle: ${sourcePath}: ${reason}; no colophon rendered`);
    return { ok: false, reason };
  };
  let contentBytes;
  try {
    contentBytes = readFileSync(sourcePath);
  } catch {
    return refuse("unreadable_source");
  }
  const slug = attestationSlug(project.repoRoot, resolve(sourcePath), slugOpts(project));
  const attPath = join(project.claimsDir, `${slug}.attestation.json`);
  if (!existsSync(attPath)) return { ok: false };

  const attestation = readJson(attPath);
  const keysDoc = readJson(project.keysPath);
  if (!isObjectList(keysDoc?.keys) || !isObjectList(keysDoc.endorsements ?? [])) return refuse("unreadable_keys");
  let check;
  try {
    check = checkColophonAttestation({ attestation, keysDoc, contentBytes });
  } catch {
    return refuse("unreadable_keys");
  }
  if (!check.ok) return refuse(check.reason);
  const { results } = reviewStateOf(attestation, {
    contentDigest: sha256Hex(contentBytes),
    keysDoc,
    roles: rolesForProject(project, keysDoc),
    now,
  });
  return { ok: true, slug, attestation, keysDoc, reviews: results.filter((r) => r.state !== "REVIEW-INVALID") };
}
