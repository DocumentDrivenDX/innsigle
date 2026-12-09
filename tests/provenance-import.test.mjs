import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJournal, loadJournal, buildProvenance, proposeColo } from "../src/provenance/index.mjs";
import {
  transformTranscriptText,
  journalToJsonl,
  cmdProvenanceImport,
  extractHeredocWrites,
  SUMMARY_MAX,
} from "../src/provenance/import-claude-code.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "tests/fixtures/provenance/claude-code-transcript.jsonl");
const FIXED = "2026-09-03T12:00:00Z";

const fixtureText = readFileSync(fixture, "utf8");

describe("claude-code transcript importer (PLAN-001 B1)", () => {
  it("maps transcript lines to valid journal v1 events (round-trip)", () => {
    const events = transformTranscriptText(fixtureText);
    // parseJournal validates every event; round-trip must be lossless.
    const parsed = parseJournal(journalToJsonl(events));
    assert.equal(parsed.length, events.length);
    assert.deepEqual(parsed, events);

    assert.equal(events[0].type, "session_start");
    assert.equal(events[events.length - 1].type, "session_end");
    events.forEach((e, i) => assert.equal(e.sequence, i));
    for (const e of events) {
      assert.equal(e.session_id, "0f0f0f0f-1111-4222-8333-444455556666");
      assert.ok(e.t);
    }

    const byType = (t) => events.filter((e) => e.type === t);
    assert.equal(byType("user_prompt").length, 3); // meta + command wrapper + tool_result lines excluded
    assert.equal(byType("assistant_turn").length, 5); // streamed records sharing message.id collapse to one turn
    assert.equal(byType("file_write").length, 3); // Write, Edit, Write
    assert.equal(byType("tool_call").length, 1); // Bash
    assert.equal(byType("skill_call").length, 1); // Skill → sloptimizer
    assert.equal(byType("note").length, 1); // unparseable line degrades, never fails

    for (const w of byType("file_write")) {
      assert.equal(w.path, "posts/demo/index.qmd");
      assert.equal(w.by, "model");
      assert.equal(w.actor.kind, "model");
      assert.equal(w.model, "claude-opus-5");
    }
    assert.equal(byType("skill_call")[0].skill, "sloptimizer");
    assert.equal(byType("tool_call")[0].tool, "Bash");
    for (const p of byType("user_prompt")) assert.equal(p.actor.kind, "human");
  });

  it("emits summaries/counts only, truncated (PROV-09)", () => {
    const events = transformTranscriptText(fixtureText);
    for (const e of events) {
      if (e.summary) assert.ok(e.summary.length <= SUMMARY_MAX, `summary too long: ${e.summary}`);
    }
    const serialized = journalToJsonl(events);
    // Bodies, tool inputs/outputs, meta content never cross into the journal.
    assert.ok(!serialized.includes("must never appear in the journal"));
    // Prompt bodies never enter the journal at all (F6/F11): user_prompt
    // events carry derived metadata only — not even a truncated prefix, and
    // short prompts never land verbatim either.
    assert.ok(!serialized.includes("Draft a short demo post"));
    assert.ok(!serialized.includes("Tighten the intro paragraph"));
    assert.ok(!serialized.includes("Continue and finalize the demo post"));
    for (const e of events.filter((ev) => ev.type === "user_prompt")) {
      assert.match(e.summary, /^user prompt \(\d+ chars\)$/);
    }
  });

  it("user prompts with secrets never leak into the journal (F6/F11)", () => {
    const secretPrompt =
      "use password hunter2 for the staging db, then draft the post";
    const line = JSON.stringify({
      type: "user",
      sessionId: "0f0f0f0f-1111-4222-8333-444455556666",
      message: { role: "user", content: secretPrompt },
      timestamp: "2026-09-03T10:00:00.000Z",
    });
    const events = transformTranscriptText(line + "\n");
    const prompts = events.filter((e) => e.type === "user_prompt");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].summary, `user prompt (${secretPrompt.length} chars)`);
    assert.ok(!journalToJsonl(events).includes("hunter2"));
  });

  it("golden: buildProvenance on imported events reports the session facts", () => {
    const events = transformTranscriptText(fixtureText);
    const l2 = buildProvenance(events, {
      generatedAt: FIXED,
      cwd: root,
      generator: { name: "innsigle-provenance", version: "0.1.0", uri: null },
    });
    assert.equal(l2.metrics.user_prompts, 3);
    assert.equal(l2.metrics.assistant_turns, 5);
    assert.equal(l2.metrics.tool_calls, 1);
    assert.equal(l2.metrics.skill_invocations, 1);
    assert.equal(l2.metrics.files_touched, 1);
    assert.deepEqual(
      l2.models.map((m) => m.name),
      ["claude-opus-5"],
    );
    assert.equal(l2.artifacts.length, 1);
    assert.equal(l2.artifacts[0].path, "posts/demo/index.qmd");
    assert.equal(l2.artifacts[0].by, "model");
    assert.equal(l2.composition_suggestion, "model-primary");
    assert.equal(l2.session.id, "0f0f0f0f-1111-4222-8333-444455556666");
  });

  it("proposeColo on the imported L2 names the model, tool, and skill", () => {
    const events = transformTranscriptText(fixtureText);
    const l2 = buildProvenance(events, { generatedAt: FIXED, cwd: root });
    const colo = proposeColo(l2, { provenanceDigestHex: "c".repeat(64) });
    assert.equal(colo.composition, "model-primary");
    assert.ok(colo.ingredients.some((i) => i.kind === "model" && i.name === "claude-opus-5"));
    assert.ok(colo.ingredients.some((i) => i.kind === "tool" && i.name === "sloptimizer"));
    assert.ok(colo.ingredients.some((i) => i.kind === "tool" && i.name === "Bash"));
    assert.ok(colo.ingredients.some((i) => i.kind === "human"));
    assert.match(colo.notes, /user_prompts=3/);
  });

  it("never hard-fails on drifted or garbage input", () => {
    const events = transformTranscriptText('{"type":"mystery-record"}\nnot json at all\n');
    assert.equal(events[0].type, "session_start");
    assert.equal(events[events.length - 1].type, "session_end");
    assert.ok(events.some((e) => e.type === "note"));
    // Still a valid journal even with no recognizable messages.
    parseJournal(journalToJsonl(events));
  });

  it("cmdProvenanceImport writes a loadable journal with --out", () => {
    const tmp = join(root, ".tmp-test-import");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const out = join(tmp, "journal.jsonl");
    const exits = [];
    const errs = [];
    cmdProvenanceImport(["claude-code", fixture, "--out", out], {
      exit: (code) => exits.push(code),
      error: (m) => errs.push(m),
    });
    assert.deepEqual(exits, [0]);
    const events = loadJournal(out);
    assert.equal(events[0].type, "session_start");
    assert.equal(events.filter((e) => e.type === "user_prompt").length, 3);
    assert.ok(errs.some((m) => /imported \d+ events/.test(m)));
    rmSync(tmp, { recursive: true, force: true });
  });

  it("cmdProvenanceImport rejects unknown harness with usage exit", () => {
    const exits = [];
    const errs = [];
    cmdProvenanceImport(["unknown-harness", "whatever.jsonl"], {
      exit: (code) => exits.push(code),
      error: (m) => errs.push(m),
    });
    assert.deepEqual(exits, [1]);
    assert.ok(errs.length >= 1);
  });
});

describe("hi1 evidence fields from the importer (M2)", () => {
  it("user_prompt events carry chars matching the summary count", () => {
    const events = transformTranscriptText(fixtureText);
    const prompts = events.filter((e) => e.type === "user_prompt");
    assert.ok(prompts.length >= 1);
    for (const p of prompts) {
      assert.ok(Number.isInteger(p.chars) && p.chars > 0);
      assert.equal(p.summary, `user prompt (${p.chars} chars)`);
    }
  });

  it("file_write events carry exact chars_added/chars_removed from tool inputs", () => {
    // Derive expectations straight from the fixture's tool_use blocks.
    const expected = [];
    for (const line of fixtureText.split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const content = rec?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b?.type !== "tool_use" || !["Write", "Edit", "NotebookEdit"].includes(b.name)) continue;
        const input = b.input || {};
        expected.push({
          added:
            typeof input.content === "string" ? input.content.length
            : typeof input.new_string === "string" ? input.new_string.length
            : typeof input.new_source === "string" ? input.new_source.length
            : null,
          removed: typeof input.old_string === "string" ? input.old_string.length : null,
        });
      }
    }
    const writes = transformTranscriptText(fixtureText).filter((e) => e.type === "file_write");
    assert.equal(writes.length, expected.length);
    writes.forEach((w, i) => {
      assert.equal(w.chars_added, expected[i].added ?? undefined);
      assert.equal(w.chars_removed, expected[i].removed ?? undefined);
    });
    // The fixture must actually exercise both fields.
    assert.ok(writes.some((w) => Number.isInteger(w.chars_added)));
    assert.ok(writes.some((w) => Number.isInteger(w.chars_removed)));
  });

  it("system-reminder text never counts as human prompt chars", () => {
    const mk = (content) =>
      JSON.stringify({
        type: "user",
        sessionId: "0f0f0f0f-1111-4222-8333-444455556666",
        message: { role: "user", content },
        timestamp: "2026-09-03T10:00:00.000Z",
      });
    // Reminder appended to a real prompt: only the human part is counted.
    const both = transformTranscriptText(
      mk("Real prompt<system-reminder>injected context, not typed</system-reminder>") + "\n",
    ).filter((e) => e.type === "user_prompt");
    assert.equal(both.length, 1);
    assert.equal(both[0].chars, "Real prompt".length);
    // Reminder-only injection: no user_prompt at all.
    const only = transformTranscriptText(
      mk("<system-reminder>injected context, not typed</system-reminder>") + "\n",
    ).filter((e) => e.type === "user_prompt");
    assert.equal(only.length, 0);
  });
});

/** One-turn transcript whose assistant issues a single Bash tool_use. */
function bashTranscript(command) {
  const sid = "0a0a0a0a-1111-4222-8333-444455556666";
  return (
    [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: "/home/user/projects/demo-site",
        message: { role: "user", content: "Write the post" },
        uuid: `${sid}-u1`,
        timestamp: "2026-09-04T10:00:00.000Z",
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        message: {
          id: "msg_bash",
          role: "assistant",
          model: "claude-fable-5",
          content: [
            { type: "tool_use", id: `${sid}-t1`, name: "Bash", input: { command } },
          ],
        },
        timestamp: "2026-09-04T10:00:05.000Z",
      }),
    ].join("\n") + "\n"
  );
}

describe("Bash heredoc writes count as file_write (shell-first agents)", () => {
  const body = "---\ntitle: Demo\n---\n\nFirst paragraph.\n\nSecond paragraph.";

  it("extracts cat > path <<'EOF' with the exact body length", () => {
    const cmd = `mkdir -p posts/demo && cat > posts/demo/index.qmd <<'EOF'\n${body}\nEOF\nwc -w posts/demo/index.qmd`;
    assert.deepEqual(extractHeredocWrites(cmd), [
      { path: "posts/demo/index.qmd", chars: body.length, append: false },
    ]);
  });

  it("handles redirect-after-heredoc, tee, append, quoted paths, and <<-", () => {
    const cmd = [
      `cat <<EOF > "posts/a b/index.qmd"\nalpha\nEOF`,
      `tee -a notes.md <<"END"\nbeta\ngamma\nEND`,
      `cat >> log.txt <<-EOF\n\tdelta\n\tEOF`,
    ].join("\n");
    assert.deepEqual(extractHeredocWrites(cmd), [
      { path: "posts/a b/index.qmd", chars: 5, append: false },
      { path: "notes.md", chars: "beta\ngamma".length, append: true },
      { path: "log.txt", chars: "\tdelta".length, append: true },
    ]);
  });

  it("ignores unterminated heredocs and indirect writers", () => {
    assert.deepEqual(extractHeredocWrites(`cat > x.md <<'EOF'\nnever closed`), []);
    assert.deepEqual(
      extractHeredocWrites(`python3 - <<'EOF'\nopen('x.md','w').write('hi')\nEOF`),
      [],
    );
    assert.deepEqual(extractHeredocWrites("ls -la"), []);
    // unexpanded variables cannot be attributed to a file
    assert.deepEqual(extractHeredocWrites(`cat > $S/colo.json <<'EOF'\n{}\nEOF`), []);
    assert.deepEqual(extractHeredocWrites("cat > \"$W/x.md\" <<'EOF'\nhi\nEOF"), []);
    assert.deepEqual(extractHeredocWrites(undefined), []);
  });

  it("emits a model file_write with chars_added for a heredoc, tool_call otherwise", () => {
    const withWrite = transformTranscriptText(
      bashTranscript(`cat > posts/demo/index.qmd <<'EOF'\n${body}\nEOF`),
    );
    const writes = withWrite.filter((e) => e.type === "file_write");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, "posts/demo/index.qmd");
    assert.equal(writes[0].by, "model");
    assert.equal(writes[0].chars_added, body.length);
    assert.equal(writes[0].model, "claude-fable-5");
    assert.ok(!writes[0].summary.includes("First paragraph"), "body text never carried (PROV-09)");
    assert.equal(withWrite.filter((e) => e.type === "tool_call").length, 0);
    // round-trips through the journal validator
    assert.equal(parseJournal(journalToJsonl(withWrite)).length, withWrite.length);

    const plain = transformTranscriptText(bashTranscript("just render-internal"));
    assert.equal(plain.filter((e) => e.type === "file_write").length, 0);
    assert.equal(plain.filter((e) => e.type === "tool_call").length, 1);
  });
});

describe("mid-turn queued messages count as user prompts", () => {
  it("emits one user_prompt per queue-operation enqueue, none for remove/dequeue", () => {
    const sid = "0b0b0b0b-1111-4222-8333-444455556666";
    const lines = [
      { type: "user", sessionId: sid, cwd: "/home/user/p", uuid: `${sid}-u1`, timestamp: "2026-09-04T10:00:00.000Z",
        message: { role: "user", content: "Draft the post" } },
      { type: "queue-operation", operation: "enqueue", sessionId: sid, timestamp: "2026-09-04T10:00:30.000Z",
        content: "This sentence is slop, rewrite it.<system-reminder>harness noise</system-reminder>" },
      { type: "queue-operation", operation: "remove", sessionId: sid, timestamp: "2026-09-04T10:00:31.000Z",
        content: "This sentence is slop, rewrite it.", reason: "delivered" },
      { type: "queue-operation", operation: "dequeue", sessionId: sid, timestamp: "2026-09-04T10:00:32.000Z",
        content: "This sentence is slop, rewrite it." },
      { type: "queue-operation", operation: "enqueue", sessionId: sid, timestamp: "2026-09-04T10:00:40.000Z",
        content: "   " },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    const events = transformTranscriptText(lines);
    const prompts = events.filter((e) => e.type === "user_prompt");
    assert.equal(prompts.length, 2);
    // A queued message later delivered as a user record counts ONCE (at
    // delivery) — enqueue+delivery double counting would inflate the measure.
    const sid2 = "0c0c0c0c-1111-4222-8333-444455556666";
    const delivered = [
      { type: "queue-operation", operation: "enqueue", sessionId: sid2, timestamp: "2026-09-04T11:00:00.000Z",
        content: "Tighten the intro." },
      { type: "user", sessionId: sid2, uuid: `${sid2}-u1`, timestamp: "2026-09-04T11:00:10.000Z",
        message: { role: "user", content: "Tighten the intro." } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    const once = transformTranscriptText(delivered).filter((e) => e.type === "user_prompt");
    assert.equal(once.length, 1);
    assert.doesNotMatch(once[0].summary, /queued mid-turn/);
    assert.equal(prompts[1].chars, "This sentence is slop, rewrite it.".length);
    assert.equal(prompts[1].actor.kind, "human");
    assert.match(prompts[1].summary, /queued mid-turn/);
    assert.ok(!prompts[1].summary.includes("slop"), "prompt text never carried (PROV-09)");
    assert.equal(parseJournal(journalToJsonl(events)).length, events.length);
  });
});
