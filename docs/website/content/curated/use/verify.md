---
title: Verify
nav: use
weight: 23
parent: use
description: What Innsigle verification checks: and what it does not.
---

# Verify

Think of a signed Innsigle like a careful postage mark: it ties **who sealed**,
**what they declared about production**, and **which exact file** they sealed.
It is not a fact-checker and not an AI detector.

## What VALID means

When `innsigle verify` prints **VALID**:

1. The signature checks out for the issuer key
2. The content SHA-256 matches the subject in the claim
3. You can read the colophon (composition + ingredients) that was sealed

When the page is only marked and **not** signed, treat it as a **declaration**.
still a valid use of the seal family, without cryptographic standing.

## What it does not mean

- The prose is true or complete
- A platform or government certified the content
- Models were or were not used beyond what the colophon declares

### Check it

```bash
curl -sL -o page.html https://documentdrivendx.github.io/innsigle/sample/
curl -sL -o att.json https://documentdrivendx.github.io/innsigle/sample/.well-known/innsigle/claims/index.attestation.json
curl -sL -o keys.json https://documentdrivendx.github.io/innsigle/sample/.well-known/innsigle/keys.json
bunx innsigle verify --attestation att.json --content page.html --keys keys.json
```

Expect: `VALID`. Live: [Sample](../../sample/).

When the CLI fetches a live URL (`innsigle verify <url>`), each document is
capped at **16 MiB**, and redirects are followed manually for up to **5 hops**
on any host. A redirect that loops past the hop limit, downgrades https to
http, or leaves the http(s) schemes is refused rather than followed. These
bounds apply to the CLI, not to the browser verifier.

## Hierarchy on a verify view

1. **Primary:** Signature valid or invalid; issuer when valid. Or “unsigned declaration.”
2. **Secondary:** Composition and ingredient list (colophon).
3. **Tertiary:** Content fingerprint, timestamps, raw claim download.

## What the CLI checks

1. Load attestation + keys
2. Issuer public key present and not revoked
3. SHA-256 of content matches subject digest
4. Ed25519 over the canonical claim payload

| Layer | What it answers |
|-------|-----------------|
| Crypto valid | Did this key seal this colophon for these bytes? |
| Discovery | Absolute keys URL is inside the signed claim |
| Recognized | You pin that fingerprint, and/or follow key-endorsements (published statements naming another fingerprint). On this site the human key endorses the build key, so a generated-page seal can be recognized without pinning the CI key. |
| Derived page | The HTML colophon quotes the **source** attestation. VALID is for those markdown bytes, not the rendered HTML. |

A pin is only a fingerprint, so the CLI cannot look up what a pinned key has
published. It reads endorsements listed in the issuer's own key file (for a
`https://` verify) and those in the project's
`.innsigle/public/endorsements/`. If the pinned key published its endorsement
elsewhere, download that `*.attestation.json` file into a directory and pass it:

```bash
innsigle verify https://example.com/page.html --pin <key_id> --endorsements-dir ./endorsements
```

The CLI checks the endorsement against the endorser's public key. A `https://`
verify fetches that key from the endorsement's signed `issuer.key_url`; a verify
of local files needs it in the `--keys` file.

`issuer.id` is a display slug and may collide. Prefer **fingerprints**.

Issuer documents can live on any durable HTTPS URL (gist, Pages, free host). A
social bio **issuer card** is discovery only, not a signature. See
[Issuer](../issuer/).

## Spec

Crypto: [ADR-001](../../reference/artifacts/adrs/adr-001-signing-and-canonicalization/).
Issuer URL and web of trust: [ADR-003](../../reference/artifacts/adrs/adr-003-issuer-url-and-web-of-trust/).
Human vs build keys, derived pages: [ADR-004](../../reference/artifacts/adrs/adr-004-human-and-build-keys/).
