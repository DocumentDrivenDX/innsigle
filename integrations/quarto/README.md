# Innsigle × Quarto

Reference integration for rendering Innsigle colophon seals on a Quarto
website. Two files, both vendored into your Quarto project:

- `innsigle.lua` — a Pandoc/Quarto filter that appends a colophon footer
  to any HTML page covered by a verified claim, and suppresses the footer
  (with a render warning) when the claim did not verify or the page was edited
  after sealing.
- `publish-innsigle` — a post-render hook that copies the Innsigle public
  tree (issuer keys + claim attestations) into the rendered site at
  `/.well-known/innsigle/`, so seals are verifiable by third parties. It also
  prints one warning when the verify step below was not run.

## Install

Copy both files into your Quarto project root (or keep the filter under
`filters/` and adjust the path below), make the hook executable, and wire
them in `_quarto.yml`:

```yaml
project:
  type: website
  post-render:
    - ./publish-innsigle

filters:
  - innsigle.lua
```

```sh
chmod +x publish-innsigle
```

Then verify the claims before every render:

```sh
innsigle verify --all --write-results
quarto render
```

The filter does not check signatures, so the verify step does it and writes
`.innsigle/public/verified.json`. **A site that does not add the verify step
stops showing seals.** The render then prints one warning that names the command
and does not fail. An entry counts only for the claim file as it was when
checked, so run the step again after sealing or reviewing. It exits nonzero when
any claim is not VALID and still writes the file. When the configuration or the
issuer keys cannot be read, it leaves no results file. The file is a build
product: do not commit it. `innsigle init` adds it to `.innsigle/.gitignore`.

The filter needs `openssl` on `PATH` (used for sha256; present on macOS
and typical Linux hosts).

## Where attestations live

`innsigle init` creates `.innsigle/` at the repo root; `innsigle seal`
writes signed attestations into the staging tree:

```
.innsigle/
  config.json                 issuer identity + key reference
  public/                     everything publishable
    keys.json                 issuer document (public keys)
    claims/
      <slug>.attestation.json one signed claim per sealed source file
```

Claim filenames use the canonical slug contract shared with the CLI
(PLAN-001 A1): the project-relative source path with every run of
non-alphanumeric characters collapsed to `-`, plus `.attestation.json` —
for example `posts/hello/index.qmd` →
`posts-hello-index-qmd.attestation.json`. The filter checks the
slug-named claim first and falls back to matching the rest of
`.innsigle/public/claims/` by subject URI. A legacy basename-named attestation
renders no footer, because `innsigle verify --all` reports it as LEGACY: rename
it to the current name of its document, or seal the document again and delete it.
`innsigle verify <file>` still accepts it.

At render time, `publish-innsigle` copies `.innsigle/public/` into
`$QUARTO_PROJECT_OUTPUT_DIR/.well-known/innsigle/` (default `_site`), so
the published site serves:

```
/.well-known/innsigle/keys.json
/.well-known/innsigle/claims/<slug>.attestation.json
```

The footer's "attestation file" link points at that published path.

## How a page gets its footer

A claim matches a page when one of its subjects' URIs has a path equal to
`/<project-relative-source-path>` (e.g. `https://example.com/index.qmd`
for `index.qmd`), the subject's sha256 digest matches the current source
bytes, **and** the verify step listed that claim file as verified. Only then
does the colophon footer render. A human review whose own signature did not
verify is left out of the footer.

## Re-seal after every edit

The seal covers exact source bytes. If you edit a sealed `.qmd` and
re-render without re-sealing, the digest no longer matches: the filter
emits a render warning —

```
WARNING (innsigle.lua): index.qmd: source bytes no longer match claim …
(edited since sealing?); re-run `innsigle seal` -- no colophon rendered
```

— and renders **no footer** for that page. A stale seal is never
displayed. To restore the footer:

```sh
innsigle seal path/to/page.qmd
innsigle verify --all --write-results
quarto render
```

`innsigle verify path/to/page.qmd` confirms the published attestation
still matches before you deploy.

## Human-input percent (optional)

If a sealed colophon carries the optional `human_input` measure
(CONTRACT-001 v1.1: an integer percent declared from the maker's own
session journal), the footer summary line becomes

```
Innsigle seal: model-primary · 48% human input by Issuer
```

and the details list gains a `Human input` row with the per-component
breakdown (direction · contribution · review). The `<details>` element
also gains the modifier class `innsigle-seal--hi`, so percent-bearing
seals can be styled slightly more visibly than plain ones:

```css
details.innsigle-seal--hi > summary {
  font-size: 1.05em;
}
details.innsigle-seal--hi > summary strong:nth-of-type(2) {
  padding: 0 0.3em;
  border-radius: 0.3em;
  background: color-mix(in srgb, currentColor 12%, transparent);
}
```

The percent is a declaration under the seal — never a detection score.
Pages sealed without session-journal char evidence carry no percent: the
measure is omitted, not invented.
