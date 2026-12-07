/**
 * Antigravity (agy / IDE / Desktop App) transcript importer.
 *
 * Maps an Antigravity session transcript (transcript_full.jsonl preferred,
 * transcript.jsonl tolerated) to journal v1 events. Privacy is a hard
 * requirement (PROV-09): emitted events carry counts and derived metadata only
 * — never prompt text, thinking, tool arguments, tool outputs, or file
 * contents. Unknown or unparseable lines degrade to "note" events or are
 * skipped — never a hard failure.
 */
import { basename, dirname } from "node:path";
import { extractHeredocWrites, SUMMARY_MAX } from "./import-claude-code.mjs";
import { redactEvents } from "./redact.mjs";

const AGY_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "GENERIC"]);

function summarize(text, max = SUMMARY_MAX) {
  const oneLine = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (oneLine.length <= max) return oneLine;
  return oneLine.slice(0, max - 1) + "…";
}

/**
 * Antigravity serializes values inside `tool_calls[].args` as JSON-encoded
 * strings (e.g. `"\"/path/to/file\""`). Decode cleanly while tolerating plain
 * strings/arrays/objects if the format drifts.
 */
function decodeArg(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

/**
 * Extract only the human-typed request from an Antigravity USER_INPUT step,
 * stripping harness metadata wrappers (<ADDITIONAL_METADATA>,
 * <USER_SETTINGS_CHANGE>, <SYSTEM_MESSAGE>).
 */
export function extractAntigravityUserRequest(content) {
  if (typeof content !== "string") return "";
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
  if (match) return match[1].trim();
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/g, "")
    .trim();
}

/** Infer a conversation UUID from `.../brain/<id>/.system_generated/logs/transcript*.jsonl`. */
export function inferAntigravitySessionId(transcriptPath) {
  if (!transcriptPath) return null;
  const normalized = String(transcriptPath).replace(/\\/g, "/");
  const m = /\/brain\/([^/]+)\/\.system_generated\/logs\/[^/]+$/.exec(normalized);
  return m ? m[1] : null;
}

/** Heuristic: does raw JSONL text look like an Antigravity transcript? */
export function isAntigravityTranscript(text) {
  if (typeof text !== "string") return false;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        return typeof rec.step_index === "number" && AGY_TYPES.has(rec.type);
      }
    } catch {
      continue;
    }
  }
  return false;
}

/** Detect skill activation via `read_file` of `.../skills/<name>/SKILL.md`. */
function skillNameFromReadPath(path) {
  if (typeof path !== "string") return null;
  const normalized = path.replace(/\\/g, "/");
  if (basename(normalized) !== "SKILL.md") return null;
  const parent = basename(dirname(normalized));
  return parent && parent !== "." && parent !== "/" ? parent : null;
}

/**
 * Pure transform: Antigravity transcript lines → journal v1 events.
 *
 * @param {string[]|object[]} lines raw JSONL lines or pre-parsed records
 * @param {object} [opts]
 * @param {string} [opts.sessionId] override the session id
 * @param {string} [opts.transcriptPath] path used to infer sessionId if omitted
 * @returns {object[]} redacted journal v1 events
 */
export function transformAntigravityTranscript(lines, opts = {}) {
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line == null) continue;
    if (typeof line === "object") {
      records.push(line);
      continue;
    }
    const trimmed = String(line).trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        records.push(rec);
      } else {
        records.push({ __unparseable: true, line: i + 1 });
      }
    } catch {
      records.push({ __unparseable: true, line: i + 1 });
    }
  }

  const sessionId =
    opts.sessionId ||
    inferAntigravitySessionId(opts.transcriptPath) ||
    "unknown-session";

  const timestamps = records
    .map((r) => r.created_at)
    .filter((t) => typeof t === "string" && t);
  const firstT = timestamps[0] || "1970-01-01T00:00:00Z";
  const lastT = timestamps[timestamps.length - 1] || firstT;

  const events = [];
  let seq = 0;
  let t = firstT;
  const push = (ev) => {
    events.push({
      v: 1,
      session_id: sessionId,
      event_id: `agy-${seq}`,
      sequence: seq,
      t,
      ...ev,
    });
    seq += 1;
  };

  push({
    type: "session_start",
    actor: { kind: "system", name: "antigravity", agent_id: "antigravity" },
  });

  for (const rec of records) {
    if (typeof rec.created_at === "string" && rec.created_at) t = rec.created_at;

    if (rec.__unparseable) {
      push({
        type: "note",
        actor: { kind: "system", name: "antigravity-import" },
        summary: summarize(`unparseable transcript line ${rec.line}`),
      });
      continue;
    }

    if (rec.type === "USER_INPUT") {
      // Only explicit user messages count as human prompts (skip system wakeups).
      if (rec.source && rec.source !== "USER_EXPLICIT") continue;
      if (typeof rec.content !== "string") continue;
      if (rec.content.includes("<SYSTEM_MESSAGE>") && !rec.content.includes("<USER_REQUEST>")) {
        continue;
      }
      const trimmed = extractAntigravityUserRequest(rec.content);
      if (!trimmed) continue;
      // PROV-09: never carry prompt-body text — derived metadata only.
      push({
        type: "user_prompt",
        actor: { kind: "human", name: "operator" },
        chars: trimmed.length,
        summary: `user prompt (${trimmed.length} chars)`,
      });
      continue;
    }

    if (rec.type === "PLANNER_RESPONSE") {
      const model = rec.model || "unknown-model";
      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      push({
        type: "assistant_turn",
        actor: { kind: "model", name: model, agent_id: "antigravity" },
        model,
        summary: summarize(`assistant turn: ${toolCalls.length} tool_call(s)`),
      });

      for (const call of toolCalls) {
        if (!call || !call.name) continue;
        const args = call.args && typeof call.args === "object" ? call.args : {};

        if (call.name === "write_file") {
          const path = decodeArg(args.Path);
          if (typeof path !== "string" || !path) continue;
          const content = decodeArg(args.Content);
          const added = typeof content === "string" ? content.length : null;
          push({
            type: "file_write",
            actor: { kind: "model", name: model, agent_id: "antigravity" },
            model,
            path,
            by: "model",
            role: "primary-output",
            ...(added !== null ? { chars_added: added } : {}),
            summary: summarize(`write_file ${path}`),
          });
        } else if (call.name === "edit_file") {
          const path = decodeArg(args.Path);
          if (typeof path !== "string" || !path) continue;
          const edits = decodeArg(args.Edits);
          let added = null;
          let removed = null;
          if (Array.isArray(edits) && edits.length > 0) {
            let addSum = 0;
            let remSum = 0;
            let hasAdd = false;
            let hasRem = false;
            for (const ed of edits) {
              if (ed && typeof ed.Replacement === "string") {
                addSum += ed.Replacement.length;
                hasAdd = true;
              }
              if (ed && typeof ed.Target === "string") {
                remSum += ed.Target.length;
                hasRem = true;
              }
            }
            if (hasAdd) added = addSum;
            if (hasRem) removed = remSum;
          } else {
            const replacement = decodeArg(args.Replacement);
            const target = decodeArg(args.Target);
            if (typeof replacement === "string") added = replacement.length;
            if (typeof target === "string") removed = target.length;
          }
          push({
            type: "file_write",
            actor: { kind: "model", name: model, agent_id: "antigravity" },
            model,
            path,
            by: "model",
            role: "primary-output",
            ...(added !== null ? { chars_added: added } : {}),
            ...(removed !== null ? { chars_removed: removed } : {}),
            summary: summarize(`edit_file ${path}`),
          });
        } else if (call.name === "run_command") {
          const command = decodeArg(args.CommandLine);
          const heredocs = typeof command === "string" ? extractHeredocWrites(command) : [];
          if (heredocs.length) {
            for (const w of heredocs) {
              push({
                type: "file_write",
                actor: { kind: "model", name: model, agent_id: "antigravity" },
                model,
                path: w.path,
                by: "model",
                role: "primary-output",
                chars_added: w.chars,
                summary: summarize(`run_command heredoc ${w.append ? ">>" : ">"} ${w.path}`),
              });
            }
          } else {
            push({
              type: "tool_call",
              actor: { kind: "tool", name: "run_command" },
              tool: "run_command",
              role: "tool",
              summary: "tool: run_command",
            });
          }
        } else if (call.name === "invoke_subagent") {
          const typeName = decodeArg(args.TypeName);
          const skill = typeof typeName === "string" && typeName ? typeName : "invoke_subagent";
          push({
            type: "skill_call",
            actor: { kind: "skill", name: skill },
            skill,
            role: "skill",
            summary: summarize(`skill: ${skill}`),
          });
        } else if (call.name === "read_file") {
          const path = decodeArg(args.Path);
          const skill = skillNameFromReadPath(path);
          if (skill) {
            push({
              type: "skill_call",
              actor: { kind: "skill", name: skill },
              skill,
              role: "skill",
              summary: summarize(`skill: ${skill}`),
            });
          } else {
            push({
              type: "tool_call",
              actor: { kind: "tool", name: "read_file" },
              tool: "read_file",
              role: "tool",
              summary: "tool: read_file",
            });
          }
        } else {
          push({
            type: "tool_call",
            actor: { kind: "tool", name: call.name },
            tool: call.name,
            role: "tool",
            summary: summarize(`tool: ${call.name}`),
          });
        }
      }
      continue;
    }

    // GENERIC (tool outputs) and any unknown record types carry no provenance
    // facts we emit; skip tolerantly (PROV-09: never carry tool outputs).
  }

  t = lastT >= t ? lastT : t;
  push({
    type: "session_end",
    actor: { kind: "system", name: "antigravity", agent_id: "antigravity" },
  });

  return redactEvents(events);
}

/** Convenience: raw Antigravity transcript text → journal events. */
export function transformAntigravityTranscriptText(text, opts = {}) {
  return transformAntigravityTranscript(String(text).replace(/\r\n/g, "\n").split("\n"), opts);
}
