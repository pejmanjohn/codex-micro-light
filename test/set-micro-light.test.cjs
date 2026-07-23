"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const {
  applyClaimedState,
  claimIdForTarget,
  decodeWorkerPayload,
  execute,
  holdState,
  parseArguments,
  readClaim,
  resolveColor,
  writeClaim,
} = require("../plugins/codex-micro-light/skills/setmicrolight/scripts/set-micro-light.cjs");

function fakeFileSystem() {
  const files = new Map();
  return {
    files,
    mkdirSync() {},
    writeFileSync(filePath, value) {
      files.set(filePath, String(value));
    },
    renameSync(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
    readFileSync(filePath) {
      if (!files.has(filePath)) {
        const error = new Error("not found");
        error.code = "ENOENT";
        throw error;
      }
      return files.get(filePath);
    },
    readdirSync(directory) {
      return [...files.keys()]
        .filter((filePath) => filePath.startsWith(`${directory}/`))
        .map((filePath) => filePath.slice(directory.length + 1));
    },
    unlinkSync(filePath) {
      if (!files.delete(filePath)) {
        const error = new Error("not found");
        error.code = "ENOENT";
        throw error;
      }
    },
  };
}

function fakeDeviceClass(log) {
  return class FakeDevice {
    async connect() {
      log.push({ type: "connect" });
    }

    async setThread(state) {
      log.push({ type: "setThread", state });
      return { result: { ok: 1 } };
    }

    async close() {
      log.push({ type: "close" });
    }
  };
}

test("accepts a color-first shorthand and boolean flags", () => {
  assert.deepEqual(
    parseArguments(["purple", "--hold-seconds", "45", "--dry-run"]),
    {
      command: "flash",
      options: {
        color: "purple",
        "hold-seconds": "45",
        "dry-run": true,
      },
    },
  );
});

test("accepts explicit commands and rejects duplicate color input", () => {
  assert.deepEqual(parseArguments(["set", "#123456", "--effect", "solid"]), {
    command: "set",
    options: { color: "#123456", effect: "solid" },
  });
  assert.throws(
    () => parseArguments(["green", "--color", "blue"]),
    /Specify the color once/,
  );
});

test("maps named colors and preserves arbitrary RGB values", () => {
  assert.equal(resolveColor("green"), 0x00ff4c);
  assert.equal(resolveColor("purple"), 0xff00ff);
  assert.equal(resolveColor("#123AbC"), 0x123abc);
});

test("dry run resolves a physical slot without opening HID", async () => {
  const result = await execute(
    "flash",
    { slot: "3", color: "cyan", "dry-run": true },
    {
      Device: class {
        constructor() {
          throw new Error("HID should not open");
        }
      },
      env: {},
    },
  );

  assert.equal(result.dryRun, true);
  assert.equal(result.target.slot, 3);
  assert.equal(result.target.source, "explicit");
  assert.equal(result.lighting.color, "#00D7FF");
});

test("set writes one partial Agent-key state", async () => {
  const log = [];
  const result = await execute(
    "set",
    { slot: "2", color: "red", effect: "solid" },
    { Device: fakeDeviceClass(log), env: {}, fs: fakeFileSystem() },
  );

  assert.equal(result.target.slot, 2);
  assert.deepEqual(log, [
    { type: "connect" },
    {
      type: "setThread",
      state: { id: 1, c: 0xff0033, b: 1, e: 1, s: 0.4, sk: 0, sa: 0 },
    },
    { type: "close" },
  ]);
});

test("flash writes immediately and starts a validated detached hold", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  let spawnCall;
  const result = await execute(
    "flash",
    {
      slot: "4",
      color: "yellow",
      effect: "breath",
      "hold-seconds": "12",
    },
    {
      Device: fakeDeviceClass(log),
      env: {},
      fs: fileSystem,
      spawn(...args) {
        spawnCall = args;
        const child = new EventEmitter();
        child.pid = 4321;
        child.kill = () => {};
        child.unref = () => {};
        setImmediate(() => child.emit("message", { type: "ready" }));
        return child;
      },
    },
  );

  assert.equal(result.backgroundPid, 4321);
  assert.equal(log.filter((entry) => entry.type === "setThread").length, 1);
  assert.equal(spawnCall[2].detached, true);
  assert.deepEqual(spawnCall[2].stdio, ["ignore", "ignore", "ignore", "ipc"]);
  assert.equal(spawnCall[1][1], "__worker");

  const worker = decodeWorkerPayload(spawnCall[1][2]);
  assert.equal(worker.slot, 4);
  assert.equal(worker.holdMs, 12_000);
  assert.equal(worker.state.c, 0xffd60a);
  assert.equal(worker.state.id, 3);
});

test("clear invalidates a previous hold and sends only an off state", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  writeClaim("slot-6", "old-notification-token", fileSystem, 1);
  const result = await execute(
    "clear",
    { slot: "6" },
    { Device: fakeDeviceClass(log), env: {}, fs: fileSystem },
  );

  assert.equal(result.command, "clear");
  assert.notEqual(readClaim("slot-6", fileSystem).token, "old-notification-token");
  assert.deepEqual(log.find((entry) => entry.type === "setThread").state, {
    id: 5,
    c: 0,
    b: 0,
    e: 0,
    s: 0,
    sk: 0,
    sa: 0,
  });
});

test("a hold safely relinquishes when Recent mode moves its task", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  const token = "1234567890abcdef";
  let currentTime = 0;
  const target = {
    slot: 1,
    zeroBasedSlot: 0,
    threadId: "thread-one",
    source: "recent",
    assignmentKey: null,
  };
  const claimId = claimIdForTarget(target);
  const state = { id: 0, c: 0xff00ff, b: 1, e: 4, s: 0.4, sk: 0, sa: 0 };
  writeClaim(claimId, token, fileSystem, 1, { activeUntilMs: 500 });
  writeClaim("slot-1", token, fileSystem, 1, {
    activeUntilMs: 500,
    state,
  });

  await holdState(
    {
      activeUntilMs: 500,
      slot: 1,
      startedAtMs: 1,
      target,
      taskClaim: claimId,
      token,
      holdMs: 500,
      intervalMs: 250,
      state,
    },
    {
      Device: fakeDeviceClass(log),
      fs: fileSystem,
      now: () => currentTime,
      sleep: async (milliseconds) => {
        currentTime += milliseconds;
      },
      resolveAgentSlot: () => ({
        slot: 2,
        zeroBasedSlot: 1,
        threadId: "thread-one",
        source: "recent",
        assignmentKey: null,
      }),
    },
  );

  const writes = log.filter((entry) => entry.type === "setThread");
  assert.equal(writes.length, 0);
  assert.equal(readClaim(claimId, fileSystem).token, token);
  assert.equal(readClaim("slot-2", fileSystem), null);
});

test("a newer task generation cancels an older hold without being deleted", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  const oldToken = "1234567890abcdef";
  const newToken = "fedcba0987654321";
  const target = {
    slot: 1,
    zeroBasedSlot: 0,
    threadId: "thread-one",
    source: "recent",
    assignmentKey: null,
  };
  const claimId = claimIdForTarget(target);
  const state = { id: 0, c: 0xff00ff, b: 1, e: 4, s: 0.4, sk: 0, sa: 0 };
  writeClaim(claimId, oldToken, fileSystem, 1, { activeUntilMs: 500 });
  writeClaim("slot-1", oldToken, fileSystem, 1, {
    activeUntilMs: 500,
    state,
  });
  let currentTime = 0;

  await holdState(
    {
      activeUntilMs: 500,
      slot: 1,
      startedAtMs: 1,
      target,
      taskClaim: claimId,
      token: oldToken,
      holdMs: 500,
      intervalMs: 250,
      state,
    },
    {
      Device: fakeDeviceClass(log),
      fs: fileSystem,
      now: () => currentTime,
      sleep: async (milliseconds) => {
        currentTime += milliseconds;
        writeClaim(claimId, newToken, fileSystem, 2, {
          activeUntilMs: 500,
        });
        writeClaim("slot-1", newToken, fileSystem, 2, {
          activeUntilMs: 500,
          state: { id: 0, c: 0, b: 0, e: 0, s: 0, sk: 0, sa: 0 },
        });
      },
      resolveAgentSlot: () => {
        throw new Error("cancelled workers must stop before resolving");
      },
    },
  );

  assert.equal(log.filter((entry) => entry.type === "setThread").length, 0);
  assert.equal(readClaim(claimId, fileSystem).token, newToken);
});

test("an explicit-slot command cancels a task hold on that physical key", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  const taskToken = "1234567890abcdef";
  const explicitToken = "fedcba0987654321";
  const target = {
    slot: 1,
    zeroBasedSlot: 0,
    threadId: "thread-one",
    source: "recent",
    assignmentKey: null,
  };
  const claimId = claimIdForTarget(target);
  const oldState = { id: 0, c: 0xff00ff, b: 1, e: 4, s: 0.4, sk: 0, sa: 0 };
  writeClaim(claimId, taskToken, fileSystem, 1, { activeUntilMs: 500 });
  writeClaim("slot-1", explicitToken, fileSystem, 2, {
    activeUntilMs: 500,
    state: { id: 0, c: 0, b: 0, e: 0, s: 0, sk: 0, sa: 0 },
  });
  let currentTime = 0;

  await holdState(
    {
      activeUntilMs: 500,
      slot: 1,
      startedAtMs: 1,
      state: oldState,
      target,
      taskClaim: claimId,
      token: taskToken,
      intervalMs: 250,
    },
    {
      Device: fakeDeviceClass(log),
      fs: fileSystem,
      now: () => currentTime,
      sleep: async (milliseconds) => {
        currentTime += milliseconds;
      },
    },
  );

  assert.equal(log.length, 0);
  assert.equal(readClaim("slot-1", fileSystem).token, explicitToken);
});

test("a stale in-flight write repairs itself to the newer desired state", async () => {
  const fileSystem = fakeFileSystem();
  const oldToken = "1234567890abcdef";
  const newToken = "fedcba0987654321";
  const oldState = { id: 0, c: 0xff00ff, b: 1, e: 4, s: 0.4, sk: 0, sa: 0 };
  const newState = { id: 0, c: 0, b: 0, e: 0, s: 0, sk: 0, sa: 0 };
  writeClaim("slot-1", oldToken, fileSystem, 1, {
    activeUntilMs: 500,
    state: oldState,
  });
  const writes = [];
  const device = {
    async setThread(state) {
      writes.push(state);
      if (writes.length === 1) {
        writeClaim("slot-1", newToken, fileSystem, 2, {
          activeUntilMs: 500,
          state: newState,
        });
      }
    },
  };

  const result = await applyClaimedState(
    device,
    { slot: 1, token: oldToken, state: oldState },
    fileSystem,
  );

  assert.equal(result.owned, false);
  assert.deepEqual(writes, [oldState, newState]);
});

test("an older publication cannot overwrite a newer immutable generation", () => {
  const fileSystem = fakeFileSystem();
  const oldState = { id: 0, c: 0xff00ff, b: 1, e: 4, s: 0.4, sk: 0, sa: 0 };
  const newState = { id: 0, c: 0x00ff4c, b: 1, e: 4, s: 0.4, sk: 0, sa: 0 };

  writeClaim("slot-1", "older-generation-token", fileSystem, 10, {
    activeUntilMs: 500,
    state: oldState,
  });
  writeClaim("slot-1", "newer-generation-token", fileSystem, 20, {
    activeUntilMs: 500,
    state: newState,
  });
  // Simulate the older process resuming after the newer process finished.
  writeClaim("slot-1", "older-generation-token", fileSystem, 10, {
    activeUntilMs: 500,
    state: oldState,
  });

  const current = readClaim("slot-1", fileSystem);
  assert.equal(current.token, "newer-generation-token");
  assert.deepEqual(current.state, newState);
});

test("repair converges across a burst of newer generations", async () => {
  const fileSystem = fakeFileSystem();
  const states = Array.from({ length: 7 }, (_, index) => ({
    id: 0,
    c: index,
    b: 1,
    e: 1,
    s: 0.4,
    sk: 0,
    sa: 0,
  }));
  const tokens = states.map((_, index) => `generation-token-${index}`);
  writeClaim("slot-1", tokens[0], fileSystem, 1, {
    activeUntilMs: 500,
    state: states[0],
  });
  const writes = [];
  const device = {
    async setThread(state) {
      writes.push(state);
      const nextIndex = writes.length;
      if (nextIndex < states.length) {
        writeClaim("slot-1", tokens[nextIndex], fileSystem, nextIndex + 1, {
          activeUntilMs: 500,
          state: states[nextIndex],
        });
      }
    },
  };

  await applyClaimedState(
    device,
    { slot: 1, token: tokens[0], state: states[0] },
    fileSystem,
  );

  assert.equal(writes.length, states.length);
  assert.deepEqual(writes.at(-1), states.at(-1));
});

test("foreground mode holds a validated state without worker encoding bugs", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  let currentTime = 0;
  const result = await execute(
    "flash",
    {
      slot: "2",
      color: "purple",
      foreground: true,
      "hold-seconds": "0.5",
      "interval-ms": "250",
    },
    {
      Device: fakeDeviceClass(log),
      env: {},
      fs: fileSystem,
      now: () => currentTime,
      sleep: async (milliseconds) => {
        currentTime += milliseconds;
      },
    },
  );

  assert.equal(result.foreground, true);
  assert.equal(log.filter((entry) => entry.type === "setThread").length, 2);
});

test("reports detached worker launch failure instead of false success", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  await assert.rejects(
    execute(
      "flash",
      { slot: "5", color: "green" },
      {
        Device: fakeDeviceClass(log),
        env: {},
        fs: fileSystem,
        spawn() {
          const child = new EventEmitter();
          child.pid = 5555;
          child.kill = () => {};
          child.unref = () => {};
          setImmediate(() => child.emit("error", new Error("spawn failed")));
          return child;
        },
      },
    ),
    /spawn failed/,
  );
  assert.equal(log.filter((entry) => entry.type === "setThread").length, 1);
});

test("rejects unsafe hold and animation values before hardware access", async () => {
  await assert.rejects(
    execute("flash", { slot: "1", "hold-seconds": "3601" }, { env: {} }),
    /0 through 3600/,
  );
  await assert.rejects(
    execute("flash", { slot: "1", speed: "1.5" }, { env: {} }),
    /0 through 1/,
  );
});
