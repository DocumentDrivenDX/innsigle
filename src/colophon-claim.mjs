/** Colophon claim schema (CONTRACT-001), shared by sealing and every verifier. */
import { COMPOSITIONS } from "./site-pages.mjs";

export const COLOPHON_TYPE = "https://innsigle.dev/claim/colophon/v1";
const KEY_URL_SCHEMES = ["https:", "http:", "file:"];
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * ADR-003: absolute key_url for signed claims (https production; http/file test).
 * @returns {string | null} problem, or null when acceptable
 */
export function keyUrlProblem(keyUrl) {
  if (typeof keyUrl !== "string" || !URL.canParse(keyUrl)) return "key_url must be absolute URL (ADR-003)";
  if (!KEY_URL_SCHEMES.includes(new URL(keyUrl).protocol)) {
    return "key_url scheme must be https (or http/file for tests)";
  }
  return null;
}

/** @returns {string | null} problem, or null when the payload is well formed */
export function validateColophonPayload(p) {
  if (!p || typeof p !== "object") return "payload not an object";
  if (p.innsigle !== "1") return "innsigle must be \"1\"";
  if (p.type !== COLOPHON_TYPE) return "type must be the colophon claim type";
  const urlProblem = keyUrlProblem(p.issuer?.key_url);
  if (urlProblem) return `issuer.${urlProblem}`;
  const d = p.subjects?.[0]?.digest;
  if (d?.alg !== "sha256" || typeof d.value !== "string" || !HEX64.test(d.value)) {
    return "subject digest must be sha256 hex";
  }
  if (!p.colophon || typeof p.colophon !== "object") return "colophon object missing";
  if (!COMPOSITIONS.includes(p.colophon.composition)) {
    return `colophon.composition must be one of: ${COMPOSITIONS.join(", ")}`;
  }
  return null;
}
