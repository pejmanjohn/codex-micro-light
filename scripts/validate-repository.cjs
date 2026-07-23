#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const pluginRoot = path.join(projectRoot, "plugins", "codex-micro-light");
const skillRoot = path.join(pluginRoot, "skills", "setmicrolight");
const repositoryUrl = "https://github.com/pejmanjohn/codex-micro-light";

function readJson(filePath, errors) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    errors.push(`${path.relative(projectRoot, filePath)}: ${error.message}`);
    return {};
  }
}

function requireString(object, field, label, errors) {
  if (typeof object?.[field] !== "string" || !object[field].trim()) {
    errors.push(`${label}.${field} must be a non-empty string`);
  }
}

function rejectUnknown(object, allowed, label, errors) {
  for (const field of Object.keys(object ?? {})) {
    if (!allowed.has(field)) errors.push(`${label}.${field} is not supported`);
  }
}

function validatePlugin(plugin, errors) {
  rejectUnknown(
    plugin,
    new Set([
      "id",
      "name",
      "version",
      "description",
      "author",
      "homepage",
      "repository",
      "license",
      "keywords",
      "skills",
      "apps",
      "mcpServers",
      "interface",
    ]),
    "plugin",
    errors,
  );
  for (const field of ["name", "version", "description", "license", "skills"]) {
    requireString(plugin, field, "plugin", errors);
  }
  if (plugin.name !== "codex-micro-light") {
    errors.push("plugin.name must match plugins/codex-micro-light");
  }
  if (!/^\d+\.\d+\.\d+$/.test(plugin.version ?? "")) {
    errors.push("plugin.version must use strict semantic versioning");
  }
  if (plugin.skills !== "./skills/") {
    errors.push("plugin.skills must be ./skills/");
  }
  requireString(plugin.author, "name", "plugin.author", errors);
  if (plugin.author?.url !== "https://github.com/pejmanjohn") {
    errors.push("plugin.author.url must identify the GitHub publisher");
  }
  for (const field of ["homepage", "repository"]) {
    if (plugin[field] !== repositoryUrl) {
      errors.push(`plugin.${field} must match the public repository URL`);
    }
  }
  if (
    !Array.isArray(plugin.keywords) ||
    !plugin.keywords.every((value) => typeof value === "string" && value.trim())
  ) {
    errors.push("plugin.keywords must be an array of non-empty strings");
  }

  const interfaceMetadata = plugin.interface;
  if (!interfaceMetadata || typeof interfaceMetadata !== "object") {
    errors.push("plugin.interface must be an object");
    return;
  }
  rejectUnknown(
    interfaceMetadata,
    new Set([
      "displayName",
      "shortDescription",
      "longDescription",
      "developerName",
      "category",
      "capabilities",
      "websiteURL",
      "privacyPolicyURL",
      "termsOfServiceURL",
      "brandColor",
      "composerIcon",
      "logo",
      "logoDark",
      "screenshots",
      "defaultPrompt",
      "default_prompt",
    ]),
    "plugin.interface",
    errors,
  );
  for (const field of [
    "displayName",
    "shortDescription",
    "longDescription",
    "developerName",
    "category",
  ]) {
    requireString(interfaceMetadata, field, "plugin.interface", errors);
  }
  if (
    !Array.isArray(interfaceMetadata.capabilities) ||
    !interfaceMetadata.capabilities.every(
      (value) => typeof value === "string" && value.trim(),
    )
  ) {
    errors.push("plugin.interface.capabilities must be an array of strings");
  }
  if (
    !Array.isArray(interfaceMetadata.defaultPrompt) ||
    interfaceMetadata.defaultPrompt.length === 0 ||
    interfaceMetadata.defaultPrompt.length > 3 ||
    !interfaceMetadata.defaultPrompt.every(
      (value) =>
        typeof value === "string" && value.trim() && value.length <= 128,
    )
  ) {
    errors.push("plugin.interface.defaultPrompt must contain 1-3 prompts of at most 128 characters");
  }
  if (interfaceMetadata.websiteURL !== repositoryUrl) {
    errors.push("plugin.interface.websiteURL must match the public repository URL");
  }
}

function validateMarketplace(marketplace, plugin, errors) {
  requireString(marketplace, "name", "marketplace", errors);
  requireString(marketplace.interface, "displayName", "marketplace.interface", errors);
  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length !== 1) {
    errors.push("marketplace.plugins must contain exactly one plugin");
    return;
  }

  const entry = marketplace.plugins[0];
  if (entry.name !== plugin.name) {
    errors.push("marketplace plugin name must match plugin.name");
  }
  if (entry.source?.source !== "local") {
    errors.push("marketplace plugin source must be local");
  }
  if (entry.source?.path !== "./plugins/codex-micro-light") {
    errors.push("marketplace plugin path must be ./plugins/codex-micro-light");
  }
  if (!fs.existsSync(path.join(projectRoot, entry.source?.path ?? "missing"))) {
    errors.push("marketplace plugin path does not exist");
  }
  if (!new Set(["AVAILABLE", "INSTALLED_BY_DEFAULT", "NOT_AVAILABLE"]).has(
    entry.policy?.installation,
  )) {
    errors.push("marketplace policy.installation is invalid");
  }
  if (!new Set(["ON_INSTALL", "ON_USE"]).has(entry.policy?.authentication)) {
    errors.push("marketplace policy.authentication is invalid");
  }
  requireString(entry, "category", "marketplace.plugins[0]", errors);
  if (entry.category !== plugin.interface?.category) {
    errors.push("marketplace category must match plugin.interface.category");
  }
}

function validateSkill(errors) {
  const skillPath = path.join(skillRoot, "SKILL.md");
  const contents = fs.readFileSync(skillPath, "utf8");
  const frontmatter = contents.match(/^---\n([\s\S]*?)\n---\n/);
  if (!frontmatter) {
    errors.push("SKILL.md must start with YAML frontmatter");
    return;
  }

  const fields = Object.fromEntries(
    frontmatter[1].split("\n").map((line) => {
      const separator = line.indexOf(":");
      return separator === -1
        ? [line.trim(), ""]
        : [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
    }),
  );
  if (Object.keys(fields).sort().join(",") !== "description,name") {
    errors.push("SKILL.md frontmatter must contain only name and description");
  }
  if (fields.name !== "setmicrolight") {
    errors.push("SKILL.md name must be setmicrolight");
  }
  if (!fields.description) {
    errors.push("SKILL.md description must be non-empty");
  }

  const openaiYaml = fs.readFileSync(
    path.join(skillRoot, "agents", "openai.yaml"),
    "utf8",
  );
  for (const field of ["display_name", "short_description", "default_prompt"]) {
    if (!new RegExp(`^\\s*${field}:\\s*.+$`, "m").test(openaiYaml)) {
      errors.push(`agents/openai.yaml is missing ${field}`);
    }
  }

  const launcher = path.join(skillRoot, "scripts", "set-micro-light");
  if (!(fs.statSync(launcher).mode & 0o111)) {
    errors.push("scripts/set-micro-light must be executable");
  }
}

function validateRepository() {
  const errors = [];
  const plugin = readJson(
    path.join(pluginRoot, ".codex-plugin", "plugin.json"),
    errors,
  );
  const marketplace = readJson(
    path.join(projectRoot, ".agents", "plugins", "marketplace.json"),
    errors,
  );
  validatePlugin(plugin, errors);
  validateMarketplace(marketplace, plugin, errors);
  validateSkill(errors);
  const readme = fs.readFileSync(path.join(projectRoot, "README.md"), "utf8");
  if (!readme.includes("pejmanjohn/codex-micro-light")) {
    errors.push("README.md must contain the public GitHub repository slug");
  }
  if (readme.includes("<owner>/<repository>")) {
    errors.push("README.md still contains an installation placeholder");
  }
  return errors;
}

if (require.main === module) {
  const errors = validateRepository();
  if (errors.length > 0) {
    process.stderr.write(`${errors.map((error) => `- ${error}`).join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("Repository validation passed.\n");
  }
}

module.exports = { validateRepository };
