---
title: "ADR-006: Evidence ledgers"
slug: ADR-006-evidence-ledgers
activity: "Design"
source: "02-design/adrs/ADR-006-evidence-ledgers.md"
generated: true
supporting: false
collection: "adrs"
---

> **Generated from HELIX docs.** Source: `docs/helix/02-design/adrs/ADR-006-evidence-ledgers.md`. Edit the source, not this file or `site/` HTML.

<details><summary>Source frontmatter</summary>

```yaml
ddx:
  id: innsigle.adr.006
  type: adr
  links:
    - target: innsigle.adr.001
      kind: informed_by
    - target: innsigle.adr.005
      kind: informed_by
    - target: innsigle.contract.001
      kind: informs
status: accepted
activity: 02-design
created: 2026-11-27
```

</details>

# ADR-006: Evidence ledgers

| Date | Status | Deciders | Related | Confidence |
|------|--------|----------|---------|------------|
| 2026-11-27 | Accepted | Operator | ADR-001, ADR-005; FR-26 | Medium |

## Context

A colophon says how a whole document was made. Some tools know more: Stemma
records, for each sentence of a research report, whether it quotes a source
through a script, cites one, or has neither, and who is recorded as writing it.
A maker wants to sign that with the document. Session provenance cannot carry
it: it describes sessions, and its transcript importer does not see files that
a script builds.

## Decision

The colophon may carry a summary of an **evidence ledger** in a new `evidence`
field (CONTRACT-001 v1.3). Innsigle treats labels as opaque. It checks what it
can: the ledger names the sealed bytes, its totals recount from its units, and
the signed digest and totals match the file.

## Alternatives

| Alternative | Why not |
|---|---|
| A second claim subject | `status` and `verify` read only the first subject, and nothing would recount totals |
| A new kind of `provenance` | A claim can need session provenance and evidence together |
| Fold evidence into `human_input` | `hi1` measures session activity; citation support is a different question, and one number would hide both |
| A hallucination percentage | Nothing measures it. It would be a verdict (principles 1 and 2) |
| Know each producer's labels | Every new producer would need an Innsigle release |

## Consequences

- Any tool that writes `evidence-ledger/1` can be sealed.
- Innsigle cannot tell whether units or labels are honest or complete. `verify`
  prints counts, not what a producer left out.
- Evidence ends with any edit; bulk re-seals leave such claims for the maker.
- A maker who wants to attest that they read particular units can sign a review
  (ADR-005) whose `scope` lists unit ids. Innsigle does not match those ids
  against a ledger, and `verify --require-review` accepts a partial scope unless
  `--require-full-scope` is set.
- `derive` and the site footers do not show evidence yet.
