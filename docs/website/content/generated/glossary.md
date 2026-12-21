---
title: "Glossary"
generated: true
---
# Glossary
Generated term list for the Innsigle public site. Definitions align with
`docs/helix/02-design/claim-system.md` and DESIGN.md.
## Colophon (colo)
Declared recipe of how the work was made: composition plus ingredients. Short form: colo.
## Composition
Coarse state: human-authored, mixed, or model-primary.
## Ingredient
One model, tool, human role, or other line item on the colophon.
## Claim
JSON document binding subjects (content digests) to a colophon and issuer metadata.
## Attestation
Claim payload plus cryptographic signature by an issuer key.
## Seal / mark
Visual Innsigle badge; one family for all composition states. Valid signed or unsigned. Not the same as signet.
## Sigil
Identifying mark readers learn by sight—a plain synonym for the seal as recognition surface. Not occult; use sparingly in public copy.
## Maker
Publisher or operator who puts an Innsigle on work—not restricted to human-authored composition.
## Signet
Optional act of cryptographically signing a claim. Interior operator term; not always-on chrome.
## Issuer
Person or house whose key signs the claim.
## Plain seal
Unsigned colophon for a title or URL, with no content digest and no signature. Never reported as VALID.
## Maker profile
A short public page listing a maker, links, and plain seals. The one URL for bios. Optional issuer discovery; not a cryptographic seal.
## Human-input measure (hi1)
Optional integer percent declared from the maker's own session journal (direction 25 · contribution 40 · review 35) with raw counts attached so any holder can recompute it. Never an AI detection score.
## Review claim
Separate signed claim bound to exact content bytes stating an identified human read them. Signed by a human-role key only; never changes declared composition.
## Derivation claim
Build-key-signed claim linking built output bytes to sealed source inputs, carrying embedded human reviews verbatim across a build.
## Evidence ledger
External tool's per-unit record of what stands behind a document; Innsigle checks subject digest and recounted totals and signs the summary without issuing a truth verdict.
## Key endorsement
Signed statement by one issuer key recognizing another key (such as a human key endorsing a CI build key or a peer issuer in a web of trust).
## Sources
- [Claim system](../artifacts/claim-system/)
- [DESIGN.md](../artifacts/design/)