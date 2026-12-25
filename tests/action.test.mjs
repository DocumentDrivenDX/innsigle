import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

it("the composite action runs the CLI shipped with it", () => {
  const action = Bun.YAML.parse(readFileSync(join(root, "action.yml"), "utf8"));
  const step = action.runs.steps.find((s) => s.run);
  const inputs = Object.fromEntries(
    Object.entries(step.env).map(([name, value]) => [
      name,
      value.replace(/\$\{\{ inputs\.([\w-]+) \}\}/, (_, input) => action.inputs[input].default),
    ]),
  );
  assert.equal(inputs.INNSIGLE_MODE, "verify");

  const repo = mkdtempSync(join(tmpdir(), "innsigle-action-"));
  try {
    const bin = join(repo, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "bunx"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
    writeFileSync(join(repo, "page.html"), "<p>hi</p>\n");
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [join(root, "src/cli.mjs"), ...args], { cwd: repo, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr + r.stdout);
    };
    cli("init", "--local", "--site-url", "https://action.example");
    cli("seal", "page.html", "--kind", "human-authored");

    const r = spawnSync("bash", ["-c", step.run], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        ...inputs,
        PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
        GITHUB_ACTION_PATH: root,
      },
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^VALID page\.html/m);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
