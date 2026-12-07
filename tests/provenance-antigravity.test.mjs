import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  buildProvenance,
  cmdProvenanceImport,
  findAntigravityTranscripts,
  isAntigravityTranscript,
  loadJournal,
  parseJournal,
  proposeColo,
  syncProvenance,
  transformAntigravityTranscriptText,
} from "../src/provenance/index.mjs";
import { journalToJsonl, SUMMARY_MAX } from "../src/provenance/import-claude-code.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src/cli.mjs");
const FIXED = "2026-12-07T18:00:00Z";

function makeAgyLine(obj) {
  return JSON.stringify(obj);
}

function sampleAgyTranscript(contentPath) {
  const body = "# Antigravity Post\n\nFirst draft written in AGY.\n";
  return (
    [
      makeAgyLine({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-07T16:50:22Z",
        content:
          "<USER_REQUEST>\nDraft a short post with password hunter2 kept out of logs.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-07T11:50:22-05:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting Model Selection.\n</USER_SETTINGS_CHANGE>",
      }),
      makeAgyLine({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-07T16:50:25Z",
        model: "gemini-4-neon-high",
        thinking: "secret thinking that must never appear in the journal",
        tool_calls: [
          {
            name: "read_file",
            args: { Path: JSON.stringify("/Users/erik/.gemini/config/plugins/innsigle/skills/innsigle-seal/SKILL.md") },
          },
          {
            name: "read_file",
            args: { Path: JSON.stringify("/Users/erik/repo/README.md") },
          },
          {
            name: "write_file",
            args: {
              Path: JSON.stringify(contentPath),
              Content: JSON.stringify(body),
              Overwrite: "true",
            },
          },
          {
            name: "invoke_subagent",
            args: { TypeName: JSON.stringify("research"), Role: JSON.stringify("Fact Checker") },
          },
        ],
      }),
      makeAgyLine({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-07T16:50:28Z",
        content: "Tool output that must never appear in the journal",
      }),
      // System wakeup message — must NOT count as a human user_prompt
      makeAgyLine({
        step_index: 3,
        source: "SYSTEM",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-07T16:50:30Z",
        content: "<SYSTEM_MESSAGE>\nSubagent finished.\n</SYSTEM_MESSAGE>",
      }),
      makeAgyLine({
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-07T16:51:00Z",
        content: "<USER_REQUEST>\nTighten the opening sentence.\n</USER_REQUEST>",
      }),
      makeAgyLine({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-07T16:51:05Z",
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify(contentPath),
              Target: JSON.stringify("First draft written in AGY."),
              Replacement: JSON.stringify("Tight opening written in AGY."),
            },
          },
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify(contentPath),
              Edits: JSON.stringify([
                { Target: "old1", Replacement: "newer1" },
                { Target: "old2", Replacement: "newer22" },
              ]),
            },
          },
          {
            name: "run_command",
            args: { CommandLine: JSON.stringify("ls -la") },
          },
        ],
      }),
      "not json at all",
    ].join("\n") + "\n"
  );
}

describe("antigravity transcript importer", () => {
  const convPath =
    "/Users/erik/.gemini/antigravity/brain/aaaaaaaa-1111-4222-8333-444455556666/.system_generated/logs/transcript_full.jsonl";

  it("maps AGY transcript lines to valid journal v1 events with exact hi1 counts and PROV-09 redaction", () => {
    const raw = sampleAgyTranscript("posts/demo/index.qmd");
    assert.equal(isAntigravityTranscript(raw), true);

    const events = transformAntigravityTranscriptText(raw, { transcriptPath: convPath });
    const parsed = parseJournal(journalToJsonl(events));
    assert.deepEqual(parsed, events);

    assert.equal(events[0].type, "session_start");
    assert.equal(events[events.length - 1].type, "session_end");
    for (const e of events) {
      assert.equal(e.session_id, "aaaaaaaa-1111-4222-8333-444455556666");
      if (e.summary) assert.ok(e.summary.length <= SUMMARY_MAX);
    }

    const byType = (t) => events.filter((e) => e.type === t);
    const prompts = byType("user_prompt");
    assert.equal(prompts.length, 2); // system wakeup excluded
    assert.equal(prompts[0].chars, "Draft a short post with password hunter2 kept out of logs.".length);
    assert.equal(prompts[1].chars, "Tighten the opening sentence.".length);

    assert.equal(byType("assistant_turn").length, 2);
    const writes = byType("file_write");
    assert.equal(writes.length, 3);
    assert.equal(writes[0].chars_added, "# Antigravity Post\n\nFirst draft written in AGY.\n".length);
    assert.equal(writes[1].chars_removed, "First draft written in AGY.".length);
    assert.equal(writes[1].chars_added, "Tight opening written in AGY.".length);
    assert.equal(writes[2].chars_removed, "old1".length + "old2".length);
    assert.equal(writes[2].chars_added, "newer1".length + "newer22".length);

    const skills = byType("skill_call").map((s) => s.skill);
    assert.deepEqual(skills, ["innsigle-seal", "research"]);
    const tools = byType("tool_call").map((t) => t.tool);
    assert.deepEqual(tools, ["read_file", "run_command"]);
    assert.equal(byType("note").length, 1);

    // PROV-09: prompt bodies, thinking, tool outputs, and secrets never leak
    const serialized = journalToJsonl(events);
    for (const forbidden of [
      "hunter2",
      "Draft a short post",
      "Tighten the opening",
      "secret thinking",
      "Tool output that must never appear",
      "First draft written in AGY",
    ]) {
      assert.ok(!serialized.includes(forbidden), `leaked: ${forbidden}`);
    }
  });

  it("extracts run_command heredoc writes as model file_write events", () => {
    const body = "Line one\nLine two";
    const raw =
      [
        makeAgyLine({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-07T16:50:00Z",
          content: "<USER_REQUEST>Write the file</USER_REQUEST>",
        }),
        makeAgyLine({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-07T16:50:05Z",
          model: "gemini-4-neon-high",
          tool_calls: [
            {
              name: "run_command",
              args: { CommandLine: JSON.stringify(`cat > posts/demo/index.qmd <<'EOF'\n${body}\nEOF`) },
            },
          ],
        }),
      ].join("\n") + "\n";
    const events = transformAntigravityTranscriptText(raw, { sessionId: "heredoc-1" });
    const writes = events.filter((e) => e.type === "file_write");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, "posts/demo/index.qmd");
    assert.equal(writes[0].chars_added, body.length);
    assert.equal(events.filter((e) => e.type === "tool_call").length, 0);
  });

  it("produces L2 provenance with hi1 human_input and proposed colophon", () => {
    const events = transformAntigravityTranscriptText(sampleAgyTranscript("posts/demo/index.qmd"), {
      transcriptPath: convPath,
    });
    const l2 = buildProvenance(events, {
      generatedAt: FIXED,
      cwd: root,
      harness: { name: "antigravity", version: null },
    });
    assert.equal(l2.metrics.user_prompts, 2);
    assert.equal(l2.models[0].name, "gemini-4-neon-high");
    assert.ok(l2.human_input && Number.isInteger(l2.human_input.percent));
    const colo = proposeColo(l2, { provenanceDigestHex: "a".repeat(64) });
    assert.equal(colo.composition, "model-primary");
    assert.ok(colo.ingredients.some((i) => i.kind === "model" && i.name === "gemini-4-neon-high"));
    assert.ok(colo.ingredients.some((i) => i.kind === "tool" && i.name === "innsigle-seal"));
    assert.ok(colo.human_input && Number.isInteger(colo.human_input.percent));
  });

  it("cmdProvenanceImport supports `antigravity` harness", () => {
    const tmp = mkdtempSync(join(tmpdir(), "innsigle-agy-import-"));
    const input = join(tmp, "transcript_full.jsonl");
    const out = join(tmp, "journal.jsonl");
    writeFileSync(input, sampleAgyTranscript("posts/demo/index.qmd"));
    const exits = [];
    cmdProvenanceImport(["antigravity", input, "--out", out], {
      exit: (c) => exits.push(c),
      error: () => {},
    });
    assert.deepEqual(exits, [0]);
    const events = loadJournal(out);
    assert.equal(events.filter((e) => e.type === "user_prompt").length, 2);
    assert.equal(events.filter((e) => e.type === "file_write").length, 3);
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe("multi-harness provenance sync with Antigravity", () => {
  function writeAgyConversation(brainDir, id, contentPath, { truncatedOnly = false } = {}) {
    const logs = join(brainDir, id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const fullText = sampleAgyTranscript(contentPath);
    if (!truncatedOnly) {
      writeFileSync(join(logs, "transcript_full.jsonl"), fullText);
      // Put a shorter truncated version beside it to verify full is preferred
      writeFileSync(join(logs, "transcript.jsonl"), '{"step_index":0,"type":"USER_INPUT","content":""}\n');
    } else {
      writeFileSync(join(logs, "transcript.jsonl"), fullText);
    }
  }

  it("findAntigravityTranscripts prefers transcript_full.jsonl and falls back to transcript.jsonl", () => {
    const brain = mkdtempSync(join(tmpdir(), "innsigle-agy-brain-"));
    writeAgyConversation(brain, "conv-full", "posts/a.md", { truncatedOnly: false });
    writeAgyConversation(brain, "conv-short", "posts/b.md", { truncatedOnly: true });
    const found = findAntigravityTranscripts([brain]);
    assert.equal(found.length, 2);
    assert.ok(found[0].file.endsWith("conv-full/.system_generated/logs/transcript_full.jsonl"));
    assert.ok(found[1].file.endsWith("conv-short/.system_generated/logs/transcript.jsonl"));
    rmSync(brain, { recursive: true, force: true });
  });

  it("syncProvenance syncs Antigravity sessions via --harness antigravity and excludes unrelated repos", () => {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-agy-sync-"));
    const brain = mkdtempSync(join(tmpdir(), "innsigle-agy-brain2-"));
    mkdirSync(join(repo, "posts/demo"), { recursive: true });
    const target = join(repo, "posts/demo/index.qmd");
    writeFileSync(target, "# demo\n");

    writeAgyConversation(brain, "conv-match", target);
    writeAgyConversation(brain, "conv-other-repo", "/other/repo/posts/demo/index.qmd");
    writeAgyConversation(brain, "conv-mirror", join(repo, "site/posts/demo/index.qmd"));

    const res = syncProvenance({
      contentPath: target,
      harness: "antigravity",
      transcriptDir: brain,
      repoRoot: repo,
      cwd: repo,
      generatedAt: FIXED,
    });
    assert.equal(res.sessions.length, 1);
    assert.equal(res.l2.session.harness.name, "antigravity");
    assert.deepEqual(res.l2.models.map((m) => m.name), ["gemini-4-neon-high"]);
    assert.equal(res.l2.metrics.user_prompts, 2);
    assert.ok(existsSync(res.outPath));

    rmSync(repo, { recursive: true, force: true });
    rmSync(brain, { recursive: true, force: true });
  });

  it("merges Claude Code + Antigravity sessions touching the same file as harness=mixed", () => {
    const repo = mkdtempSync(join(tmpdir(), "innsigle-mixed-sync-"));
    const tdir = join(repo, "transcripts");
    mkdirSync(join(repo, "posts/demo"), { recursive: true });
    mkdirSync(tdir, { recursive: true });
    const target = join(repo, "posts/demo/index.qmd");
    writeFileSync(target, "# demo\n");

    // Claude Code flat transcript
    writeFileSync(
      join(tdir, "cc.jsonl"),
      [
        JSON.stringify({
          type: "user",
          sessionId: "cc-sess-1",
          timestamp: "2026-12-07T15:00:00Z",
          message: { role: "user", content: "Initial outline in Claude" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "cc-sess-1",
          timestamp: "2026-12-07T15:00:05Z",
          message: {
            id: "msg_1",
            role: "assistant",
            model: "claude-opus-5",
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "Write",
                input: { file_path: target, content: "# Outline\n" },
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );
    // Antigravity nested conversation under the same dir
    writeAgyConversation(tdir, "agy-sess-1", target);

    const r = spawnSync(
      process.execPath,
      [cli, "provenance", "sync", "posts/demo/index.qmd", "--transcript-dir", tdir],
      { cwd: repo, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stderr, /ok: synced 2 session\(s\)/);
    assert.match(r.stderr, /harness=mixed/);

    const l2 = JSON.parse(
      readFileSync(join(repo, ".innsigle/provenance/posts-demo-index-qmd.l2.json"), "utf8"),
    );
    assert.equal(l2.session.harness.name, "mixed");
    assert.deepEqual(
      l2.models.map((m) => m.name).sort(),
      ["claude-opus-5", "gemini-4-neon-high"],
    );
    assert.equal(l2.metrics.user_prompts, 3);

    rmSync(repo, { recursive: true, force: true });
  });
});

describe("dual-host plugin manifests", () => {
  it("root plugin.json and .claude-plugin/plugin.json match package.json version and valid AGY keys", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const agy = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"));
    const claude = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8"));

    assert.equal(agy.name, "innsigle");
    assert.equal(agy.version, pkg.version);
    assert.equal(claude.name, "innsigle");
    assert.equal(claude.version, pkg.version);
    assert.equal(claude.skills, "./skills/");

    const allowed = new Set([
      "name",
      "displayName",
      "version",
      "description",
      "author",
      "homepage",
      "repository",
      "logo",
      "suggestedPrompts",
      "disabled",
    ]);
    for (const k of Object.keys(agy)) {
      assert.ok(allowed.has(k), `unexpected top-level key in plugin.json: ${k}`);
    }
  });
});
