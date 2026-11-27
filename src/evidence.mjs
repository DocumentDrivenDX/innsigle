/**
 * Evidence ledgers (CONTRACT-001 v1.3, ADR-006).
 *
 * A ledger is another tool's per-unit record of what stands behind a document:
 * each unit carries named labels and character counts. Innsigle does not
 * interpret the labels. It checks that the ledger names the sealed bytes and
 * that its totals recount from its own units, then signs the totals and the
 * ledger's digest. That says who vouched for the counts, not that any label is
 * right: composition, not verdict.
 */
import { readFileSync } from "node:fs";
import { jcs } from "./canonical.mjs";
import { sha256Hex } from "./crypto.mjs";

export const EVIDENCE_LEDGER = "evidence-ledger/1";

/** Label names, values and schema ids are printed by verify, so they stay plain. */
const NAME = /^[a-z0-9][a-z0-9_./-]{0,63}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isName = (v) => typeof v === "string" && NAME.test(v);

class EvidenceError extends Error {}
const fail = (message) => {
  throw new EvidenceError(`evidence: ${message}`);
};

/** Recount units. Objects have no prototype so that any plain name is a safe key. */
export function totalsOf(units) {
  const chars = Object.create(null);
  const labels = Object.create(null);
  for (const unit of units) {
    for (const [name, n] of Object.entries(unit.chars)) chars[name] = (chars[name] ?? 0) + n;
    for (const [name, value] of Object.entries(unit.labels)) {
      labels[name] ??= Object.create(null);
      labels[name][value] = (labels[name][value] ?? 0) + 1;
    }
  }
  return { units: units.length, chars, labels };
}

/** Throws unless the ledger is well formed and its totals recount. */
export function checkLedger(ledger) {
  if (!isRecord(ledger) || ledger.ledger !== EVIDENCE_LEDGER) fail(`ledger must be ${EVIDENCE_LEDGER}`);
  if (!isName(ledger.schema)) fail("schema must be a plain identifier");
  const { subjects, units, totals } = ledger;
  if (!Array.isArray(subjects) || !subjects.length || !subjects.every((s) => isRecord(s) && DIGEST.test(s.sha256))) {
    fail("subjects must be a non-empty list, each with a sha256");
  }
  if (!Array.isArray(units)) fail("units must be a list");
  const ids = new Set();
  for (const unit of units) {
    if (!isRecord(unit) || typeof unit.id !== "string" || !unit.id || ids.has(unit.id)) fail("each unit needs its own id");
    ids.add(unit.id);
    if (!isRecord(unit.labels) || !Object.entries(unit.labels).every(([k, v]) => isName(k) && isName(v))) {
      fail(`unit ${ids.size}: labels must map plain names to plain values`);
    }
    if (!isRecord(unit.chars) || !Object.entries(unit.chars).every(([k, v]) => isName(k) && isCount(v))) {
      fail(`unit ${ids.size}: chars must map plain names to counts`);
    }
  }
  if (!isRecord(totals) || jcs(totals) !== jcs(totalsOf(units))) fail("totals do not recount from the units");
}

/** Read a ledger file, check it, and require that it names the content digest. */
export function readEvidence(path, contentDigest) {
  let bytes;
  let ledger;
  try {
    bytes = readFileSync(path);
    ledger = JSON.parse(bytes.toString("utf8"));
  } catch {
    fail(`cannot read ${path} as JSON`);
  }
  checkLedger(ledger);
  if (!ledger.subjects.some((s) => s.sha256 === contentDigest)) {
    fail("the ledger does not name this content (rebuild it for these bytes)");
  }
  return { ledger, digest: sha256Hex(bytes) };
}

/** The signed summary a colophon carries. */
export function evidenceSummary(path, contentDigest, uri) {
  const { ledger, digest } = readEvidence(path, contentDigest);
  return {
    ledger: EVIDENCE_LEDGER,
    schema: ledger.schema,
    digest: { alg: "sha256", value: digest },
    totals: ledger.totals,
    ...(uri ? { uri } : {}),
  };
}

/** Throws unless the file is the signed ledger and agrees with the signed summary. */
export function checkEvidence(summary, path, contentDigest) {
  const { ledger, digest } = readEvidence(path, contentDigest);
  if (digest !== summary?.digest?.value) fail("the file is not the ledger the claim signed (digest differs)");
  if (ledger.schema !== summary.schema || jcs(ledger.totals) !== jcs(summary.totals)) {
    fail("the signed summary differs from the ledger");
  }
}

/**
 * A colophon may get evidence only from a ledger file read at seal time, so a
 * hand-written summary is refused.
 */
export function attachEvidence(colophon, { path, uri, contentDigest }) {
  if (colophon.evidence !== undefined) fail("a colophon file must not carry evidence; pass --evidence <ledger.json>");
  if (path) colophon.evidence = evidenceSummary(path, contentDigest, uri);
  return colophon;
}

const plain = (v) => (isName(v) ? v : "?");

/**
 * Lines for verify. Counts are always given with their total. Values come from
 * a signed payload, which may not come from this tool, so each is filtered.
 */
export function evidenceLines(summary, checked) {
  const totals = isRecord(summary?.totals) ? summary.totals : {};
  const of = isCount(totals.units) ? totals.units : "?";
  const lines = [
    `evidence=${plain(summary?.schema)} units=${of} (${checked ? "ledger checked: digest, subject, totals" : "declared; ledger not checked, pass --evidence <file>"})`,
  ];
  for (const [label, counts] of Object.entries(isRecord(totals.labels) ? totals.labels : {}).sort()) {
    if (!isRecord(counts)) continue;
    const parts = Object.entries(counts).sort().map(([v, n]) => `${plain(v)} ${isCount(n) ? n : "?"}`);
    lines.push(`evidence.${plain(label)}: ${parts.join(", ")} (of ${of})`);
  }
  return lines;
}
