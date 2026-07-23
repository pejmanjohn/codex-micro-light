#!/usr/bin/env node
"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const AGENT_SLOT_COUNT = 6;
const DEFAULT_SOURCE = "recent";
const SQLITE_PATH = "/usr/bin/sqlite3";

class AgentSlotResolutionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AgentSlotResolutionError";
    this.code = code;
    this.details = details;
  }
}

function parseResolverArguments(argv) {
  const options = {};

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== "--thread-id" && argument !== "--slot") {
      throw new AgentSlotResolutionError(
        "INVALID_ARGUMENT",
        `Unknown resolver argument: ${argument}`,
      );
    }

    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new AgentSlotResolutionError(
        "INVALID_ARGUMENT",
        `Missing value for ${argument}`,
      );
    }

    if (argument === "--thread-id") options.threadId = value;
    if (argument === "--slot") options.slot = value;
    index += 1;
  }

  return options;
}

function normalizeThreadId(value) {
  if (value === undefined || value === null) return null;
  const threadId = String(value).trim();
  return threadId || null;
}

function normalizeHumanSlot(value) {
  if (value === undefined || value === null || value === "") return null;

  const slot = Number(value);
  if (!Number.isInteger(slot) || slot < 1 || slot > AGENT_SLOT_COUNT) {
    throw new AgentSlotResolutionError(
      "INVALID_SLOT",
      `--slot must be an integer from 1 through ${AGENT_SLOT_COUNT}`,
      { slot: value },
    );
  }

  return slot;
}

function persistedValue(globalState, key) {
  if (
    globalState &&
    typeof globalState === "object" &&
    Object.prototype.hasOwnProperty.call(globalState, key)
  ) {
    return globalState[key];
  }

  const atoms = globalState?.["electron-persisted-atom-state"];
  if (
    atoms &&
    typeof atoms === "object" &&
    Object.prototype.hasOwnProperty.call(atoms, key)
  ) {
    return atoms[key];
  }

  return undefined;
}

function unwrapScalar(value) {
  if (
    value &&
    typeof value === "object" &&
    Object.prototype.hasOwnProperty.call(value, "value")
  ) {
    return value.value;
  }
  return value;
}

function readGlobalState(statePath, readFileSync) {
  let contents;
  try {
    contents = readFileSync(statePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new AgentSlotResolutionError(
      "GLOBAL_STATE_READ_FAILED",
      `Could not read Codex global state at ${statePath}: ${error.message}`,
      { statePath },
    );
  }

  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new AgentSlotResolutionError(
      "GLOBAL_STATE_INVALID",
      `Codex global state is not valid JSON at ${statePath}: ${error.message}`,
      { statePath },
    );
  }
}

function sourceFromGlobalState(globalState) {
  const stored = unwrapScalar(
    persistedValue(globalState, "codex-micro-agent-source"),
  );
  if (stored === undefined || stored === null || stored === "") {
    return DEFAULT_SOURCE;
  }
  return String(stored).trim().toLowerCase();
}

function resultForIndex({ index, threadId, source, assignmentKey = null }) {
  return {
    slot: index + 1,
    zeroBasedSlot: index,
    threadId,
    source,
    assignmentKey,
  };
}

function queryRecentThreadIds(databasePath, execFileSync, sqlitePath) {
  const sql = [
    "WITH visible AS (",
    "SELECT id, CASE WHEN recency_at_ms > 0 THEN recency_at_ms ELSE updated_at_ms END AS at",
    "FROM threads",
    "WHERE archived = 0 AND preview <> ''",
    "AND (thread_source = 'user' OR (thread_source IS NULL",
    "AND NOT (json_valid(source) AND json_type(source, '$.subagent') IS NOT NULL)))",
    ") SELECT id FROM visible",
    "ORDER BY at DESC, id DESC",
    `LIMIT ${AGENT_SLOT_COUNT};`,
  ].join(" ");

  let output;
  try {
    output = execFileSync(
      sqlitePath,
      ["-batch", "-noheader", databasePath, sql],
      { encoding: "utf8" },
    );
  } catch (error) {
    const detail = error?.stderr?.toString().trim() || error.message;
    throw new AgentSlotResolutionError(
      "THREAD_DATABASE_QUERY_FAILED",
      `Could not read recent Codex tasks from ${databasePath}: ${detail}`,
      { databasePath, sqlitePath },
    );
  }

  return String(output)
    .split(/\r?\n/)
    .map((id) => id.trim())
    .filter(Boolean)
    .slice(0, AGENT_SLOT_COUNT);
}

function resolveRecent({ threadId, databasePath, execFileSync, sqlitePath }) {
  const threadIds = queryRecentThreadIds(
    databasePath,
    execFileSync,
    sqlitePath,
  );
  const index = threadIds.indexOf(threadId);

  if (index === -1) {
    throw new AgentSlotResolutionError(
      "THREAD_NOT_ASSIGNED",
      "This task is not among the six tasks currently assigned to Codex Micro in Most recent chats mode. Open or update this task, choose Custom assignments, or pass --slot 1 through 6.",
      { threadId, source: "recent", assignedThreadIds: threadIds },
    );
  }

  return resultForIndex({ index, threadId, source: "recent" });
}

function assignmentThreadKey(assignment) {
  if (typeof assignment === "string") return assignment;
  if (!assignment || typeof assignment !== "object") return null;

  for (const key of ["threadKey", "threadId", "thread_id", "id"]) {
    if (typeof assignment[key] === "string") return assignment[key];
  }

  return null;
}

function threadKeyMatches(threadKey, threadId) {
  if (!threadKey) return false;
  return (
    threadKey === threadId ||
    threadKey.endsWith(`:${threadId}`) ||
    threadKey.endsWith(`/${threadId}`)
  );
}

function normalizeCustomAssignments(value) {
  const unwrapped = unwrapScalar(value);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    return null;
  }
  return unwrapped;
}

function resolveCustom({ threadId, globalState }) {
  const assignments = normalizeCustomAssignments(
    persistedValue(globalState, "codex-micro-custom-agent-assignments"),
  );

  if (!assignments) {
    throw new AgentSlotResolutionError(
      "CUSTOM_ASSIGNMENTS_UNAVAILABLE",
      "Codex Micro is using Custom assignments, but no saved assignments were found. Assign this task to an Agent key in Codex Micro settings or pass --slot 1 through 6.",
      { threadId, source: "custom" },
    );
  }

  for (let index = 0; index < AGENT_SLOT_COUNT; index += 1) {
    const assignmentKey = `AG${String(index).padStart(2, "0")}`;
    const threadKey = assignmentThreadKey(assignments[assignmentKey]);
    if (threadKeyMatches(threadKey, threadId)) {
      return resultForIndex({
        index,
        threadId,
        source: "custom",
        assignmentKey,
      });
    }
  }

  throw new AgentSlotResolutionError(
    "THREAD_NOT_ASSIGNED",
    "This task is not assigned to any Codex Micro Agent key in Custom assignments mode. Assign it in Codex Micro settings or pass --slot 1 through 6.",
    { threadId, source: "custom" },
  );
}

function resolveAgentSlot(options = {}, dependencies = {}) {
  const parsed = parseResolverArguments(options.argv ?? []);
  const env = options.env ?? process.env;
  const explicitSlot = normalizeHumanSlot(options.slot ?? parsed.slot);
  const threadId = normalizeThreadId(
    options.threadId ?? parsed.threadId ?? env.CODEX_THREAD_ID,
  );

  if (explicitSlot !== null) {
    return resultForIndex({
      index: explicitSlot - 1,
      threadId,
      source: "explicit",
    });
  }

  if (!threadId) {
    throw new AgentSlotResolutionError(
      "THREAD_ID_REQUIRED",
      "Could not determine the current Codex task. Run from a Codex task with CODEX_THREAD_ID set, pass --thread-id, or choose a physical key with --slot 1 through 6.",
    );
  }

  const homedir = dependencies.homedir ?? os.homedir;
  const readFileSync = dependencies.readFileSync ?? fs.readFileSync;
  const execFileSync = dependencies.execFileSync ?? childProcess.execFileSync;
  const homeDir = options.homeDir ?? homedir();
  const statePath =
    options.statePath ?? path.join(homeDir, ".codex", ".codex-global-state.json");
  const databasePath =
    options.databasePath ?? path.join(homeDir, ".codex", "state_5.sqlite");
  const sqlitePath = options.sqlitePath ?? SQLITE_PATH;
  const globalState = readGlobalState(statePath, readFileSync);
  const source = sourceFromGlobalState(globalState);

  if (source === "recent") {
    return resolveRecent({
      threadId,
      databasePath,
      execFileSync,
      sqlitePath,
    });
  }
  if (source === "pinned") {
    throw new AgentSlotResolutionError(
      "PINNED_SOURCE_UNSUPPORTED",
      "Codex Micro Pinned chats cannot be mapped safely because persisted pin order may differ from the six physical Agent keys. Switch Agent keys to Custom assignments, use Most recent chats interactively, or pass --slot 1 through 6.",
      { threadId, source },
    );
  }
  if (source === "custom") return resolveCustom({ threadId, globalState });
  if (source === "priority") {
    throw new AgentSlotResolutionError(
      "PRIORITY_SOURCE_UNSUPPORTED",
      "Codex Micro Priority chats depend on live attention state and cannot be resolved safely from persisted files. Pass --slot 1 through 6 or switch Agent keys to Most recent chats or Custom assignments.",
      { threadId, source },
    );
  }

  throw new AgentSlotResolutionError(
    "UNKNOWN_AGENT_SOURCE",
    `Unsupported Codex Micro Agent-key source: ${source}. Pass --slot 1 through 6 or choose Most recent chats or Custom assignments.`,
    { threadId, source },
  );
}

function main() {
  try {
    const result = resolveAgentSlot({ argv: process.argv.slice(2) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  AGENT_SLOT_COUNT,
  AgentSlotResolutionError,
  assignmentThreadKey,
  parseResolverArguments,
  persistedValue,
  queryRecentThreadIds,
  resolveAgentSlot,
  sourceFromGlobalState,
  threadKeyMatches,
};
