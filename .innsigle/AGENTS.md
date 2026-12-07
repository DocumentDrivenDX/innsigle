# Agent instructions: Innsigle microsite seals

All project state is under `.innsigle/`. Private keys are never committed
(`.innsigle/keys/` is gitignored).

## Model-by-default sealing (zero human friction)

Unmarked pages under `docs/website/content/` default to `model-primary`
(`default_composition: "model-primary"` with `kind_from_frontmatter.field = "composition"`).

- **Model-generated edits (default):** push directly to `main`. GitHub Actions
  (`pages.yml` and `ci.yml`) runs `innsigle seal --all --role build` with
  `INNSIGLE_BUILD_KEY` to seal changed `model-primary` pages automatically,
  while preserving existing valid claims (including `--auto` colophons) on
  unchanged bytes. Do **not** ask the operator to sign `model-primary` edits
  locally with 1Password unless they explicitly ask to seal with local session
  provenance.
- **Human-authored / mixed pages:** opt in explicitly via frontmatter
  (`composition: mixed` or `composition: human-authored`), then seal locally
  with the human key:

```bash
innsigle seal --all --role human   # only pages marked composition: mixed|human-authored
git add .innsigle/public
```

- **When an agent edits a `human-authored` page:** update `composition:` to
  `mixed` or `model-primary` (never leave `human-authored` on model-edited
  bytes, FR-4a) and note that any prior human seal or `innsigle review` mark is
  now `STALE`.

`site:build` copies `.innsigle/public/` to `site/.well-known/innsigle/` and
injects a colophon into each HTML page whose source digest still matches.

## CI

`innsigle verify --all` must stay green (CI seals `model-primary` pages first
with `INNSIGLE_BUILD_KEY`). Do not re-run `innsigle init`.
