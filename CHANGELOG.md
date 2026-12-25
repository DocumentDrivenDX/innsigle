# Changelog

## [Unreleased]

### Added

- **Online verification & Web of Trust (ADR-003 D2/D5):** `innsigle verify` now
  accepts `https://` URLs directly (discovering `.well-known/innsigle/` claims
  and fetching `issuer.key_url`),
  supports `--fetch-keys`, `--provenance <l2.json>`, and `--pin <key_id>` /
  `--max-depth <n>` transitive endorsement-graph verification.
- **Bounded remote fetches for `verify <url>`:** every fetched content,
  attestation, and keys document is capped at 16 MiB (`DEFAULT_MAX_BYTES`;
  checked against Content-Length first, then enforced while streaming). Redirects
  are followed manually on any host, up to 5 hops: redirects past the hop limit
  (including loops), https→http downgrades judged per hop, targets outside
  http(s), and unparseable `Location` values are refused rather than followed.
- **Browser WebCrypto verifier** on `/use/verify/` (`verify-widget.js`), plus
  profile builder upgrades (JSON import/re-edit, copy buttons, extra tools,
  optional issuer discovery, inline validation).
- **Non-1Password init & key lifecycle:** `innsigle init --local` (gitignored
  local keys), `innsigle init --build-key` (ADR-004 split + endorsement),
  `innsigle keys add|rotate|revoke|card`, retirement semantics (`retired_at` /
  `revocation_reason: "superseded"`), and multi-author key derivation from
  `--key` / `--op-ref`.
- **Additional transcript importers & stronger redaction:** `codex`, `cursor`,
  `gemini`, and `opencode` transcript importers (`innsigle provenance import`
  and `sync`), plus expanded secret redaction (`sk-ant-*`, `sk-proj-*`,
  `github_pat_*`, `gho_*`, `xox*`, `AIza*`, JWTs, Windows user paths).
- **Ecosystem integrations:** Reusable composite GitHub Action (`action.yml`),
  which runs the CLI shipped at the ref named in `uses:`; Astro and
  Eleventy/VitePress integration templates; and 256px PNG social mark assets
  (`docs/sample/assets/marks/innsigle-*.png`).

### Changed

- **A claim belongs to the document whose current name it has.** A file with the
  earlier basename-only name (`index.attestation.json`) is reported as LEGACY by
  `status`, `doctor` and `seal`, and `verify --all` now fails on it. Rename it to
  the current name of its document, or seal the document again and delete the
  file. `seal --stale` no longer migrates it, and no seal command changes or
  deletes it. `verify <file>` and `verify <url>` still accept it. `seal --all`
  removes a claim without a document only when its signed `uri` is the default
  uri of a document with a file extension and that claim name. Otherwise,
  including every `id-<id>` name, the claim is kept and reported as LEGACY.
  The line for a claim that no document has by name says to delete it if its document is gone.
  `seal --out` into `.innsigle/public/claims/` accepts only the document's
  current name.

### Fixed

- **Two documents with one claim name are refused:** `docs/a/b.md` and
  `docs/a-b.md` share the name `docs-a-b-md`. `seal` and `seal --all` now name
  both and exit 5, and `seal --stale` exits 2, before using a key or writing a
  file. Rename one, or configure `attestation_key.frontmatter`. With document
  ids configured, an unchanged copy of a sealed document outside `content_globs`
  counts too: remove the copy before sealing.
- **Hugo and Quarto show a seal or a review only when its signature was
  checked:** run `innsigle verify --all --write-results` before every site
  build. It writes `.innsigle/public/verified.json`, and the templates show only
  what that file lists as verified for the claim as it is now. A site that does
  not add the verify step stops showing seals. Its build prints one line that
  names the command and does not fail.
- **`verify <url>` always compares content bytes:** VALID requires the fetched
  bytes to match the signed subject digest. A page that only embeds the seal of
  its source file reports `content_mismatch` (exit 3) and says to verify the
  source file with `--attestation`.
- **Trust paths match key_id and key_url at every hop (ADR-003 D5):** `--pin`
  recognizes a claim through endorsements only when the endorsed key URL equals
  the claim's signed `issuer.key_url`, and follows an intermediate endorser only
  under the URL it was endorsed with. Direct pins still match by key_id.
- **`keys add` and `keys template` check `--key-id`:** an id that is not the
  fingerprint of `--public-key` is refused with exit 4 and nothing is written.
- **The browser verifier checks each review:** a reviewer is named, with the
  state reviewed, stale or expired, only when the review's own signature, key
  and human role verify. Other entries are shown as a count.
- **Rendered seals are verified first:** the microsite build and the Eleventy and
  Astro integrations show a colophon only when signature, key status and source
  bytes verify (`loadPageSeal` in `src/page-seal.mjs`), and list only reviews
  that verify. The Astro component now needs the `innsigle` package installed.
- **One colophon-claim schema check everywhere:** `verify`, `verify --all`,
  `seal` and the browser verifier require `innsigle: "1"`, the colophon claim
  type, an absolute `issuer.key_url`, a sha256 subject digest and a known
  `colophon.composition` before reporting a claim as valid.
- **Remote attestation discovery** picks the first well-known claim that is well
  formed and names the fetched page's bytes. If none matches, `verify` reports
  why the first signed one fails.
- **Derivation input paths stay inside the source root:** `inputs[].path`
  follows the same rule as `subjects[].path`, `verify --derived --source-root`
  resolves symlinks before reading a source, and `derive` refuses a `--from`
  whose resolved path is outside the project.
- **Key status is decided from the signed `payload.issued_at`:** `verify`,
  `status`, review, derivation and remote endorsement checks used to judge
  `retired_at` and superseded `revoked_at` against the envelope's
  `signatures[].signed_at`, which no signature covers, so editing it could move
  a claim to before the key event. `signed_at` is no longer consulted, and a
  claim signed after a rotation stays valid if it was issued before it.
- **Retirement and supersession apply consistently:** a superseded revocation
  no longer re-admits claims issued after the key's earlier `retired_at`; the
  browser verifier now honors `retired_at` and no longer accepts every
  superseded-revoked key regardless of date; `build-signing` endorsements grant
  roles under the same rule (an endorsement issued after the endorser's
  retirement no longer counts; one issued before a superseded revocation now
  does). A `retired_at` that is set but unparsable now fails closed (it used to
  be ignored).
- **Caveat, backdating:** `issued_at` is chosen by the signer. Whoever holds a
  retired or superseded private key can still sign a claim dated before the key
  event, and it will verify. Revoke a leaked key with `--reason compromised`.

- **`keys rotate` no longer discards the private half of a rotated key:** on a
  1Password-backed house (`config.json` → `onepassword.private_key_ref`),
  rotating without `--onepassword` or `--local` used to publish a new public
  key while the new private key was stored nowhere; it now refuses up front,
  before touching `keys.json` or `config.json`. `--onepassword` combined with
  `--role build` (which has no 1Password custody path) is refused as well.
- **`init --force` preserves issuer keys:** re-running `init --force` on an
  initialized repo used to mint a fresh keypair, overwrite the local private
  key, and replace `keys.json`, orphaning historical seals despite the error
  text promising keys survive. It now refreshes editable metadata only
  (`issuer.name`, `issuer.key_url`); minting a replacement key is done with
  `innsigle keys rotate`.
- **The `--pin` refusal names `--endorsements-dir`:** when the issuer is not
  recognized, the message says how to supply endorsements, and the verify
  documentation says where the CLI reads them from.

- **Rotation, build enrollment, and refresh edge cases:** `config.json` and
  `keys.json` are replaced atomically on rotation and a failed rollback is
  reported; `init --build-key` refuses when an active build key is configured;
  `init --force` needs no custody flag, renames the public `issuer_name` too,
  and rejects options it would skip.
- **Key identity binding on verification paths:** `innsigle verify`,
  `checkAttestation` (`verify --all` / seal-time checks), and endorsement
  verification now require an issuer key's `key_id` to equal the CONTRACT-001
  SHA-256 fingerprint of its listed 32-byte Ed25519 public key; a keys-document
  entry whose id does not match its bytes is rejected as
  `key_fingerprint_mismatch`. The same binding is now enforced for build-signing
  role grants, review and derivation checks, and the browser verifier.
- **`seal --all`** now respects `<content-dir>/colo.json`, `.innsigle/colo.json`,
  and preserves existing custom colophons of matching composition when re-sealing
  changed files.
- **Hardened single-file `verify` & `sign`:** enforces `sig.key_id === payload.issuer.key_id`,
  `alg === "ed25519"`, claim `type`, safe key/signature length checks,
  `human_input` recomputation on verify, single-file `reviews[]` output,
  `sign` private-key matching, and `--op-account` forwarding.
- **Colophon renderers (microsite, Hugo, Quarto):** replaced the checkmark glyph
  in Hugo and Quarto with the authentic Innsigle monogram (DESIGN.md), escaped
  `</script>` in Hugo JSON embeds, and added rendering for `ingredients`,
  `human_input`, `reviews[]`, `evidence`, and `attestation_key.frontmatter`.
- **CI/Pages workflows & hygiene:** `ci.yml` no longer ignores `docs/**/*.md`;
  `pages.yml` runs `site:publish` before build-key sealing; `doctor` scans
  templates in pure Node without `grep` and scopes Hugo checks cleanly;
  `endorse` supports `--subject-issuer-id` for cross-issuer endorsements;
  `site-build.test.mjs` and CLI/provenance tests no longer dirty the repo.

## [0.8.0] — 2026-12-08

The CLI runs on Bun. This is also the first tag for the work that landed after
0.7.0: evidence ledgers, Antigravity transcripts, and the model-primary default.

### Changed

- **Bun is the runtime and the package manager.** The bin is
  `#!/usr/bin/env bun`. Tests are `bun test`. CI installs Bun 1.4.5. Install
  with `bun add github:DocumentDrivenDX/innsigle` and run `bunx innsigle`.
  From a clone, `bun src/cli.mjs`. The source stays JavaScript ESM. A version
  tag publishes the package to the npm registry with `bun publish`.
- Unmarked content defaults to **model-primary**. `seal --all` keeps an
  already-valid richer colophon when the bytes and the composition have not
  changed, so a CI build-key pass does not replace it.

### Added

- **Evidence ledgers** (CONTRACT-001 v1.3, ADR-006). `seal` and `claim build`
  take `--evidence <ledger.json>`: another tool's per-unit record of what stands
  behind the content. Innsigle checks that it names the sealed bytes and that
  its totals recount, then signs the totals and the ledger's digest.
  `verify <file> --evidence <ledger.json>` repeats the checks. Counts are
  printed with their totals; none is a verdict.
- `seal --stale` and `seal --all` leave a claim that carries evidence unchanged
  and say so, so evidence never moves to other bytes or disappears in bulk.
- **Antigravity transcripts.** `provenance import` and `provenance sync` read
  Google Antigravity transcripts along with Claude Code. Plugin manifests
  cover Claude Code and Antigravity.
- **Plugin publish job** on version tags, when the marketplace GitHub App is
  configured on the repo. It copies `plugins/innsigle` into
  DocumentDrivenDX/plugins.

## [0.7.0] — 2026-11-10

Human review as a first-class, signed claim, and a way to carry it through a
build. A seal says how content was made; until now nothing said a person read
it, so a `model-primary` page sealed by a build key verified `VALID` with no
human involved. Design: ADR-005, FEAT-006, CONTRACT-001 v1.2.

### Added

- **Review claim** (`https://innsigle.dev/claim/review/v1`). Bound to the same
  content digest as the seal, so any edit makes it stale. Signed by a
  human-role key only; reviewer is a key id with an optional name; optional
  `scope` (`full` or a list of claim ids) and `expires_at`. It carries no
  colophon, so reviewing a `model-primary` document never changes its declared
  composition (FR-4a).
- **`innsigle review <file> | --all | --stale`** signs a review after an
  explicit confirmation (`--yes` when not on a TTY; PROV-05). Refuses
  `--role build`.
- **One attestation file per document, several claims.** The authorship claim
  keeps its place at the top level, so every earlier verifier and file keeps
  working; human reviews live in an optional `reviews[]`, each independently
  signed. Every seal path (`seal`, `--all`, `--stale`) now merges: a build-role
  reseal can never drop a human review.
- **Review states** `REVIEWED | UNREVIEWED | REVIEW-STALE | REVIEW-EXPIRED |
  REVIEW-INVALID(reason)` in `status` and `verify --all`. The column appears
  only with `--reviews` / `--require-review`, a `review` config object, or
  stored reviews, so existing output is unchanged.
- **`innsigle verify --all --require-review`** exits 6 when every seal is VALID
  but an in-scope claim lacks a valid, unexpired human review (exit 1 if a seal
  is broken). `--require-full-scope` rejects partial-scope reviews;
  `review.paths` narrows the in-scope set.
- **Derivation claim** (`.../claim/derivation/v1`) and **`innsigle derive`**:
  the build key signs "outputs O were built from sources D", embedding each
  source's human review verbatim, never re-signed. The build key must be
  endorsed by the human key. Several sources (bundle) are all-of; one claim may
  list several outputs.
- **`innsigle verify --derived <tree>`** checks output → derivation → build key
  (role and endorsement) → source digest → human review, with `--source-root`
  (source drift) and `--cover <glob>` (every matching output must be derived).
  Exit 3 output, 4 key/role, 6 review chain.
- **Stable document ids.** `attestation_key: {"frontmatter": "ddx.id"}` keys
  attestations by the front-matter id instead of the file path, so a rename
  keeps its seal. Opt-in; `seal` fails on a missing, malformed or duplicate id.
  The content digest is unchanged: SHA-256 of the exact file bytes, front
  matter included.
- Golden vectors for the new claims in `tests/vectors/review/`
  (`scripts/generate-review-vectors.mjs`), JSON schemas and examples.

### Compatibility

Existing attestation files, commands and exit codes are unchanged. v1.0/v1.1
verifiers ignore `reviews[]`. Exit code 6 is new.

## [0.6.1] — 2026-09-30

Four bugs that only surface against a real 1Password and a real two-section
site. Found by wiring 0.6.0 into erik.labianca.org; each one made `init` or
`seal` fail in a way that looked like user error.

### Fixed

- **`init` produced a `private_key_ref` that can never be read.** The default
  item title is `Innsigle · <issuer>`, and `op` rejects non-ASCII in a secret
  reference outright. Every subsequent `seal` reported "key missing". The
  reference is now built from a reference-safe segment: the readable name when
  it is valid, otherwise the item uuid, which is also stable across renames.
- **`assertOpSignedIn` used `op whoami`,** which reports "account is not signed
  in" for every account under 1Password's desktop-app integration, because
  there is no persistent session token. That blocked `init` entirely for anyone
  using the desktop app. The probe is now `op vault list`, which exercises the
  same path a real call takes.
- **`createHouseKeyItem` ignored account selection** while `readPrivateKeyPem`
  honoured it, so with `OP_ACCOUNT` set to a non-default account the key was
  created in one account and looked up in another. Both now resolve the account
  the same way, and `init` accepts `--op-account` to match `seal`.
- **`--content-glob` silently kept only the first value.** A site with two
  content sections sealed one and ignored the other, with nothing reported. It
  is now repeatable.

- **`provenance sync` dropped every session recorded through a symlinked
  repo root.** `pathMatches` compared an event path against the repo root as
  given but never its canonical form, so a transcript that recorded the
  resolved path (macOS `/var` → `/private/var`, or any symlinked project
  directory) matched nothing and the sessions vanished with no warning. It now
  compares canonical forms on both sides, which stays an exact match and still
  refuses a mirror-tree write (F2). This is why two provenance-sync tests
  failed on macOS while CI was green.

### Changed

- `init` records `role: "human"` on the key it mints. Without a role the
  colophon rendered no key label and no trust line, because it resolves both
  from the issuer document. A fresh site's single key is human-held in
  1Password, and `keys.mjs` already falls the build role back to it.

## [0.6.0] — 2026-09-30

First-class Hugo integration, and four silent failures made loud.

### Product

- **`innsigle init --hugo`** scaffolds the whole Hugo integration: partials,
  CSS, a theme adapter at whatever path the theme calls (PaperMod, Hextra),
  `static/` if missing, and the `module.mounts` block appended to a root
  `hugo.yaml`. It handles `layouts/_partials` and `layouts/partials`, is
  idempotent, and prints anything it cannot do safely.
- **`innsigle doctor --hugo`** checks a site's wiring: config validity, all
  three mounts declared *and resolved by Hugo itself* (`hugo config mounts`),
  the partial present and actually called, stale or unsealed claims, and
  whether each page's declared composition matches its seal. It exists because
  a wrong mount makes the partial render nothing while the build still
  succeeds — a site that ships unsealed with no indication.
- **`kind_from_frontmatter` accepts a named field.** `{ "field": "composition" }`
  reads `model-primary | human-authored | mixed`. The legacy `true` form only
  recognised `generated: true` and so could not express human-authored versus
  mixed at all. A value outside the three now fails instead of coercing to
  mixed.
- **`innsigle --version`**, whose absence was the reason downstream repos carry
  a wrapper script to pin the CLI.
- `default_composition` works again. It had been unreachable since
  `kindFromFrontmatter` always returned a string.

### Hugo assets

- `innsigle-colophon.html` replaced with the version helix had diverged to:
  embeds the attestation as `application/innsigle+json`, resolves key role and
  endorsement from `keys.json`, and builds hrefs from the base URL's path so
  links survive a deploy under a subdirectory.
- `innsigle-badge.html` (new) for list and archive views.
- `innsigle-glyph.html` and `assets/css/innsigle.css` (new), the CSS driven by
  custom properties.

### Fixes

- `tryLoadPrivateKeyForRole` swallowed its exception, so `seal --all` with the
  1Password CLI missing or locked printed unexplained skips and **exited 0**.
  The reason is now reported once.
- Three path helpers diffed an unresolved root against a resolved path. On
  macOS `/var` is a symlink to `/private/var`, so `relative()` emitted a
  `../../../..` chain that `guessContentUri` **signed into the claim's subject
  URI**, and that made `attestationSlug` drop its directory prefix — seal wrote
  one filename while verify looked for another. This is why the shipped Hugo
  workflow test was failing.
- A composition derived from frontmatter was never validated against the three
  legal values.

### Quality

- `validateConfig`, the first config validation in the repo. `CONFIG_SCHEMA`
  had been written by `init` and never read, so `{ "feild": "composition" }`
  silently disabled the feature. It runs before the glob scan so a config
  mistake is reported as one.
- The site-build test now guards on the build key the way `ci.yml` does, so
  editing a generated page no longer turns the suite red on a laptop that
  cannot re-seal it.

### Docs

- `integrations/hugo/README.md` rewritten.
- CONTRACT-001 updated (normative) for the new frontmatter modes.


## [0.5.0] — 2026-09-16

### Product

- **Helix microsite pattern in the CLI:** `innsigle seal --all` walks
  `content_globs` (frontmatter `generated: true` → model-primary, else mixed),
  `innsigle publish [site]` copies `.innsigle/public` to `/.well-known/innsigle/`.
  Init accepts `--content-root`. Hugo partial at `integrations/hugo/`.
- This microsite's curated + generated markdown is sealed; `site:build` injects
  the colophon and CI runs `innsigle verify --all`.
- **ADR-004:** human key signs mixed/human sources; build key (GitHub secret
  `INNSIGLE_BUILD_KEY`) signs generated sources; human endorses build.
  Rendered HTML **quotes** the source attestation (`application/innsigle+json`);
  the signature covers markdown, not HTML bytes.
- CLI: `innsigle endorse` (human key endorses the build key); `seal --all --role human|build`.

## [0.4.0] — 2026-09-15

### Product

- **Maker profile + plain seals (FEAT-005).** Unsigned declarations for work
  that has no stable bytes (Docs, mail, slides). One bio URL for X, LinkedIn,
  Slack. Keys and `innsigle seal` stay a later step.
- CLI: `innsigle profile init|add|render|footer|bio|validate|claim`
- Site builder at `/use/profile/` (same `src/profile.mjs` as the CLI)
- Sample profile at `/examples/profile/`; walkthrough at `/use/walkthrough-profile/`
- `innsigle verify` refuses profiles and plain-colophon JSON (exit 5, never VALID)
- FR-4a: `human-authored` plus a model ingredient is refused on this path too

### Tests / CI

- Unit + CLI coverage in `tests/profile.test.mjs`; site-build assertions for
  the sample profile and builder assets
- Playwright: builder fill/download + sample profile page (`e2e/profile-builder.spec.ts`)
- New `CI` workflow on pull requests and `main` (unit + e2e)

## [0.3.2] — 2026-09-04

### Product

- Claude Code importer counts Bash heredoc writes (`cat > path <<'EOF'`,
  `cat <<EOF > path`, `tee`, `>>`, `<<-`) as model `file_write` events with
  `chars_added` = heredoc body length, so shell-first sessions carry char
  evidence for `human_input`; indirect writers (python heredocs) stay
  `tool_call`; bodies are measured, never carried (PROV-09)
- Claude Code importer counts messages the operator typed mid-turn
  (`queue-operation` `enqueue` records) as `user_prompt` events; they were
  previously skipped as non-message records, under-counting direction and
  review for long working sessions
- `provenance sync` follows renames via `git log --follow`: writes recorded
  under a content file's earlier paths attribute to the current artifact
- Queued messages later delivered as normal user records count once, at
  delivery — enqueue+delivery double counting would have inflated
  direction/review (~42% of enqueues in sampled transcripts are delivered)

## [0.3.1] — 2026-09-04

Operator/agent surfacing for the hi1 human-input measure (no behavior change):

- `innsigle colo example --kind <k> --human-input` emits a valid, sealable
  reference `human_input` object (percent recomputes from its counts)
- CLI usage documents the flag and the `human_input=NN%` output lines
- README "Human-input percent" section; init's `.innsigle/AGENTS.md` template
  states the no-tuning rule and the shape-reference command

## [0.3.0] — 2026-09-04

**Declared human-input percentage (`colophon.human_input`, method `hi1`).**
CONTRACT-001 → v1.1 (additive; colophon `schema_version` stays `"1"`, existing
attestations and v1 verifiers unaffected).

### Product

- New optional signed colophon object `human_input`: integer percent of human
  input computed from the maker's own session journal — direction 25 ·
  contribution 40 · review 35, exact-rational round-half-up, raw counts
  recorded so the headline is recomputable (PRD FR-20/FR-20a)
- Contribution (char evidence) is required for a headline: no journal chars →
  no percent, omitted — never invented; not a detection score
- Journal v1 additions: `chars` / `chars_added` / `chars_removed` fields and a
  human `review` event type; Claude Code importer emits char evidence (old
  transcripts re-import retroactively) and strips `<system-reminder>` text
- Seal/claim-build refuse fudged arithmetic (percent must recompute from its
  own counts; exit 5); `seal --auto` review and `verify` print
  `human_input=NN% (declared, method hi1)`
- Quarto footer renders "… · NN% human input" with modifier class
  `innsigle-seal--hi` + suggested CSS (badge visibility); skills document the
  evidence fields and the no-tuning rule

### Docs / site

- Normative spec "Human-input measure (hi1)" in session-provenance.md; PRD
  FR-20/FR-20a; claim-system `mixed` sub-ratio question resolved; non-goals
  reworded ("no detection scores"; a declared measure is not detection)
- New golden vectors `claim-hi.*` / `attestation-hi.json`; hi fixtures with
  0/100/null/rounding-boundary cases

## [0.2.0] — 2026-09-03

PLAN-001 wild-usage fixes: canonical slug attestation naming, idempotent
self-verifying seal, `status` / `verify --all` / `seal --stale`, Claude Code
transcript import + provenance sync + `seal --auto`, vendored Quarto
integration, `innsigle-seal` skill, npm packaging (published via CI on tags).

## [0.1.0] — 2026-07-29

First public cut of **Innsigle** (content-origin seal CLI + microsite).

### Install

- CLI via GitHub: `npm install github:DocumentDrivenDX/innsigle` / `npx innsigle`
- Not on the npm registry yet (`private: true`); package ships `bin: innsigle`
- Install tests: `npm pack` → install tarball → full keygen/claim/sign/verify

### Product

- Colophon claims (human-authored / mixed / model-primary) + Ed25519 sign/verify
- Absolute `key_url` in signed payload (ADR-003); sample sealed on the microsite
- Session provenance (L2) + `propose-colo` (FEAT-004); multi-agent fixture driver
- Brand lines: *The maker's seal for published work* / *Content provenance for the AI era*
- Sample published **byte-identical** to signed `docs/sample/index.html`

### Docs / site

- Microsite: https://documentdrivendx.github.io/innsigle/
- Use/CLI install docs, walkthroughs, non-goals, glossary, HELIX specs published

### Quality

- Unit, install-pack, provenance, site-build, golden vectors
- Playwright e2e (link integrity + design voice) + GitHub Pages deploy workflow
