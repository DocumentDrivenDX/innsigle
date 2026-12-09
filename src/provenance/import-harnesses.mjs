/**
 * Multi-harness transcript importers: Codex CLI, Cursor, Gemini CLI, OpenCode.
 *
 * All importers uphold PROV-09 strictly: emitted journal v1 events contain
 * counts, tool names, and redacted paths only — never message bodies, tool
 * arguments, tool outputs, or file contents. Unknown or drifted records
 * degrade gracefully and never throw.
 */
import { extractHeredocWrites } from "./import-claude-code.mjs";
import { redactEvents } from "./redact.mjs";

const SYNTHETIC_EPOCH_MS = Date.parse("1970-01-01T00:00:00Z");

function normIso(ts, fallbackSeq) {
  if (typeof ts === "string" && ts.trim()) {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
  }
  if (typeof ts === "number" && Number.isFinite(ts)) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return new Date(SYNTHETIC_EPOCH_MS + fallbackSeq * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseRecords(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  // Single JSON document (e.g. Gemini CLI session-*.json, Cursor/OpenCode export)
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object") return [parsed];
    } catch {
      /* fall through to JSONL */
    }
  }
  const out = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t);
      if (rec && typeof rec === "object") out.push(rec);
    } catch {
      /* ignore unparseable line */
    }
  }
  return out;
}

/** Extract added/removed char counts from an `apply_patch` unified patch string. */
function parseApplyPatchWrites(patchText) {
  const writes = [];
  if (typeof patchText !== "string") return writes;
  let current = null;
  const flush = () => {
    if (current && current.path) writes.push(current);
    current = null;
  };
  for (const line of patchText.replace(/\r\n/g, "\n").split("\n")) {
    const addM = line.match(/^\*\*\* (?:Add|Update) File:\s*(.+)$/);
    if (addM) {
      flush();
      current = { path: addM[1].trim(), charsAdded: 0, charsRemoved: 0 };
      continue;
    }
    const delM = line.match(/^\*\*\* Delete File:\s*(.+)$/);
    if (delM) {
      flush();
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.charsAdded += line.length - 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.charsRemoved += line.length - 1;
    }
  }
  flush();
  return writes;
}

function modelActor(modelName, fallbackName) {
  const m = String(modelName || "").trim();
  if (!m) return { kind: "model", name: fallbackName };
  if (/claude/i.test(m)) return { kind: "model", name: "Claude", version: m };
  if (/gemini/i.test(m)) return { kind: "model", name: "Gemini", version: m };
  if (/gpt|codex|o1|o3|o4/i.test(m)) return { kind: "model", name: "Codex", version: m };
  return { kind: "model", name: m };
}

function safeJsonParse(v) {
  if (typeof v !== "string") return v && typeof v === "object" ? v : {};
  try {
    return JSON.parse(v);
  } catch {
    return {};
  }
}

function extractText(val) {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((b) => (typeof b === "string" ? b : b?.text || b?.input_text || b?.output_text || ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function emitShellWrites({ emit, ts, actor, command, toolName }) {
  const heredocs = extractHeredocWrites(command);
  if (heredocs.length) {
    for (const hw of heredocs) {
      emit({
        ts,
        type: "file_write",
        actor,
        by: "model",
        path: hw.path,
        chars_added: hw.chars,
        summary: `${toolName} heredoc ${hw.path}`,
      });
    }
  } else {
    emit({
      ts,
      type: "tool_call",
      actor,
      tool: toolName,
      summary: `tool ${toolName}`,
    });
  }
}

function makeEmitter(getSessionId, events) {
  let seq = 0;
  return (ev) => {
    const sid = getSessionId();
    const { ts, ...rest } = ev;
    const out = {
      v: 1,
      session_id: sid,
      event_id: `ev-${seq}`,
      sequence: seq,
      t: ts,
      ...rest,
    };
    if (!out.model && out.actor?.kind === "model" && out.actor?.name) {
      out.model = out.actor.name;
    }
    seq += 1;
    events.push(out);
  };
}

// ─── Codex CLI ─────────────────────────────────────────────────────────────

export function isCodexTranscript(raw) {
  const head = String(raw || "").slice(0, 4096);
  return (
    /"type"\s*:\s*"(?:session_meta|response_item|event_msg)"/.test(head) &&
    (/"payload"\s*:/.test(head) || /"originator"\s*:\s*"codex/i.test(head))
  );
}

/**
 * Import an OpenAI Codex CLI session transcript (JSONL) into journal v1 events.
 */
export function transformCodexTranscriptText(raw, opts = {}) {
  const records = parseRecords(raw);
  let sessionId = opts.sessionId || "codex-session";
  let model = "Codex";
  const events = [];
  const emit = makeEmitter(() => sessionId, events);

  for (const rec of records) {
    const ts = normIso(rec.timestamp || rec.ts, events.length + 1);
    if (rec.type === "session_meta") {
      if (!opts.sessionId && rec.payload?.id) sessionId = String(rec.payload.id);
      if (rec.payload?.model) model = String(rec.payload.model);
      continue;
    }
    if (rec.type === "turn_context" && rec.payload?.model) {
      model = String(rec.payload.model);
      continue;
    }
    const p = rec.payload || rec;
    if (rec.type === "event_msg" && p?.type === "user_message") {
      const txt = extractText(p.message || p.text).trim();
      if (txt) {
        emit({
          ts,
          type: "user_prompt",
          actor: { kind: "human", name: "operator" },
          chars: txt.length,
          summary: `user prompt (${txt.length} chars)`,
        });
      }
      continue;
    }
    if (rec.type === "response_item") {
      const actor = modelActor(p.model || model, "Codex");
      if (p.type === "message" && p.role === "user") {
        const txt = extractText(p.content).trim();
        if (txt) {
          emit({
            ts,
            type: "user_prompt",
            actor: { kind: "human", name: "operator" },
            chars: txt.length,
            summary: `user prompt (${txt.length} chars)`,
          });
        }
      } else if (p.type === "message" && p.role === "assistant") {
        const txt = extractText(p.content).trim();
        emit({
          ts,
          type: "assistant_turn",
          actor,
          summary: `assistant turn (${txt.length} chars)`,
        });
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        const name = String(p.name || "tool");
        const args = safeJsonParse(p.arguments ?? p.input);
        if (name === "apply_patch") {
          const patchStr = typeof p.input === "string" ? p.input : args.patch || args.input || "";
          const writes = parseApplyPatchWrites(patchStr);
          for (const w of writes) {
            emit({
              ts,
              type: "file_write",
              actor,
              by: "model",
              path: w.path,
              chars_added: w.charsAdded,
              chars_removed: w.charsRemoved,
              summary: `apply_patch ${w.path}`,
            });
          }
          if (!writes.length) {
            emit({ ts, type: "tool_call", actor, tool: name, summary: "tool apply_patch" });
          }
        } else if (name === "shell" || name === "shell_command" || name === "exec_command") {
          const cmd = Array.isArray(args.command)
            ? args.command.join(" ")
            : String(args.command || args.cmd || "");
          emitShellWrites({ emit, ts, actor, command: cmd, toolName: name });
        } else if (/write|edit/i.test(name) && (args.path || args.file_path)) {
          const path = String(args.path || args.file_path);
          const content = String(args.content ?? args.new_string ?? "");
          const old = String(args.old_string ?? "");
          emit({
            ts,
            type: "file_write",
            actor,
            by: "model",
            path,
            chars_added: content.length,
            ...(old ? { chars_removed: old.length } : {}),
            summary: `${name} ${path}`,
          });
        } else {
          emit({ ts, type: "tool_call", actor, tool: name, summary: `tool ${name}` });
        }
      }
    }
  }
  return redactEvents(events);
}

// ─── Cursor ────────────────────────────────────────────────────────────────

export function isCursorTranscript(raw) {
  const head = String(raw || "").slice(0, 4096);
  return /"composerId"|"toolFormerData"|"bubbleId"/.test(head);
}

/**
 * Import a Cursor composer/agent transcript (JSON or JSONL) into journal v1 events.
 */
export function transformCursorTranscriptText(raw, opts = {}) {
  const records = parseRecords(raw);
  let sessionId = opts.sessionId || "cursor-session";
  const events = [];
  const emit = makeEmitter(() => sessionId, events);

  const items = [];
  for (const rec of records) {
    if (!opts.sessionId && (rec.composerId || rec.sessionId || rec.id)) {
      sessionId = String(rec.composerId || rec.sessionId || rec.id);
    }
    if (Array.isArray(rec.conversation)) items.push(...rec.conversation);
    else if (Array.isArray(rec.messages)) items.push(...rec.messages);
    else items.push(rec);
  }

  for (const msg of items) {
    const ts = normIso(msg.timestamp || msg.createdAt || msg.ts, events.length + 1);
    const role = msg.role || (msg.type === 1 ? "user" : msg.type === 2 ? "assistant" : "");
    const actor = modelActor(msg.model || msg.modelName, "Cursor");
    if (role === "user") {
      const txt = extractText(msg.text || msg.content).trim();
      if (txt) {
        emit({
          ts,
          type: "user_prompt",
          actor: { kind: "human", name: "operator" },
          chars: txt.length,
          summary: `user prompt (${txt.length} chars)`,
        });
      }
      continue;
    }
    if (role === "assistant") {
      const txt = extractText(msg.text || msg.content).trim();
      if (txt) {
        emit({ ts, type: "assistant_turn", actor, summary: `assistant turn (${txt.length} chars)` });
      }
    }
    const tools = [];
    if (msg.toolFormerData) tools.push(msg.toolFormerData);
    if (Array.isArray(msg.toolCalls)) tools.push(...msg.toolCalls);
    for (const tc of tools) {
      const name = String(tc.name || tc.toolName || "tool");
      const params = safeJsonParse(tc.rawArgs ?? tc.params ?? tc.arguments ?? tc.input);
      const path = params.target_file || params.path || params.file_path || params.relative_workspace_path;
      if (/edit|write|create|patch/i.test(name) && path) {
        const added = String(params.code_edit ?? params.content ?? params.new_string ?? params.contents ?? "");
        const removed = String(params.old_string ?? "");
        emit({
          ts,
          type: "file_write",
          actor,
          by: "model",
          path: String(path),
          chars_added: added.length,
          ...(removed ? { chars_removed: removed.length } : {}),
          summary: `${name} ${path}`,
        });
      } else if (/terminal|shell|bash|run/i.test(name) && params.command) {
        emitShellWrites({ emit, ts, actor, command: String(params.command), toolName: name });
      } else {
        emit({ ts, type: "tool_call", actor, tool: name, summary: `tool ${name}` });
      }
    }
  }
  return redactEvents(events);
}

// ─── Gemini CLI ────────────────────────────────────────────────────────────

export function isGeminiCliTranscript(raw) {
  const head = String(raw || "").slice(0, 4096);
  return (
    /"messages"\s*:\s*\[/.test(head) &&
    (/"type"\s*:\s*"gemini"/.test(head) || /"projectHash"\s*:/.test(head))
  );
}

/**
 * Import a Gemini CLI chat session JSON (`~/.gemini/tmp/.../chats/session-*.json`)
 * or JSONL into journal v1 events.
 */
export function transformGeminiTranscriptText(raw, opts = {}) {
  const records = parseRecords(raw);
  let sessionId = opts.sessionId || "gemini-session";
  const events = [];
  const emit = makeEmitter(() => sessionId, events);

  const messages = [];
  for (const rec of records) {
    if (!opts.sessionId && rec.sessionId) sessionId = String(rec.sessionId);
    if (Array.isArray(rec.messages)) messages.push(...rec.messages);
    else messages.push(rec);
  }

  for (const msg of messages) {
    const ts = normIso(msg.timestamp || msg.ts, events.length + 1);
    const kind = String(msg.type || msg.role || "").toLowerCase();
    if (kind === "user") {
      const txt = extractText(msg.content).trim();
      if (txt) {
        emit({
          ts,
          type: "user_prompt",
          actor: { kind: "human", name: "operator" },
          chars: txt.length,
          summary: `user prompt (${txt.length} chars)`,
        });
      }
      continue;
    }
    const actor = modelActor(msg.model, "Gemini");
    if (kind === "gemini" || kind === "model" || kind === "assistant") {
      const txt = extractText(msg.content).trim();
      emit({ ts, type: "assistant_turn", actor, summary: `assistant turn (${txt.length} chars)` });
    }
    for (const tc of msg.toolCalls || []) {
      const name = String(tc.name || "tool");
      const args = safeJsonParse(tc.args ?? tc.arguments);
      const path = args.file_path || args.path || args.target_file;
      if (/write|replace|edit/i.test(name) && path) {
        const added = String(args.content ?? args.new_string ?? "");
        const removed = String(args.old_string ?? "");
        emit({
          ts,
          type: "file_write",
          actor,
          by: "model",
          path: String(path),
          chars_added: added.length,
          ...(removed ? { chars_removed: removed.length } : {}),
          summary: `${name} ${path}`,
        });
      } else if (/shell|bash|run/i.test(name) && args.command) {
        emitShellWrites({ emit, ts, actor, command: String(args.command), toolName: name });
      } else {
        emit({ ts, type: "tool_call", actor, tool: name, summary: `tool ${name}` });
      }
    }
  }
  return redactEvents(events);
}

// ─── OpenCode ──────────────────────────────────────────────────────────────

export function isOpenCodeTranscript(raw) {
  const head = String(raw || "").slice(0, 4096);
  return /"info"\s*:\s*\{[\s\S]{0,400}"sessionID"|"parts"\s*:\s*\[[\s\S]{0,400}"tool"/.test(head);
}

/**
 * Import an OpenCode session export (JSON or JSONL) into journal v1 events.
 */
export function transformOpenCodeTranscriptText(raw, opts = {}) {
  const records = parseRecords(raw);
  let sessionId = opts.sessionId || "opencode-session";
  const events = [];
  const emit = makeEmitter(() => sessionId, events);

  const messages = [];
  for (const rec of records) {
    if (!opts.sessionId && (rec.id || rec.sessionID || rec.info?.sessionID)) {
      sessionId = String(rec.sessionID || rec.info?.sessionID || rec.id);
    }
    if (Array.isArray(rec.messages)) messages.push(...rec.messages);
    else messages.push(rec);
  }

  for (const msg of messages) {
    const info = msg.info || msg;
    const ts = normIso(info.time?.created || info.timestamp || msg.ts, events.length + 1);
    const role = String(info.role || "").toLowerCase();
    const actor = modelActor(info.modelID || info.model, "OpenCode");
    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    const textParts = parts
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join(" ");
    const fallbackText = extractText(msg.content || msg.text);
    const txt = (textParts || fallbackText).trim();

    if (role === "user") {
      if (txt) {
        emit({
          ts,
          type: "user_prompt",
          actor: { kind: "human", name: "operator" },
          chars: txt.length,
          summary: `user prompt (${txt.length} chars)`,
        });
      }
      continue;
    }
    if (role === "assistant") {
      emit({ ts, type: "assistant_turn", actor, summary: `assistant turn (${txt.length} chars)` });
    }
    for (const part of parts) {
      if (part?.type !== "tool" && part?.type !== "tool-invocation") continue;
      const name = String(part.tool || part.toolName || "tool");
      const input = safeJsonParse(part.state?.input ?? part.input ?? part.args);
      const path = input.filePath || input.file_path || input.path;
      if (/write|edit|patch/i.test(name) && path) {
        const added = String(input.content ?? input.newString ?? input.new_string ?? "");
        const removed = String(input.oldString ?? input.old_string ?? "");
        emit({
          ts,
          type: "file_write",
          actor,
          by: "model",
          path: String(path),
          chars_added: added.length,
          ...(removed ? { chars_removed: removed.length } : {}),
          summary: `${name} ${path}`,
        });
      } else if (/bash|shell/i.test(name) && input.command) {
        emitShellWrites({ emit, ts, actor, command: String(input.command), toolName: name });
      } else {
        emit({ ts, type: "tool_call", actor, tool: name, summary: `tool ${name}` });
      }
    }
  }
  return redactEvents(events);
}

/** Pluggable registry of extra harness importers. */
export const EXTRA_HARNESS_IMPORTERS = {
  codex: transformCodexTranscriptText,
  cursor: transformCursorTranscriptText,
  gemini: transformGeminiTranscriptText,
  opencode: transformOpenCodeTranscriptText,
};

/** Detect which extra harness produced a transcript, or null if unknown. */
export function detectExtraHarness(raw) {
  if (isCodexTranscript(raw)) return "codex";
  if (isCursorTranscript(raw)) return "cursor";
  if (isGeminiCliTranscript(raw)) return "gemini";
  if (isOpenCodeTranscript(raw)) return "opencode";
  return null;
}
