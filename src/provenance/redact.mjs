/**
 * Deterministic redaction for journal summaries before L2 publish.
 */
const SECRET_PATTERNS = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{10,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bop_[A-Za-z0-9_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

// Match anywhere in the string (F7): paths appear mid-text in summaries
// ("Write /home/erik/x.md"), not only as whole-string path fields.
const PATH_HOME = /\/home\/[^/\s]+/g;
const PATH_USERS = /\/Users\/[^/\s]+/g;
const PATH_WIN_USERS = /\b([A-Za-z]:[\\/])Users([\\/])[^\\/\s]+/g;

export function redactText(s) {
  if (s == null) return s;
  let out = String(s);
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  out = out.replace(PATH_HOME, "/home/[REDACTED]");
  out = out.replace(PATH_USERS, "/Users/[REDACTED]");
  out = out.replace(PATH_WIN_USERS, "$1Users$2[REDACTED]");
  return out;
}

export function redactEvent(ev) {
  const copy = { ...ev };
  if (copy.summary) copy.summary = redactText(copy.summary);
  if (copy.path) copy.path = redactText(copy.path);
  return copy;
}

export function redactEvents(events) {
  return events.map(redactEvent);
}
