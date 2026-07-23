"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const {
  applyClaimedAmbientState,
  applyClaimedState,
  claimIdForTarget,
  decodeWorkerPayload,
  encodeWorkerPayload,
  execute,
  helpText,
  holdState,
  parseArguments,
  publishClaims,
  readClaim,
  resolveColor,
  spawnWorker,
  writeClaim,
  withClaimPublicationLock,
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

    async setLightingConfig(config) {
      log.push({ type: "setLightingConfig", config });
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

test("help separates Agent-key effects from ambient-only spatial effects", () => {
  const help = helpText();
  assert.match(
    help,
    /Agent-key effects:\n  solid, breath, shallow-breath, rainbow/,
  );
  assert.match(
    help,
    /Ambient-ring effects:\n  solid, snake, rainbow, breath, gradient, shallow-breath/,
  );
});

test("parses the ambient zone and rejects invalid zones before hardware access", async () => {
  assert.deepEqual(
    parseArguments(["flash", "cyan", "--zone", "ambient", "--effect", "snake"]),
    {
      command: "flash",
      options: { color: "cyan", zone: "ambient", effect: "snake" },
    },
  );

  await assert.rejects(
    execute(
      "flash",
      { zone: "keyboard", "dry-run": true },
      {
        Device: class {
          constructor() {
            throw new Error("HID should not open");
          }
        },
        env: {},
      },
    ),
    /--zone must be agent or ambient/,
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

test("ambient dry run bypasses Agent-key resolution and returns a clear target", async () => {
  const result = await execute(
    "flash",
    { zone: "ambient", color: "purple", "dry-run": true },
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
  assert.deepEqual(result.target, {
    zone: "ambient",
    source: "ambient",
    id: "outer-ring",
    label: "Codex Micro outer ambient ring",
  });
  assert.deepEqual(result.lighting, {
    color: "#FF00FF",
    effect: "snake",
    effectCode: 2,
    brightness: 1,
    speed: 0.4,
  });
});

test("ambient targeting rejects task selectors and resolve", async () => {
  await assert.rejects(
    execute("flash", { zone: "ambient", slot: "2", "dry-run": true }),
    /does not accept --slot or --thread-id/,
  );
  await assert.rejects(
    execute("set", {
      zone: "ambient",
      "thread-id": "thread-one",
      "dry-run": true,
    }),
    /does not accept --slot or --thread-id/,
  );
  await assert.rejects(
    execute("resolve", { zone: "ambient", "dry-run": true }),
    /resolve only applies to Agent keys/,
  );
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

test("ambient set writes one exact device lighting configuration", async () => {
  const log = [];
  const result = await execute(
    "set",
    {
      zone: "ambient",
      color: "cyan",
      effect: "gradient",
      brightness: "0.75",
      speed: "0.6",
    },
    { Device: fakeDeviceClass(log), env: {}, fs: fakeFileSystem() },
  );

  assert.equal(result.target.zone, "ambient");
  assert.deepEqual(log, [
    { type: "connect" },
    {
      type: "setLightingConfig",
      config: {
        keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
        ambient: { e: 5, b: 0.75, s: 0.6, m: 0, c: 0x00d7ff },
      },
    },
    { type: "close" },
  ]);
  assert.equal(log.some((entry) => entry.type === "setThread"), false);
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

  const rawWorker = JSON.parse(
    Buffer.from(spawnCall[1][2], "base64url").toString("utf8"),
  );
  assert.equal(rawWorker.slot, undefined);
  assert.equal(rawWorker.target.slot, 4);

  const worker = decodeWorkerPayload(spawnCall[1][2]);
  assert.equal(worker.slot, 4);
  assert.equal(worker.holdMs, 12_000);
  assert.equal(worker.state.c, 0xffd60a);
  assert.equal(worker.state.id, 3);
});

test("ambient flash worker round-trips its zone without an Agent slot", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  let spawnCall;
  const result = await execute(
    "flash",
    {
      zone: "ambient",
      color: "orange",
      effect: "snake",
      "hold-seconds": "12",
    },
    {
      Device: fakeDeviceClass(log),
      env: {},
      fs: fileSystem,
      spawn(...args) {
        spawnCall = args;
        const child = new EventEmitter();
        child.pid = 8765;
        child.kill = () => {};
        child.unref = () => {};
        setImmediate(() => child.emit("message", { type: "ready" }));
        return child;
      },
    },
  );

  assert.equal(result.backgroundPid, 8765);
  assert.equal(log.filter((entry) => entry.type === "setLightingConfig").length, 1);
  const worker = decodeWorkerPayload(spawnCall[1][2]);
  assert.equal(worker.zone, "ambient");
  assert.equal(worker.slot, undefined);
  assert.equal(worker.taskClaim, null);
  assert.equal(worker.holdMs, 12_000);
  assert.deepEqual(worker.state, {
    keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    ambient: { e: 2, b: 1, s: 0.4, m: 0, c: 0xff6d00 },
  });
});

test("an ambient foreground hold reasserts only while it owns the ring claim", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  const token = "1234567890abcdef";
  const replacementToken = "fedcba0987654321";
  const state = {
    keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    ambient: { e: 2, b: 1, s: 0.4, m: 0, c: 0xff6d00 },
  };
  writeClaim("ambient", token, fileSystem, 1, { state });
  let currentTime = 0;

  await holdState(
    {
      zone: "ambient",
      target: {
        zone: "ambient",
        source: "ambient",
        id: "outer-ring",
      },
      taskClaim: null,
      token,
      holdMs: 1_000,
      intervalMs: 250,
      state,
    },
    {
      Device: fakeDeviceClass(log),
      fs: fileSystem,
      now: () => currentTime,
      sleep: async (milliseconds) => {
        currentTime += milliseconds;
        if (currentTime === 500) {
          writeClaim("ambient", replacementToken, fileSystem, 2, {
            state: {
              keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
              ambient: { e: 0, b: 0, s: 0, m: 0, c: 0 },
            },
          });
        }
      },
      resolveAgentSlot: () => {
        throw new Error("ambient holds must not resolve an Agent slot");
      },
    },
  );

  assert.equal(log.filter((entry) => entry.type === "setLightingConfig").length, 1);
  assert.equal(log.filter((entry) => entry.type === "setThread").length, 0);
  assert.equal(readClaim("ambient", fileSystem).token, replacementToken);
});

test("old worker payloads without a zone still decode as Agent-key holds", () => {
  const worker = decodeWorkerPayload(
    encodeWorkerPayload({
      slot: 3,
      token: "1234567890abcdef",
      holdMs: 1_000,
      intervalMs: 250,
      color: 0x00ff4c,
      brightness: 1,
      effect: "breath",
      speed: 0.4,
    }),
  );

  assert.equal(worker.zone, "agent");
  assert.equal(worker.slot, 3);
  assert.equal(worker.state.id, 2);
});

test("old task-backed worker payloads preserve task identity without a zone", () => {
  const target = {
    slot: 2,
    zeroBasedSlot: 1,
    threadId: "thread-one",
    source: "recent",
    assignmentKey: null,
  };
  const worker = decodeWorkerPayload(
    encodeWorkerPayload({
      slot: 2,
      target,
      token: "1234567890abcdef",
      holdMs: 1_000,
      intervalMs: 250,
      color: 0x00ff4c,
      brightness: 1,
      effect: "breath",
      speed: 0.4,
    }),
  );

  assert.equal(worker.zone, "agent");
  assert.equal(worker.slot, 2);
  assert.equal(worker.target.threadId, "thread-one");
  assert.equal(worker.target.source, "recent");
  assert.equal(worker.taskClaim, claimIdForTarget(target));
});

test("worker decoding rejects contradictory target fields", () => {
  const common = {
    token: "1234567890abcdef",
    holdMs: 1_000,
    intervalMs: 250,
    color: 0x00ff4c,
    brightness: 1,
    effect: "breath",
    speed: 0.4,
  };

  assert.throws(
    () =>
      decodeWorkerPayload(
        encodeWorkerPayload({
          ...common,
          zone: "agent",
          slot: 2,
          target: { zone: "agent", slot: 3, source: "explicit" },
        }),
      ),
    /slot does not match its target/,
  );
  assert.throws(
    () =>
      decodeWorkerPayload(
        encodeWorkerPayload({
          ...common,
          zone: "ambient",
          target: { zone: "agent", slot: 1, source: "explicit" },
        }),
      ),
    /zone does not match its target/,
  );
  assert.throws(
    () =>
      decodeWorkerPayload(
        encodeWorkerPayload({
          ...common,
          zone: "agent",
          target: {
            zone: "agent",
            slot: 2,
            zeroBasedSlot: 4,
            source: "explicit",
          },
        }),
      ),
    /Invalid background worker target/,
  );
});

test("claim publication bounds retained immutable generations", () => {
  const fileSystem = fakeFileSystem();
  for (let generation = 1; generation <= 20; generation += 1) {
    writeClaim(
      "ambient",
      `generation-token-${generation}`,
      fileSystem,
      generation,
      { state: { generation } },
    );
  }

  const retainedClaims = [...fileSystem.files.keys()].filter((filePath) =>
    filePath.endsWith(".json"),
  );
  assert.equal(retainedClaims.length, 8);
  assert.equal(readClaim("ambient", fileSystem).token, "generation-token-20");
});

test("claim pruning failure does not undo a published generation", () => {
  const fileSystem = fakeFileSystem();
  for (let generation = 1; generation <= 8; generation += 1) {
    writeClaim(
      "ambient",
      `generation-token-${generation}`,
      fileSystem,
      generation,
    );
  }
  fileSystem.unlinkSync = () => {
    const error = new Error("cleanup denied");
    error.code = "EACCES";
    throw error;
  };

  assert.doesNotThrow(() =>
    writeClaim("ambient", "latest-generation", fileSystem, 9),
  );
  assert.equal(readClaim("ambient", fileSystem).token, "latest-generation");
});

test("serialized publication gives same-millisecond commands unique generations", async () => {
  const fileSystem = fakeFileSystem();
  const common = {
    command: "set",
    holdMs: 0,
    now: () => 100,
    primaryClaimId: "ambient",
    state: {
      keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
      ambient: { e: 1, b: 1, s: 0.4, m: 0, c: 0x00ff4c },
    },
    taskClaim: null,
  };
  const lockImmediately = async (callback) => callback();

  const first = await publishClaims(
    { ...common, token: "first-publication" },
    fileSystem,
    lockImmediately,
  );
  const second = await publishClaims(
    { ...common, token: "later-publication" },
    fileSystem,
    lockImmediately,
  );

  assert.equal(first.startedAtMs, 100);
  assert.equal(second.startedAtMs, 101);
  assert.equal(readClaim("ambient", fileSystem).token, "later-publication");
});

test("a post-commit publication-lock cleanup error does not hide success", async () => {
  const result = await withClaimPublicationLock(
    async () => "published",
    {
      async acquireLock() {
        return async () => {
          throw new Error("lock helper cleanup failed");
        };
      },
    },
  );

  assert.equal(result, "published");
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

test("ambient clear supersedes its hold and sends the full off configuration", async () => {
  const log = [];
  const fileSystem = fakeFileSystem();
  writeClaim("ambient", "old-ambient-token", fileSystem, 1, {
    state: {
      keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
      ambient: { e: 2, b: 1, s: 0.4, m: 0, c: 0x00ff4c },
    },
  });
  const result = await execute(
    "clear",
    { zone: "ambient" },
    { Device: fakeDeviceClass(log), env: {}, fs: fileSystem },
  );

  assert.equal(result.command, "clear");
  assert.equal(result.target.zone, "ambient");
  assert.notEqual(readClaim("ambient", fileSystem).token, "old-ambient-token");
  assert.deepEqual(
    log.find((entry) => entry.type === "setLightingConfig").config,
    {
      keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
      ambient: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    },
  );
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

test("a stale ambient write repairs itself to the newest ring claim", async () => {
  const fileSystem = fakeFileSystem();
  const oldToken = "1234567890abcdef";
  const newToken = "fedcba0987654321";
  const oldState = {
    keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    ambient: { e: 2, b: 1, s: 0.4, m: 0, c: 0xff0033 },
  };
  const claimedNewState = {
    keys: { e: 3, b: 1, s: 1, m: 99, c: 0xffffff },
    ambient: { e: 5, b: 1, s: 0.4, m: 1, c: 0x00d7ff },
    ignored: true,
  };
  const repairedNewState = {
    keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    ambient: { e: 5, b: 1, s: 0.4, m: 0, c: 0x00d7ff },
  };
  writeClaim("ambient", oldToken, fileSystem, 1, { state: oldState });
  const writes = [];
  const device = {
    async setLightingConfig(state) {
      writes.push(state);
      if (writes.length === 1) {
        writeClaim("ambient", newToken, fileSystem, 2, {
          state: claimedNewState,
        });
      }
    },
  };

  const result = await applyClaimedAmbientState(
    device,
    { token: oldToken, state: oldState },
    fileSystem,
  );

  assert.equal(result.owned, false);
  assert.deepEqual(writes, [oldState, repairedNewState]);
});

test("ambient and Agent claims are independent", async () => {
  const fileSystem = fakeFileSystem();
  const log = [];
  await execute(
    "set",
    { zone: "ambient", color: "purple", effect: "rainbow" },
    { Device: fakeDeviceClass(log), env: {}, fs: fileSystem, now: () => 10 },
  );
  const ambientClaim = readClaim("ambient", fileSystem);

  await execute(
    "set",
    { slot: "4", color: "green", effect: "solid" },
    { Device: fakeDeviceClass(log), env: {}, fs: fileSystem, now: () => 11 },
  );

  assert.equal(readClaim("ambient", fileSystem).token, ambientClaim.token);
  assert.notEqual(readClaim("slot-4", fileSystem).token, ambientClaim.token);
  assert.equal(log.filter((entry) => entry.type === "setLightingConfig").length, 1);
  assert.equal(log.filter((entry) => entry.type === "setThread").length, 1);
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

test("a helper superseded before startup reports cleanly instead of launch failure", async () => {
  let unrefCalled = false;
  const worker = await spawnWorker({}, () => {
    const child = new EventEmitter();
    child.pid = 7654;
    child.kill = () => {};
    child.unref = () => {
      unrefCalled = true;
    };
    setImmediate(() =>
      child.emit("message", {
        type: "ready",
        active: false,
        reason: "superseded",
      }),
    );
    return child;
  });

  assert.deepEqual(worker, {
    active: false,
    pid: 7654,
    reason: "superseded",
  });
  assert.equal(unrefCalled, true);
});

test("a stale hold signals inactive readiness without opening HID", async () => {
  let readiness;
  await holdState(
    {
      zone: "ambient",
      target: { zone: "ambient", source: "ambient" },
      token: "1234567890abcdef",
      holdMs: 1_000,
      intervalMs: 250,
      state: {
        keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
        ambient: { e: 2, b: 1, s: 0.4, m: 0, c: 0x00ff4c },
      },
    },
    {
      fs: fakeFileSystem(),
      Device: class {
        constructor() {
          throw new Error("stale workers must not open HID");
        }
      },
      onReady(value) {
        readiness = value;
      },
    },
  );

  assert.deepEqual(readiness, { active: false, reason: "superseded" });
});

test("a slow helper connection cannot extend the original hold deadline", async () => {
  const fileSystem = fakeFileSystem();
  const token = "1234567890abcdef";
  const state = {
    keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    ambient: { e: 2, b: 1, s: 0.4, m: 0, c: 0x00ff4c },
  };
  writeClaim("ambient", token, fileSystem, 1, { state });
  let currentTime = 0;
  let readiness;
  const log = [];
  class SlowDevice {
    async connect() {
      log.push("connect");
      currentTime = 600;
    }

    async setLightingConfig() {
      log.push("write");
    }

    async close() {
      log.push("close");
    }
  }

  await holdState(
    {
      activeUntilMs: 500,
      zone: "ambient",
      target: { zone: "ambient", source: "ambient" },
      token,
      holdMs: 500,
      intervalMs: 250,
      state,
    },
    {
      fs: fileSystem,
      Device: SlowDevice,
      now: () => currentTime,
      onReady(value) {
        readiness = value;
      },
    },
  );

  assert.deepEqual(readiness, { active: false, reason: "expired" });
  assert.deepEqual(log, ["connect", "close"]);
});

test("an expired helper does not make execute report false supersession", async () => {
  const log = [];
  const result = await execute(
    "flash",
    { slot: "1", color: "green", "hold-seconds": "1" },
    {
      Device: fakeDeviceClass(log),
      env: {},
      fs: fakeFileSystem(),
      spawn() {
        const child = new EventEmitter();
        child.pid = 2468;
        child.kill = () => {};
        child.unref = () => {};
        setImmediate(() =>
          child.emit("message", {
            type: "ready",
            active: false,
            reason: "expired",
          }),
        );
        return child;
      },
    },
  );

  assert.equal(result.expired, true);
  assert.equal(result.superseded, undefined);
  assert.match(result.note, /hold expired/);
});

test("foreground execution reports expiry during a slow initial write", async () => {
  const fileSystem = fakeFileSystem();
  let currentTime = 0;
  const log = [];
  class SlowInitialWriteDevice {
    async connect() {
      log.push("connect");
    }

    async setThread() {
      log.push("write");
      currentTime = 600;
    }

    async close() {
      log.push("close");
    }
  }

  const result = await execute(
    "flash",
    {
      slot: "1",
      color: "green",
      foreground: true,
      "hold-seconds": "0.5",
    },
    {
      Device: SlowInitialWriteDevice,
      env: {},
      fs: fileSystem,
      now: () => currentTime,
    },
  );

  assert.equal(result.expired, true);
  assert.equal(result.superseded, undefined);
  assert.equal(result.foreground, true);
  assert.deepEqual(log, ["connect", "write", "close"]);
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

test("rejects Agent-key snake and gradient effects with ambient guidance", async () => {
  for (const effect of ["snake", "gradient"]) {
    await assert.rejects(
      execute(
        "set",
        { slot: "4", color: "green", effect },
        {
          Device: class {
            constructor() {
              throw new Error("HID should not open");
            }
          },
          env: {},
        },
      ),
      new RegExp(`${effect}.*not supported.*--zone ambient`),
    );
  }
});
