---
title: CLI
nav: use
weight: 21
parent: use
description: Install and run Innsigle: keygen, claim, sign, verify.
---

# CLI

Get a small tool that can **declare how a file was made**, optionally **sign**
that declaration to the file bytes, and **verify** someone else’s seal. Node 20+.

## Install

Not on the public npm registry yet. Install from GitHub or a clone.

### From GitHub

```bash
npm install github:DocumentDrivenDX/innsigle
npx innsigle
# or: ./node_modules/.bin/innsigle
```

Global (optional):

```bash
npm install -g github:DocumentDrivenDX/innsigle
innsigle
```

### From a clone

```bash
git clone https://github.com/DocumentDrivenDX/innsigle.git
cd innsigle
npm install -g . # or: npm link
innsigle
```

Without installing the bin, from the repo root:

```bash
node src/cli.mjs
```

Running with no arguments prints the command list (exit code 1).

### Agent plugin (Claude Code & Antigravity)

Install the `innsigle` plugin (`innsigle-seal` and `innsigle-session` skills) from the [DocumentDrivenDX plugin catalog](https://github.com/DocumentDrivenDX/plugins).

In **Google Antigravity** (desktop app or IDE), paste this prompt into a chat to install without using a terminal:

> Clone `https://github.com/DocumentDrivenDX/plugins` into `~/.gemini/config/ddx-plugins` and register its `plugins/` folder in `~/.gemini/config/plugins.json`.

With the `agy` CLI, you can install directly from GitHub:

```bash
agy plugin install https://github.com/DocumentDrivenDX/innsigle
```

In **Claude Code**:

```bash
claude plugin marketplace add DocumentDrivenDX/plugins
claude plugin install innsigle@documentdrivendx
```

## Init a repo (1Password house key)

One-time setup. Needs `op` signed in. Writes only under **`.innsigle/`** — no
framework-specific publish tree.

```bash
innsigle init --onepassword --site-url https://example.com
# optional: --issuer-id my-house --vault Private
```

| Path | Contents |
|------|----------|
| `.innsigle/config.json` | Commit-safe: `key_id`, `key_url`, 1Password `op://…` ref |
| `.innsigle/public/keys.json` | Public issuer document (staging) |
| `.innsigle/AGENTS.md` | How agents copy staging into a site build |
| 1Password Secure Note | Private key only (not in git) |

**Publish contract** (your build or an agent): copy
`.innsigle/public/` → site `/.well-known/innsigle/` so keys are at
`https://…/.well-known/innsigle/keys.json`.

After init, everyday commands stay short — repo config + 1Password supply the rest.

For a HELIX-style docs site, add `--content-root` so slugs match the content
tree, then split keys (ADR-004):

```bash
innsigle init --onepassword --site-url https://example.com/ \
  --content-root docs/website/content
# then add keys.build + INNSIGLE_BUILD_KEY (CI); human key stays in 1Password
innsigle endorse --subject-key-id ed25519:… --purpose build-signing
innsigle seal --all --role human    # mixed / human-authored, locally
innsigle seal --all --role build    # generated, in CI
innsigle publish site
innsigle verify --all
```

Hugo mounts and the colophon partial: [integrations/hugo](https://github.com/DocumentDrivenDX/innsigle/tree/main/integrations/hugo).

## Seal a page

```bash
# After init (preferred):
innsigle seal ./page.html
innsigle verify ./page.html

# Optional colophon control:
#   --kind model-primary|human-authored|mixed
#   or commit .innsigle/colo.json
#   or --colo path.json

# Manual keygen still available (no 1Password):
innsigle keygen --out-dir ./keys
innsigle keys template \
 --issuer-id my-house --issuer-name "My House" \
 --public-key "$(cat keys/ed25519.pub.raw.b64url)" \
 --key-id "$(cat keys/key-id.txt)" \
 --out keys.json
innsigle claim build --content ./page.html --colo colo.json \
 --issuer-id my-house --issuer-name "My House" \
 --key-id "$(cat keys/key-id.txt)" \
 --key-url https://example.com/.well-known/innsigle/keys.json \
 --out claim.json
innsigle sign --claim claim.json --key keys/ed25519.priv.pem --out att.json
innsigle verify --attestation att.json --content ./page.html --keys keys.json
```

Keep the private key offline (1Password via init, or local PEM). `key_url` must
be an **absolute** URL; relative paths are rejected.

### Config layers

| Layer | Path | Role |
|-------|------|------|
| Repo | `.innsigle/config.json` | Issuer, `key_url`, `op://` private key ref |
| User (optional) | `~/.config/innsigle/config.json` | e.g. `default_composition` |
| 1Password | via `op read` | Private key only |

### Check it (live sample)

What we claim: the microsite sample still verifies after install.

```bash
curl -sL -o page.html https://documentdrivendx.github.io/innsigle/sample/
curl -sL -o att.json https://documentdrivendx.github.io/innsigle/sample/.well-known/innsigle/claims/index.attestation.json
curl -sL -o keys.json https://documentdrivendx.github.io/innsigle/sample/.well-known/innsigle/keys.json
npx innsigle verify --attestation att.json --content page.html --keys keys.json
```

Expect: `VALID`.

## Other commands

| Command | Role |
|---------|------|
| `innsigle colo example --kind …` | Print example colophon JSON |
| `innsigle seal --all` / `publish` | Helix microsite: seal every `content_globs` file; copy well-known |
| `innsigle profile init` / `add` / `render` | Maker page and plain (unsigned) seals; no keys |
| `innsigle provenance build …` | Journal → detailed session provenance |
| `innsigle provenance propose-colo …` | Session record → draft colophon |
| `innsigle provenance import claude-code\|antigravity <jsonl>` | Raw agent transcript → journal v1 (counts/paths only) |
| `innsigle provenance sync <file> [--harness auto\|claude-code\|antigravity]` | Sync Claude Code and Antigravity sessions touching `<file>` |

## Next

- [Maker profile](../profile/): plain seals and a bio URL (no keys)
- [Seal a docs page](../walkthrough-docs/): full walkthrough
- [Hugo site](../walkthrough-hugo/): init → `.innsigle/` → publish wire (screencast)
- [Issuer](../issuer/): keys without a server
- [Verify](../verify/): what VALID means (and does not)

Spec detail (flags, exit codes):
[claim and CLI contract](../../reference/artifacts/contracts/contract-001-claim-and-cli/).
