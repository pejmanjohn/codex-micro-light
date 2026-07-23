#!/usr/bin/env node
"use strict";

const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CodexMicroHid,
  createOffThreadState,
  createThreadState,
  parseColor,
} = require("./lib/codex-micro-hid.cjs");
const { resolveAgentSlot } = require("./lib/resolve-agent-slot.cjs");

const COMMANDS = new Set(["flash", "set", "clear", "resolve", "help"]);
const BOOLEAN_OPTIONS = new Set(["dry-run", "foreground"]);
const VALUE_OPTIONS = new Set([
  "brightness",
  "color",
  "effect",
  "hold-seconds",
  "interval-ms",
  "slot",
  "speed",
  "thread-id",
]);
const DEFAULT_HOLD_SECONDS = 30;
const DEFAULT_INTERVAL_MS = 1_000;
const MAX_HOLD_SECONDS = 3_600;

const NAMED_COLORS = Object.freeze({
  blue: "304ffe",
  cyan: "00d7ff",
  green: "00ff4c",
  orange: "ff6d00",
  pink: "ff2d95",
  purple: "ff00ff",
  red: "ff0033",
  white: "ffffff",
  yellow: "ffd60a",
});

function helpText() {
  return `Usage:
  set-micro-light [flash] [COLOR] [--hold-seconds 30] [--effect breath]
  set-micro-light set [COLOR]
  set-micro-light clear
  set-micro-light resolve [--dry-run]

Targeting:
  The current task is resolved from CODEX_THREAD_ID and the Codex Micro Agent-key
  source. Use --slot 1..6 only as an explicit physical-key override.

Colors:
  green, blue, red, orange, yellow, purple, pink, cyan, white, or #RRGGBB

Effects:
  solid, breath, shallow-breath, snake, rainbow, gradient

Options:
  --color VALUE          Color name or six-digit RGB value
  --effect VALUE         Lighting effect (default: breath)
  --brightness 0..1      Brightness (default: 1)
  --speed 0..1           Animation speed (default: 0.4)
  --hold-seconds N       Defend the flash from Codex repaints (default: 30)
  --interval-ms N        Reassert interval (default: 1000)
  --thread-id ID         Resolve a specific Codex task
  --slot 1..6            Override automatic task targeting
  --foreground           Keep the reassert loop attached to this command
  --dry-run              Resolve and validate without touching hardware`;
}

function parseArguments(argv) {
  const args = [...argv];
  let command = "flash";
  let positionalColor = null;
  const options = {};

  if (args[0] === "--help" || args[0] === "-h") {
    return { command: "help", options };
  }

  if (COMMANDS.has(args[0])) command = args.shift();
  if (command === "help") return { command, options };

  if (args[0] && !args[0].startsWith("--")) {
    positionalColor = args.shift();
  }

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument.startsWith("--")) {
      throw new Error(`Unexpected argument: ${argument}`);
    }

    const name = argument.slice(2);
    if (BOOLEAN_OPTIONS.has(name)) {
      options[name] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }

    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${name}`);
    }
    options[name] = value;
    index += 1;
  }

  if (positionalColor && options.color) {
    throw new Error("Specify the color once, either positionally or with --color");
  }
  if (positionalColor) options.color = positionalColor;
  if ((command === "clear" || command === "resolve") && options.color) {
    throw new Error(`${command} does not accept a color`);
  }

  return { command, options };
}

function finiteNumber(value, name, defaultValue) {
  const number = value === undefined ? defaultValue : Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a number`);
  return number;
}

function unitInterval(value, name, defaultValue) {
  const number = finiteNumber(value, name, defaultValue);
  if (number < 0 || number > 1) {
    throw new Error(`${name} must be from 0 through 1`);
  }
  return number;
}

function resolveColor(value = "green") {
  const normalized = String(value).trim().toLowerCase();
  return parseColor(NAMED_COLORS[normalized] ?? normalized);
}

function normalizeOptions(options) {
  const holdSeconds = finiteNumber(
    options["hold-seconds"],
    "--hold-seconds",
    DEFAULT_HOLD_SECONDS,
  );
  if (holdSeconds < 0 || holdSeconds > MAX_HOLD_SECONDS) {
    throw new Error(
      `--hold-seconds must be from 0 through ${MAX_HOLD_SECONDS}`,
    );
  }

  const intervalMs = finiteNumber(
    options["interval-ms"],
    "--interval-ms",
    DEFAULT_INTERVAL_MS,
  );
  if (!Number.isInteger(intervalMs) || intervalMs < 250 || intervalMs > 10_000) {
    throw new Error("--interval-ms must be an integer from 250 through 10000");
  }

  return {
    brightness: unitInterval(options.brightness, "--brightness", 1),
    color: resolveColor(options.color),
    dryRun: options["dry-run"] === true,
    effect: options.effect ?? "breath",
    foreground: options.foreground === true,
    holdMs: Math.round(holdSeconds * 1_000),
    intervalMs,
    slot: options.slot,
    speed: unitInterval(options.speed, "--speed", 0.4),
    threadId: options["thread-id"],
  };
}

function claimDirectory() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `codex-micro-light-${uid}`);
}

function claimIdForTarget(target) {
  if (target?.source === "explicit") return `slot-${target.slot}`;
  if (!target?.threadId) {
    throw new Error("A task-backed light claim requires a Codex thread ID");
  }
  const digest = crypto
    .createHash("sha256")
    .update(target.threadId)
    .digest("hex")
    .slice(0, 32);
  return `thread-${digest}`;
}

function claimPathForId(claimId) {
  if (!/^(slot-[1-6]|thread-[0-9a-f]{32})$/.test(claimId)) {
    throw new Error("Invalid light-claim identifier");
  }
  return path.join(claimDirectory(), `${claimId}--`);
}

function writeClaim(
  claimId,
  token,
  fileSystem = fs,
  startedAtMs = Date.now(),
  details = {},
) {
  const directory = claimDirectory();
  fileSystem.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const timestamp = String(Math.max(0, Math.trunc(startedAtMs))).padStart(
    16,
    "0",
  );
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const destination = `${claimPathForId(claimId)}${timestamp}-${tokenHash}.json`;
  const temporary = `${destination}.${tokenHash}.tmp`;
  fileSystem.writeFileSync(
    temporary,
    `${JSON.stringify({ token, startedAtMs, ...details })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  fileSystem.renameSync(temporary, destination);
  return destination;
}

function readClaim(claimId, fileSystem = fs) {
  const prefix = path.basename(claimPathForId(claimId));
  let candidates;
  try {
    candidates = fileSystem
      .readdirSync(claimDirectory())
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
      .sort()
      .reverse();
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }

  for (const name of candidates) {
    try {
      return JSON.parse(
        fileSystem.readFileSync(path.join(claimDirectory(), name), "utf8"),
      );
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }
  return null;
}

function ownsClaim(claimId, token, fileSystem = fs) {
  return readClaim(claimId, fileSystem)?.token === token;
}

function slotClaimId(slot) {
  return `slot-${slot}`;
}

function taskClaimId(target) {
  return target?.source === "explicit" ? null : claimIdForTarget(target);
}

function stateFromSlotClaim(claim, slot) {
  const state = claim?.state;
  if (!state || typeof state !== "object") return null;
  try {
    return createThreadState({
      slot: slot - 1,
      color: state.c,
      brightness: state.b,
      effect: state.e,
      speed: state.s,
      syncKeys: state.sk === 1,
      syncAmbient: state.sa === 1,
    });
  } catch {
    return null;
  }
}

const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function writeState(state, Device = CodexMicroHid) {
  const device = new Device();
  try {
    await device.connect();
    return await device.setThread(state);
  } finally {
    await device.close();
  }
}

async function applyClaimedState(
  device,
  { slot, token, state },
  fileSystem = fs,
) {
  const claimId = slotClaimId(slot);
  const before = readClaim(claimId, fileSystem);
  if (before?.token !== token) return { owned: false, applied: false };

  let appliedToken = token;
  let appliedState = state;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    await device.setThread(appliedState);
    const after = readClaim(claimId, fileSystem);
    if (after?.token === appliedToken) {
      return { owned: appliedToken === token, applied: true, appliedToken };
    }

    const repairState = stateFromSlotClaim(after, slot);
    if (!after?.token || !repairState) {
      return { owned: false, applied: true, appliedToken };
    }
    appliedToken = after.token;
    appliedState = repairState;
  }

  return { owned: appliedToken === token, applied: true, appliedToken };
}

async function writeClaimedState(
  claimedState,
  Device = CodexMicroHid,
  fileSystem = fs,
) {
  const device = new Device();
  try {
    await device.connect();
    return await applyClaimedState(device, claimedState, fileSystem);
  } finally {
    await device.close();
  }
}

async function holdState(
  {
    holdMs = 0,
    slot,
    state,
    target,
    taskClaim,
    token,
    intervalMs,
  },
  dependencies = {},
) {
  const wait = dependencies.sleep ?? sleep;
  const fileSystem = dependencies.fs ?? fs;
  const Device = dependencies.Device ?? CodexMicroHid;
  const resolveSlot = dependencies.resolveAgentSlot ?? resolveAgentSlot;
  const onReady = dependencies.onReady;
  const now = dependencies.now ?? Date.now;
  let currentSlot = slot;
  let currentState = state;
  let device = null;

  try {
    if (
      holdMs <= 0 ||
      (taskClaim && !ownsClaim(taskClaim, token, fileSystem)) ||
      !ownsClaim(slotClaimId(currentSlot), token, fileSystem)
    ) {
      return;
    }
    device = new Device();
    await device.connect();
    const deadline = now() + holdMs;
    if (onReady) await onReady();

    while (now() < deadline) {
      await wait(Math.min(intervalMs, Math.max(0, deadline - now())));
      if (
        now() >= deadline ||
        (taskClaim && !ownsClaim(taskClaim, token, fileSystem))
      ) {
        break;
      }

      if (target?.source !== "explicit" && target?.threadId) {
        let refreshedTarget;
        try {
          refreshedTarget = resolveSlot({
            threadId: target.threadId,
            env: {},
          });
        } catch (error) {
          if (
            error?.code === "THREAD_NOT_ASSIGNED" ||
            error?.code === "PINNED_SOURCE_UNSUPPORTED" ||
            error?.code === "PRIORITY_SOURCE_UNSUPPORTED"
          ) {
            break;
          }
          throw error;
        }

        if (refreshedTarget.slot !== currentSlot) break;
      }

      if (!ownsClaim(slotClaimId(currentSlot), token, fileSystem)) break;

      if (
        (taskClaim && !ownsClaim(taskClaim, token, fileSystem)) ||
        !ownsClaim(slotClaimId(currentSlot), token, fileSystem)
      ) {
        break;
      }
      const applied = await applyClaimedState(
        device,
        { slot: currentSlot, token, state: currentState },
        fileSystem,
      );
      if (!applied.owned) break;
    }
  } finally {
    if (device) await device.close();
  }
}

function encodeWorkerPayload(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeWorkerPayload(value) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid background worker payload");
  }

  if (
    !Number.isInteger(payload?.slot) ||
    payload.slot < 1 ||
    payload.slot > 6 ||
    typeof payload.token !== "string" ||
    payload.token.length < 16
  ) {
    throw new Error("Invalid background worker target");
  }

  const target = payload.target ?? {
    slot: payload.slot,
    zeroBasedSlot: payload.slot - 1,
    threadId: null,
    source: "explicit",
    assignmentKey: null,
  };

  return {
    activeUntilMs: finiteNumber(
      payload.activeUntilMs,
      "worker deadline",
      Date.now(),
    ),
    slot: payload.slot,
    target,
    taskClaim: taskClaimId(target),
    token: payload.token,
    holdMs: finiteNumber(payload.holdMs, "worker hold", 0),
    intervalMs: finiteNumber(payload.intervalMs, "worker interval", 1_000),
    state: createThreadState({
      slot: payload.slot - 1,
      color: payload.color,
      brightness: payload.brightness,
      effect: payload.effect,
      speed: payload.speed,
    }),
  };
}

function findNodeRuntime(
  fileSystem = fs,
  execFileSync = childProcess.execFileSync,
) {
  const nodeRuntime = [
    path.basename(process.execPath) === "node" ? process.execPath : null,
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ].find((candidate) => candidate && fileSystem.existsSync(candidate));
  if (nodeRuntime) return nodeRuntime;

  try {
    const discovered = execFileSync("/usr/bin/which", ["node"], {
      encoding: "utf8",
    }).trim();
    if (discovered && fileSystem.existsSync(discovered)) return discovered;
  } catch {
    // The actionable error below is clearer than which(1)'s exit status.
  }

  throw new Error(
    "A system Node.js runtime is required for detached LED holds. Install Node.js or use --foreground.",
  );
}

function spawnWorker(payload, spawn = childProcess.spawn) {
  const runtime = findNodeRuntime();
  const child = spawn(
    runtime,
    [__filename, "__worker", encodeWorkerPayload(payload)],
    {
      detached: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Timed out waiting for the detached LED helper"));
    }, 15_000);

    const fail = (error) => {
      clearTimeout(timer);
      reject(error);
    };
    child.once("error", fail);
    child.once("exit", (code, signal) =>
      fail(
        new Error(
          `Detached LED helper exited before ready (${signal ?? `code ${code}`})`,
        ),
      ),
    );
    child.once("message", (message) => {
      if (message?.type !== "ready") return;
      clearTimeout(timer);
      child.removeListener("error", fail);
      child.removeAllListeners("exit");
      child.unref();
      resolve(child.pid);
    });
  });
}

function publicResult({ command, target, state = null, normalized = null }) {
  return {
    ok: true,
    command,
    target,
    lighting: state
      ? {
          color: `#${state.c.toString(16).padStart(6, "0").toUpperCase()}`,
          effect: command === "clear" ? "off" : normalized?.effect,
          effectCode: state.e,
          brightness: state.b,
          speed: state.s,
        }
      : null,
    holdSeconds:
      command === "flash" && normalized ? normalized.holdMs / 1_000 : null,
  };
}

async function execute(command, rawOptions, dependencies = {}) {
  const normalized = normalizeOptions(rawOptions);
  const target = resolveAgentSlot(
    {
      slot: normalized.slot,
      threadId: normalized.threadId,
      env: dependencies.env ?? process.env,
    },
    dependencies.resolverDependencies,
  );

  if (command === "resolve") {
    const result = publicResult({ command, target });
    return normalized.dryRun ? { ...result, dryRun: true } : result;
  }

  const state =
    command === "clear"
      ? createOffThreadState(target.zeroBasedSlot)
      : createThreadState({
          slot: target.zeroBasedSlot,
          color: normalized.color,
          brightness: normalized.brightness,
          effect: normalized.effect,
          speed: normalized.speed,
        });
  const result = publicResult({ command, target, state, normalized });
  if (normalized.dryRun) return { ...result, dryRun: true };

  const fileSystem = dependencies.fs ?? fs;
  const Device = dependencies.Device ?? CodexMicroHid;
  const token = crypto.randomUUID();
  const now = dependencies.now ?? Date.now;
  const taskClaim = taskClaimId(target);
  const wallNowMs = now();
  const existingStarts = [
    taskClaim ? readClaim(taskClaim, fileSystem)?.startedAtMs : null,
    readClaim(slotClaimId(target.slot), fileSystem)?.startedAtMs,
  ].filter(Number.isFinite);
  const startedAtMs = Math.max(
    wallNowMs,
    existingStarts.length > 0 ? Math.max(...existingStarts) + 1 : 0,
  );
  const activeUntilMs =
    wallNowMs + (command === "flash" ? normalized.holdMs : 5_000);
  if (taskClaim) {
    writeClaim(taskClaim, token, fileSystem, startedAtMs, { activeUntilMs });
  }
  writeClaim(slotClaimId(target.slot), token, fileSystem, startedAtMs, {
    activeUntilMs,
    state,
  });

  if (command === "clear" || command === "set") {
    const applied = await writeClaimedState(
      { slot: target.slot, token, state },
      Device,
      fileSystem,
    );
    return applied.owned
      ? result
      : {
          ...result,
          superseded: true,
          note: "A newer command for this Agent key took precedence.",
        };
  }

  const initial = await writeClaimedState(
    { slot: target.slot, token, state },
    Device,
    fileSystem,
  );
  if (!initial.owned) {
    return {
      ...result,
      superseded: true,
      note: "A newer command for this Agent key took precedence.",
    };
  }
  if (normalized.holdMs === 0) {
    return result;
  }

  const workerPayload = {
    slot: target.slot,
    activeUntilMs,
    target,
    token,
    holdMs: normalized.holdMs,
    intervalMs: normalized.intervalMs,
    color: normalized.color,
    brightness: normalized.brightness,
    effect: normalized.effect,
    speed: normalized.speed,
  };

  if (normalized.foreground) {
    await holdState(
      decodeWorkerPayload(encodeWorkerPayload(workerPayload)),
      {
        Device,
        fs: fileSystem,
        now: dependencies.now,
        resolveAgentSlot: dependencies.resolveAgentSlot,
        sleep: dependencies.sleep,
      },
    );
    return { ...result, foreground: true };
  }

  const pid = await spawnWorker(workerPayload, dependencies.spawn);
  return {
    ...result,
    backgroundPid: pid,
    note: "The helper will stop reasserting after the hold; the next Codex lighting update regains control.",
  };
}

async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "__worker") {
    const payload = decodeWorkerPayload(argv[1] ?? "");
    await holdState(payload, {
      onReady: async () => {
        if (typeof process.send === "function") {
          process.send({ type: "ready" });
          process.disconnect();
        }
      },
    });
    return;
  }

  const { command, options } = parseArguments(argv);
  if (command === "help") {
    process.stdout.write(`${helpText()}\n`);
    return;
  }

  const result = await execute(command, options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  NAMED_COLORS,
  applyClaimedState,
  claimIdForTarget,
  claimPathForId,
  decodeWorkerPayload,
  encodeWorkerPayload,
  execute,
  findNodeRuntime,
  helpText,
  holdState,
  normalizeOptions,
  ownsClaim,
  parseArguments,
  readClaim,
  resolveColor,
  spawnWorker,
  slotClaimId,
  writeClaim,
  writeState,
};
