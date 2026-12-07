# innsigle-seal — install

An agent skill for consumer repos (Quarto/Hugo blogs, docs sites), usable in
Claude Code and Antigravity (`agy`). Ships in this repo under
`skills/innsigle-seal/` alongside dual-host plugin manifests (`plugin.json` and
`.claude-plugin/plugin.json`).

## Install as an Antigravity (`agy`) plugin

In the **Antigravity desktop app or IDE**, paste this prompt into a chat (no terminal needed):

> Clone `https://github.com/DocumentDrivenDX/plugins` into `~/.gemini/config/ddx-plugins` and register its `plugins/` folder in `~/.gemini/config/plugins.json`.

Or with the **`agy` CLI**:

```bash
agy plugin install https://github.com/DocumentDrivenDX/innsigle
# or from a local clone:
agy plugin install /path/to/innsigle
```

## Install into a consumer repo (Claude Code, shared with the team)

```bash
mkdir -p .claude/skills
cp -r /path/to/innsigle/skills/innsigle-seal .claude/skills/innsigle-seal
```

## Install for your user (Claude Code, all repos)

```bash
mkdir -p ~/.claude/skills
cp -r /path/to/innsigle/skills/innsigle-seal ~/.claude/skills/innsigle-seal
```

Or symlink to track updates from a clone:

```bash
ln -s /path/to/innsigle/skills/innsigle-seal ~/.claude/skills/innsigle-seal
```

Then ask your agent to "seal this post" or "check seals" — the skill covers
`status` → `provenance sync` → `seal --auto`, with the operator-review gate
(PROV-05) and the no-laundering rule (FR-4a) built in.
