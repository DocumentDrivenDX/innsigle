# Innsigle

**The maker's seal for published work.** Content provenance for the AI era:
declare how work was made (human / mixed / model-primary) with a short colophon,
optionally sign with a house or person key, and verify.

Same seal family for model-primary docs and human social posts. Not an AI
detector. Not a C2PA replacement — see the site Non-goals page.

**Say:** INN-siggle (rhymes with *single*).

**Site:** [documentdrivendx.github.io/innsigle](https://documentdrivendx.github.io/innsigle/)

## Install

Requires **Bun 1.2+**. The package name on the npm registry is `innsigle`.
Until a published version is on the registry, install from this GitHub repo
or a local clone:

```bash
bunx --package=github:DocumentDrivenDX/innsigle innsigle
```

### From GitHub (recommended for users)

```bash
# project-local
bun add github:DocumentDrivenDX/innsigle

# then run via bunx or the local bin
bunx innsigle
./node_modules/.bin/innsigle
```

```bash
# global (optional)
bun install -g github:DocumentDrivenDX/innsigle
innsigle
```

### From a clone (contributors / offline)

```bash
git clone https://github.com/DocumentDrivenDX/innsigle.git
cd innsigle
bun install -g .          # or: bun link
innsigle
# without installing the bin:
bun src/cli.mjs
```

Check the tool:

```bash
innsigle                  # prints usage (exit 1)
innsigle colo example --kind model-primary
```

## Quick start (local key or 1Password)

One-time per repo. Choose local gitignored key custody (`--local`, no external
tools needed) or 1Password custody (`--onepassword`, requires the
[1Password CLI](https://developer.1password.com/docs/cli/get-started/) `op`).
Add `--build-key` to also mint and endorse a CI build key (ADR-004):

```bash
cd your-site-repo
innsigle init --local --site-url https://example.com --build-key
# or with 1Password:
innsigle init --onepassword --site-url https://example.com --build-key
```

This writes **only** under **`.innsigle/`** (Innsigle does not guess Quarto/Hugo/etc.):

1. Ed25519 house key → gitignored `.innsigle/keys/` (`--local`) or 1Password Secure Note (`--onepassword`)
2. **`.innsigle/config.json`** — fingerprint, `key_url`, custody ref (commit-safe)
3. **`.innsigle/public/keys.json`** — public issuer document to publish
4. **`.innsigle/AGENTS.md`** — how agents should copy that tree into a site build

On an initialized repo:

```bash
innsigle init --build-key   # enroll a CI build key (refused if an active one is configured)
innsigle init --force --issuer-name "New Name" --site-url https://example.com
```

`init --force` refreshes only the issuer name (in `config.json` and the public
`keys.json`; republish it) and `key_url`. It needs no custody flag, never
replaces keys, and rejects options it cannot apply. To change custody, rotate:
`innsigle keys rotate --role human --local` (or `--onepassword`). Build keys are
local only.

Key lifecycle commands:

```bash
innsigle keys add --generate --role human --reviewer   # add a second author / reviewer key
innsigle keys rotate --role human                      # mint new key; marks old key retired_at
innsigle keys revoke --key-id ed25519:… --reason compromised
innsigle keys card                                     # social bio issuer card (ADR-003 D7)
```

**Your** build (or an agent following `AGENTS.md`) must publish:

```text
.innsigle/public/  →  <site-root>/.well-known/innsigle/
```

Then seal a whole docs tree (Helix microsite pattern) or one file:

```bash
innsigle seal --all                # every content_globs file; skip up-to-date
innsigle publish site              # .innsigle/public → site/.well-known/innsigle
innsigle verify --all              # CI gate
innsigle seal ./page.html          # one file
innsigle verify ./page.html        # finds att + keys from .innsigle/
```

### Manual keygen (no 1Password)

```bash
innsigle keygen --out-dir ./keys
innsigle keys template \
  --issuer-id my-house --issuer-name "My House" \
  --public-key "$(cat keys/ed25519.pub.raw.b64url)" \
  --key-id "$(cat keys/key-id.txt)" \
  --out keys.json
# publish keys.json at an absolute HTTPS URL (key_url below)

innsigle colo example --kind model-primary > colo.json
innsigle claim build \
  --content ./page.html \
  --colo colo.json \
  --issuer-id my-house --issuer-name "My House" \
  --key-id "$(cat keys/key-id.txt)" \
  --key-url https://example.com/.well-known/innsigle/keys.json \
  --out claim.json

innsigle sign --claim claim.json --key keys/ed25519.priv.pem --out att.json
innsigle verify --attestation att.json --content ./page.html --keys keys.json
```

Keep private keys offline (1Password or local PEM). Full walkthrough:
[Seal a docs page](https://documentdrivendx.github.io/innsigle/use/walkthrough-docs/).

### 1Password across a VM boundary

When `op` lives on the host (e.g. sealing from a Linux VM with keys on the
Mac side):

```bash
export INNSIGLE_OP_BIN="mac op"   # command to reach the host op (split on whitespace)
export OP_ACCOUNT=<account>       # or: innsigle seal … --op-account <account>
```

## Maker profile (plain seals, no keys)

Daily Docs / mail / slides: declare composition without hashing a living file.
The profile is the one URL for bios.

```bash
innsigle profile init --id you --name "Your Name" --out-dir ./innsigle-profile
innsigle profile add --profile ./innsigle-profile/profile.json \
  --title "Q3 strategy memo" --url https://example.com/memo \
  --kind mixed --model Claude
innsigle profile bio --profile ./innsigle-profile/profile.json
```

Or use the website builder (no install):
[Maker profile](https://documentdrivendx.github.io/innsigle/use/profile/).
`verify` will not print VALID for these files; they are unsigned declarations.

## Everyday commands

```bash
innsigle status                        # each claim: VALID / STALE / ORPHAN / AMBIGUOUS / LEGACY / UNSEALED
innsigle verify --all                  # CI gate: exits nonzero on any non-VALID
innsigle seal --stale                  # re-seal only drifted claims
innsigle seal ./post/index.qmd --auto  # colophon proposed from agent transcripts, review, seal
innsigle seal ./post/index.qmd --auto --save-colo   # write proposal to colo.json, don't seal
innsigle provenance sync ./post/index.qmd           # transcripts → .innsigle/provenance/<slug>.l2.json
innsigle provenance import claude-code session.jsonl --out journal.jsonl  # one transcript → journal
```

`seal` also honors a content-adjacent `colo.json`: `--colo` →
`<content-dir>/colo.json` → `.innsigle/colo.json` → `--kind`.

## Human review (0.7.0)

A seal says how content was made; a **review** says an identified human read
those exact bytes. It is a separate signed claim stored in the same attestation
file, signed by a human-role key only, and it never changes the declared
composition.

```bash
innsigle review docs/brief.md --yes            # sign: "a human read this" (--scope, --expires 90d, --anonymous)
innsigle review --stale --yes                  # re-review what changed or expired
innsigle status --reviews                      # REVIEWED / UNREVIEWED / REVIEW-STALE / REVIEW-EXPIRED
innsigle verify --all --require-review         # publish gate: exit 6 if any claim lacks a valid review
innsigle derive --tree site --from docs/brief.md --output brief/index.html   # build key: carry the review to the built file
innsigle verify --derived site                 # output -> derivation -> build key -> source -> human review
```

Set `"attestation_key": {"frontmatter": "ddx.id"}` in `.innsigle/config.json` to
key seals by a stable front-matter id so a rename keeps its seal. Pin
`keys.human` in the same file. Design: ADR-005 and FEAT-006 under `docs/helix/`.

## Evidence ledgers

Some tools know more than a composition: which sentences quote a source, which
only cite one, and which have nothing recorded behind them. Seal such a ledger
with the content it describes:

```bash
innsigle seal report.md --evidence evidence.json
innsigle verify report.md --evidence evidence.json
```

Innsigle checks that the ledger names those bytes and that its totals recount
from its entries, then signs the totals. It does not check that the labels are
right, and it gives no hallucination score.
[Stemma](https://github.com/DocumentDrivenDX/stemma) is the first tool being
built to write one. Format: CONTRACT-001 v1.3.

## Automatic colophons from agent sessions

Your Claude Code and Google Antigravity transcripts already record who wrote what.
`innsigle provenance sync <content-file>` finds the repo's transcripts across
Claude Code (`~/.claude/projects/<cwd with every non-alphanumeric character → "-">/`,
e.g. `/home/erik/my.site` → `-home-erik-my-site`), Antigravity
(`~/.gemini/antigravity*/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`),
and imported sessions from Codex, Cursor, Gemini CLI, and OpenCode,
following the file through `git mv` renames and counting shell heredoc
writes such as `cat > file <<'EOF'` alongside `Write`/`Edit`/`write_file`/`edit_file`.
It imports every session whose file writes touched the content file — summaries
and counts only, never message bodies — merges them, and writes
`.innsigle/provenance/<slug>.l2.json`. Pass `--harness claude-code|antigravity|codex|cursor|gemini|opencode`
to restrict to one harness, or run `innsigle provenance import <harness> <file>`.
Re-running after more conversation folds in new sessions; the provenance accumulates.

`innsigle seal <file> --auto` runs that sync, prints the proposed colophon
(composition, ingredients, prompt count, and — when transcripts carry char
evidence — the declared `human_input` percent), and seals only after you confirm
(`--yes` skips the prompt; `--save-colo` writes the proposal to
`<content-dir>/colo.json` for editing instead of sealing). The review gate and
the no-laundering refusal stay on: `--force-composition` will not turn model
work into `human-authored`. The L2 is never auto-published; once you publish
it yourself, `--provenance-uri <uri>` embeds the link and digest in the claim.

### Human-input percent (optional, CONTRACT-001 v1.1)

A colophon MAY carry `human_input`: an integer percent of human input computed
from the maker's own session journal by method `hi1` (direction 25 ·
contribution 40 · review 35). The raw counts ride along, so the headline is
recomputable — `seal`/`claim build` refuse a percent that does not recompute
from its own counts (exit 5), and `verify` prints
`human_input=NN% (declared, method hi1)`. No journal char evidence → no
percent (omitted, never invented). It is a maker declaration, not an AI
detection score. See the shape:

```bash
innsigle colo example --kind model-primary --human-input
```

Spec: `docs/helix/02-design/session-provenance.md` ("Human-input measure
(hi1)") and CONTRACT-001 v1.1. Quarto footers render it as
"model-primary · **48% human input**" (`integrations/quarto/README.md`).

Agent-side: install the `innsigle` plugin (Claude Code and Antigravity) from
[`DocumentDrivenDX/plugins`](https://github.com/DocumentDrivenDX/plugins) or
see [`skills/innsigle-seal/`](skills/innsigle-seal/README.md):

- **Antigravity desktop (prompt install):** paste *"Clone `https://github.com/DocumentDrivenDX/plugins` into `~/.gemini/config/ddx-plugins` and register its `plugins/` folder in `~/.gemini/config/plugins.json`."*
- **Antigravity CLI (`agy`):** `agy plugin install https://github.com/DocumentDrivenDX/innsigle`
- **Claude Code:** `claude plugin marketplace add DocumentDrivenDX/plugins && claude plugin install innsigle@documentdrivendx`

## Verify the live sample

Verify a live URL directly (discovers the attestation and fetches the signed `issuer.key_url`, or pass `--pin <key_id>` for ADR-003 Web of Trust checks):

```bash
innsigle verify https://documentdrivendx.github.io/innsigle/sample/
```

A pin is only a fingerprint: when the pinned key published its endorsement of the
issuer elsewhere, save that `*.attestation.json` file to a directory and pass
`--endorsements-dir <dir>` with `--pin`.

Remote fetches are bounded: each document is capped at 16 MiB, and redirects
are followed manually for up to 5 hops on any host. Redirects that loop past
the hop limit, downgrade https to http, or leave the http(s) schemes are
refused rather than followed.

Or use the [in-browser WebCrypto verifier](https://documentdrivendx.github.io/innsigle/use/verify/) — or verify offline from a clone:

```bash
bun src/cli.mjs verify \
  --attestation docs/sample/.well-known/innsigle/claims/index.attestation.json \
  --content docs/sample/index.html \
  --keys docs/sample/.well-known/innsigle/keys.json
```

## GitHub Action

Use the reusable composite action (`action.yml`) in CI:

```yaml
- uses: DocumentDrivenDX/innsigle@<commit-sha>
  with:
    mode: verify # verify | seal-build | verify-derived
    require-review: "false"
```

The ref selects the CLI version: use a full commit SHA, or a release tag that
contains `action.yml`.

## Docs

| Topic | Where |
|-------|--------|
| Install + CLI | [Use → CLI](https://documentdrivendx.github.io/innsigle/use/cli/) |
| Walkthroughs | [Use](https://documentdrivendx.github.io/innsigle/use/) |
| Claim/CLI contract | [CONTRACT-001](https://documentdrivendx.github.io/innsigle/reference/artifacts/contracts/contract-001-claim-and-cli/) |
| Hugo integration | [`integrations/hugo/README.md`](integrations/hugo/README.md) |
| Quarto integration | [`integrations/quarto/README.md`](integrations/quarto/README.md) |
| Astro / Eleventy / VitePress | [`integrations/astro/README.md`](integrations/astro/README.md), [`integrations/eleventy/README.md`](integrations/eleventy/README.md) |
| Agent sealing skill | [`skills/innsigle-seal/`](skills/innsigle-seal/README.md) |
| Golden crypto vectors | [`tests/vectors/`](tests/vectors/) |

## Contributor notes

Content pipeline (HELIX **product-microsite-ia**):

| Layer | Path |
|-------|------|
| Curated copy | `docs/website/content/curated/` |
| Generated from HELIX | `docs/website/content/generated/` ← `docs/helix/` |
| Build output | `site/` (CI deploys it) |

```bash
bun run test                # unit + install/CLI smoke (+ Hugo workflow if hugo on PATH)
bun run test:hugo           # Hugo × Innsigle e2e only
bun run test:agent          # unit + Playwright e2e (set CI=true)
bun run test:agent:update   # refresh screenshot baselines after UI changes
bun run record:hugo-walkthrough  # VHS screencast → docs/website/static/captures/
bun run site:build:local    # build site with BASE=
git push origin main        # Actions tests + Deploy microsite
```

Do **not** use `scripts/publish-site.sh` for normal deploys (legacy `gh-pages`
only; requires `FORCE_LEGACY_GH_PAGES=1`).

Specs: `docs/helix/`. Signing: ADR-001. Issuer URL: ADR-003.
