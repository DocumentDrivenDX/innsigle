---
name: innsigle-seal
description: Seal, re-seal, and check Innsigle seals on published content in a consumer repo (Quarto, Hugo, plain HTML). Use when asked to "seal this post", "seal this page", "re-seal", "check seals", or anything mentioning innsigle.
---

# innsigle-seal skill

Drive the Innsigle CLI from a consumer repo (a blog, docs site, etc. that has
run `innsigle init`). Builds the colophon from the actual agent transcripts,
gates every seal on operator review.

## Prerequisites

- Repo has `.innsigle/config.json` (else run `innsigle init --onepassword --site-url <url>` first — operator decision).
- CLI available. Prefer the installed bin; until `innsigle` is on the npm
  registry, fall back to:

```bash
bunx --package=github:DocumentDrivenDX/innsigle innsigle <args>
```

- 1Password bridging when the signing key lives on a host outside this
  environment (e.g. Linux VM / OrbStack with keys on the Mac side):

```bash
export INNSIGLE_OP_BIN="mac op"        # command to reach the host `op` (split on whitespace)
export OP_ACCOUNT=<account>            # or pass --op-account to seal
```

## Model-by-default & update hygiene

Innsigle assumes unmarked content is **`model-primary`** so it adds no human
friction or cognitive load:

- **Do not ask the human to sign `model-primary` edits locally** when the repo
  has a CI build key (`keys.build` / `INNSIGLE_BUILD_KEY`): CI runs
  `innsigle seal --all --role build` on push and re-seals changed
  `model-primary` pages automatically, while preserving any existing valid
  richer (`--auto`) seals on unchanged files.
- **When you update an already-signed file:**
  - Editing a `model-primary` page → keep `model-primary`. Capture the change's
    provenance with `innsigle provenance sync <file>` (or `innsigle seal --all --auto --role build`
    if a build key is available), and let CI re-seal on push.
  - Editing a `human-authored` page → update its frontmatter `composition:`
    honestly (`mixed` or `model-primary`, never leave `human-authored` on
    model-edited bytes, FR-4a), sync provenance, and inform the operator that
    the human seal (and any `innsigle review` mark) is now `STALE`.
  - Editing a `mixed` page → keep `mixed` (or downgrade to `model-primary` if
    rewritten by the model) and let the operator know when human re-seal is due.

## Workflow

1. **Status.** See what needs work:

```bash
innsigle status          # VALID / STALE / ORPHAN / AMBIGUOUS / LEGACY / UNSEALED per claim
innsigle verify --all    # exits nonzero on any non-VALID (CI gate)
```

2. **Sync provenance** for the file being sealed:

```bash
innsigle provenance sync <content-file> [--harness auto|claude-code|antigravity|codex|cursor|gemini|opencode] [--transcript-dir <dir>] [--out <l2.json>]
```

Finds agent transcripts for this repo across Claude Code (`~/.claude/projects/<cwd with every non-alphanumeric character replaced by "-">/`, e.g. `/home/erik/Projects/aibadge` → `-home-erik-Projects-aibadge` and `/home/erik/my.site` → `-home-erik-my-site`) and Antigravity (`~/.gemini/antigravity*/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`), imports every session whose file writes touched the content file, merges them, and writes `.innsigle/provenance/<slug>.l2.json`. Re-run after more conversation — the provenance accumulates. Summaries and counts only; message bodies never leave the transcript (PROV-09).

3. **Propose and review the colophon** — never skip this:

```bash
innsigle seal <file> --auto --save-colo
```

This runs sync, prints the proposed colophon (composition, ingredients,
user_prompts count, and — when the transcripts carry char evidence — the
declared `human_input` percent, method hi1), writes it to
`<content-dir>/colo.json`, and exits
**without sealing**. **Show that proposal to the operator and wait for their
approval (PROV-05).** They may edit `colo.json` before you continue.

4. **Seal** once the operator approves:

```bash
innsigle seal <file> --auto --yes
# or, if colo.json was hand-edited in step 3:
innsigle seal <file>            # picks up <content-dir>/colo.json
```

Re-sealing after content edits: `innsigle seal --stale` re-seals only drifted
claims. Sealing an unchanged file prints `up to date` and is a no-op.

Optional, after the operator publishes the L2 somewhere:
`--provenance-uri <uri>` embeds `provenance.uri` + `provenance.digest`
(PROV-06). The L2 under `.innsigle/provenance/` is **not** auto-published
(PROV-08); do not copy it into `public/` yourself.

5. **Human review, derivations, evidence ledgers, and keys (when requested):**

```bash
innsigle review <file> --yes                         # human-role key only; never changes composition
innsigle derive --tree site --from <src> --output <out>   # build key carries review to built output
innsigle verify --derived site                       # verify output -> derivation -> source review
innsigle seal <file> --evidence ledger.json          # seal an external evidence ledger summary
innsigle verify <file> --evidence ledger.json        # verify ledger digest, subject, and totals
innsigle keys add|rotate|revoke|card                 # manage keys and social issuer cards
innsigle doctor [--hugo]                             # check project wiring and claims
```

## Hard rules

- **PROV-05:** the proposed colophon MUST be surfaced to the operator before
  any seal. `--yes` is for after review, not instead of it.
- **FR-4a:** NEVER pass `--force-composition` to make model-assisted work
  claim `human-authored`. The CLI refuses laundered compositions; do not work
  around the refusal.
- **FR-20a:** NEVER edit `human_input` component counts to reach a target
  percent — the CLI recomputes the headline from the raw counts and refuses
  fudged arithmetic (exit 5). If the operator disputes the measure, remove
  the whole `human_input` object instead of tuning it.
- Never auto-publish L2 provenance, never upload or print private keys.
- List this skill as a tool ingredient in colophons for sessions where it ran.
