"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  validateRepository,
} = require("../scripts/validate-repository.cjs");

const projectRoot = path.resolve(__dirname, "..");
const pluginRoot = path.join(projectRoot, "plugins", "codex-micro-light");
const skillRoot = path.join(pluginRoot, "skills", "setmicrolight");

test("repository metadata passes the standalone release validator", () => {
  assert.deepEqual(validateRepository(), []);
});

test("repository exposes a valid single-plugin marketplace layout", () => {
  const plugin = JSON.parse(
    fs.readFileSync(path.join(pluginRoot, ".codex-plugin", "plugin.json")),
  );
  const marketplace = JSON.parse(
    fs.readFileSync(
      path.join(projectRoot, ".agents", "plugins", "marketplace.json"),
    ),
  );

  assert.equal(plugin.name, "codex-micro-light");
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(plugin.skills, "./skills/");
  assert.equal(marketplace.name, "codex-micro-light");
  assert.deepEqual(
    marketplace.plugins.map((entry) => ({
      name: entry.name,
      path: entry.source?.path,
    })),
    [{ name: "codex-micro-light", path: "./plugins/codex-micro-light" }],
  );
});

test("plugin contains the complete executable skill", () => {
  const skill = fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
  const launcher = path.join(skillRoot, "scripts", "set-micro-light");

  assert.match(skill, /^---\nname: setmicrolight\n/m);
  assert.match(skill, /description:/);
  assert.ok(fs.statSync(launcher).mode & 0o111, "launcher must be executable");
  for (const relativePath of [
    "LICENSE.txt",
    "agents/openai.yaml",
    "references/compatibility.md",
    "scripts/set-micro-light.cjs",
    "scripts/lib/codex-micro-hid.cjs",
    "scripts/lib/hid-write-lock.cjs",
    "scripts/lib/resolve-agent-slot.cjs",
  ]) {
    assert.equal(
      fs.existsSync(path.join(skillRoot, relativePath)),
      true,
      `${relativePath} is missing`,
    );
  }
});
