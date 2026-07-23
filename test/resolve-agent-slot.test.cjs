"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  AgentSlotResolutionError,
  parseResolverArguments,
  resolveAgentSlot,
} = require("../plugins/codex-micro-light/skills/setmicrolight/scripts/lib/resolve-agent-slot.cjs");

const THREAD_ID = "11111111-2222-4333-8444-555555555555";

function fakeDependencies({ state = {}, recentIds = [] } = {}) {
  const calls = { reads: [], queries: [] };
  return {
    calls,
    dependencies: {
      homedir: () => "/Users/example",
      readFileSync(filePath, encoding) {
        calls.reads.push({ filePath, encoding });
        return JSON.stringify(state);
      },
      execFileSync(filePath, args, options) {
        calls.queries.push({ filePath, args, options });
        return recentIds.length ? `${recentIds.join("\n")}\n` : "";
      },
    },
  };
}

function captureResolutionError(fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AgentSlotResolutionError);
    captureResolutionError.lastError = error;
    return true;
  });
  return captureResolutionError.lastError;
}

test("parses --thread-id and --slot", () => {
  assert.deepEqual(
    parseResolverArguments(["--thread-id", THREAD_ID, "--slot", "4"]),
    { threadId: THREAD_ID, slot: "4" },
  );
});

test("explicit slot bypasses state and database reads", () => {
  const dependencies = {
    readFileSync() {
      throw new Error("should not read state");
    },
    execFileSync() {
      throw new Error("should not query database");
    },
  };

  assert.deepEqual(resolveAgentSlot({ slot: 6, env: {} }, dependencies), {
    slot: 6,
    zeroBasedSlot: 5,
    threadId: null,
    source: "explicit",
    assignmentKey: null,
  });
});

test("rejects an invalid explicit slot", () => {
  const error = captureResolutionError(() =>
    resolveAgentSlot({ slot: 7, env: {} }),
  );
  assert.equal(error.code, "INVALID_SLOT");
  assert.match(error.message, /1 through 6/);
});

test("--thread-id takes precedence over CODEX_THREAD_ID in recent mode", () => {
  const { dependencies, calls } = fakeDependencies({
    recentIds: ["newest", THREAD_ID, "third"],
  });
  const result = resolveAgentSlot(
    {
      argv: ["--thread-id", THREAD_ID],
      env: { CODEX_THREAD_ID: "different" },
    },
    dependencies,
  );

  assert.deepEqual(result, {
    slot: 2,
    zeroBasedSlot: 1,
    threadId: THREAD_ID,
    source: "recent",
    assignmentKey: null,
  });
  assert.equal(calls.reads.length, 1);
  assert.equal(calls.queries.length, 1);
  assert.equal(calls.queries[0].filePath, "/usr/bin/sqlite3");
  assert.deepEqual(calls.queries[0].args.slice(0, 3), [
    "-batch",
    "-noheader",
    "/Users/example/.codex/state_5.sqlite",
  ]);
  assert.match(calls.queries[0].args[3], /thread_source = 'user'/);
  assert.match(calls.queries[0].args[3], /preview <> ''/);
  assert.match(calls.queries[0].args[3], /json_type\(source, '\$\.subagent'\)/);
  assert.match(calls.queries[0].args[3], /LIMIT 6/);
});

test("uses CODEX_THREAD_ID and defaults the source to recent", () => {
  const { dependencies } = fakeDependencies({ recentIds: [THREAD_ID] });
  const result = resolveAgentSlot(
    { env: { CODEX_THREAD_ID: THREAD_ID } },
    dependencies,
  );
  assert.equal(result.slot, 1);
  assert.equal(result.source, "recent");
});

test("reports when a task is outside the six recent Agent keys", () => {
  const { dependencies } = fakeDependencies({
    recentIds: ["one", "two", "three", "four", "five", "six"],
  });
  const error = captureResolutionError(() =>
    resolveAgentSlot(
      { env: { CODEX_THREAD_ID: THREAD_ID } },
      dependencies,
    ),
  );
  assert.equal(error.code, "THREAD_NOT_ASSIGNED");
  assert.match(error.message, /Custom assignments/);
  assert.deepEqual(error.details.assignedThreadIds, [
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
  ]);
});

test("rejects pinned mode because persisted order is not physical order", () => {
  const { dependencies } = fakeDependencies({
    state: {
      "codex-micro-agent-source": "pinned",
      "pinned-thread-ids": ["first", "second", THREAD_ID],
    },
  });
  const error = captureResolutionError(() =>
    resolveAgentSlot(
      { env: { CODEX_THREAD_ID: THREAD_ID } },
      dependencies,
    ),
  );
  assert.equal(error.code, "PINNED_SOURCE_UNSUPPORTED");
  assert.match(error.message, /persisted pin order/);
  assert.match(error.message, /Custom assignments/);
});

test("resolves custom assignments and returns the physical assignment key", () => {
  const { dependencies } = fakeDependencies({
    state: {
      "electron-persisted-atom-state": {
        "codex-micro-agent-source": "custom",
        "codex-micro-custom-agent-assignments": {
          AG00: null,
          AG01: { threadKey: `local:${THREAD_ID}` },
          AG02: { threadId: "another" },
          AG03: null,
          AG04: null,
          AG05: null,
        },
      },
    },
  });
  assert.deepEqual(
    resolveAgentSlot(
      { env: { CODEX_THREAD_ID: THREAD_ID } },
      dependencies,
    ),
    {
      slot: 2,
      zeroBasedSlot: 1,
      threadId: THREAD_ID,
      source: "custom",
      assignmentKey: "AG01",
    },
  );
});

test("reports an unassigned task in custom mode", () => {
  const { dependencies } = fakeDependencies({
    state: {
      "codex-micro-agent-source": "custom",
      "codex-micro-custom-agent-assignments": {
        AG00: { threadKey: "some-other-task" },
      },
    },
  });
  const error = captureResolutionError(() =>
    resolveAgentSlot(
      { env: { CODEX_THREAD_ID: THREAD_ID } },
      dependencies,
    ),
  );
  assert.equal(error.code, "THREAD_NOT_ASSIGNED");
  assert.match(error.message, /not assigned to any Codex Micro Agent key/);
});

test("rejects priority mode with an actionable explicit-slot fallback", () => {
  const { dependencies } = fakeDependencies({
    state: { "codex-micro-agent-source": "priority" },
  });
  const error = captureResolutionError(() =>
    resolveAgentSlot(
      { env: { CODEX_THREAD_ID: THREAD_ID } },
      dependencies,
    ),
  );
  assert.equal(error.code, "PRIORITY_SOURCE_UNSUPPORTED");
  assert.match(error.message, /live attention state/);
  assert.match(error.message, /--slot 1 through 6/);
});

test("requires a thread ID when there is no explicit slot", () => {
  const error = captureResolutionError(() =>
    resolveAgentSlot({ env: {} }),
  );
  assert.equal(error.code, "THREAD_ID_REQUIRED");
  assert.match(error.message, /CODEX_THREAD_ID/);
});

test("wraps malformed global state in a structured error", () => {
  const error = captureResolutionError(() =>
    resolveAgentSlot(
      { env: { CODEX_THREAD_ID: THREAD_ID }, homeDir: "/fake" },
      {
        readFileSync: () => "not json",
        execFileSync: () => "",
      },
    ),
  );
  assert.equal(error.code, "GLOBAL_STATE_INVALID");
  assert.match(error.message, /not valid JSON/);
});
