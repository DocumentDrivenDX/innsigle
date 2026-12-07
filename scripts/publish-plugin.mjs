#!/usr/bin/env node
/**
 * Copies the Innsigle dual-host plugin tree (plugin.json, .claude-plugin/plugin.json,
 * skills/) into a local checkout of DocumentDrivenDX/plugins at plugins/innsigle.
 * Changes nothing else there and commits/pushes nothing.
 *
 *   node scripts/publish-plugin.mjs <path to DocumentDrivenDX/plugins checkout>
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MARKETPLACE = "documentdrivendx";
const PLUGIN_SOURCE = "./plugins/innsigle";

export function publishPluginInto(marketplaceDir, sourceRoot = root) {
  const manifestPath = join(marketplaceDir, ".claude-plugin", "marketplace.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`${marketplaceDir} holds no .claude-plugin/marketplace.json`);
  }
  const marketplace = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entry = marketplace.plugins?.find((p) => p.name === "innsigle");
  if (marketplace.name !== MARKETPLACE || entry?.source !== PLUGIN_SOURCE) {
    throw new Error(
      `marketplace must be named ${MARKETPLACE} and list innsigle at ${PLUGIN_SOURCE}`,
    );
  }
  const pkg = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8"));
  const agy = JSON.parse(readFileSync(join(sourceRoot, "plugin.json"), "utf8"));
  const claude = JSON.parse(
    readFileSync(join(sourceRoot, ".claude-plugin", "plugin.json"), "utf8"),
  );
  if (agy.version !== pkg.version || claude.version !== pkg.version) {
    throw new Error(
      `version mismatch: package.json=${pkg.version}, plugin.json=${agy.version}, .claude-plugin/plugin.json=${claude.version}`,
    );
  }
  const target = join(marketplaceDir, "plugins", "innsigle");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, ".claude-plugin"), { recursive: true });
  cpSync(join(sourceRoot, "plugin.json"), join(target, "plugin.json"));
  cpSync(
    join(sourceRoot, ".claude-plugin", "plugin.json"),
    join(target, ".claude-plugin", "plugin.json"),
  );
  cpSync(join(sourceRoot, "skills"), join(target, "skills"), { recursive: true });
  return { version: pkg.version, target };
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node scripts/publish-plugin.mjs <path to DocumentDrivenDX/plugins>");
    process.exit(2);
  }
  const done = publishPluginInto(resolve(dir));
  console.log(`wrote plugins/innsigle ${done.version} → ${done.target}`);
}
