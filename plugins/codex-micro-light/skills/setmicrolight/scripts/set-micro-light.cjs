#!/usr/bin/env node
"use strict";

const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AGENT_EFFECT_NAMES,
  AMBIENT_EFFECT_NAMES,
  CodexMicroHid,
  createAmbientLightingConfig,
  createOffThreadState,
  createOffAmbientLightingConfig,
  createThreadState,
  isSpatialEffect,
  parseColor,
} = require("./lib/codex-micro-hid.cjs");
const { acquireHidWriteLock } = require("./lib/hid-write-lock.cjs");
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
  "zone",
]);
const DEFAULT_HOLD_SECONDS = 30;
const DEFAULT_INTERVAL_MS = 1_000;
const MAX_HOLD_SECONDS = 3_600;
const MAX_CLAIM_GENERATIONS = 8;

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
  set-micro-light flash [COLOR] --zone ambient [--effect snake]
  set-micro-light set [COLOR]
  set-micro-light clear
  set-micro-light resolve [--dry-run]

Targeting:
  The current task is resolved from CODEX_THREAD_ID and the Codex Micro Agent-key
  source. Use --slot 1..6 only as an explicit physical-key override.
  Use --zone ambient to target the device-wide outer ring without a task or slot.

Colors:
  green, blue, red, orange, yellow, purple, pink, cyan, white, or #RRGGBB

Agent-key effects:
  ${AGENT_EFFECT_NAMES.join(", ")}

Ambient-ring effects:
  ${AMBIENT_EFFECT_NAMES.join(", ")}

Options:
  --color VALUE          Color name or six-digit RGB value
  --effect VALUE         Lighting effect (default: Agent breath; ambient snake)
  --brightness 0..1      Brightness (default: 1)
  --speed 0..1           Animation speed (default: 0.4)
  --hold-seconds N       Defend the flash from Codex repaints (default: 30)
  --interval-ms N        Reassert interval (default: 1000)
  --thread-id ID         Resolve a specific Codex task
  --slot 1..6            Override automatic task targeting
  --zone agent|ambient   Target an Agent key (default) or the outer ambient ring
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
  const zone = options.zone ?? "agent";
  if (zone !== "agent" && zone !== "ambient") {
    throw new Error("--zone must be agent or ambient");
  }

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
    effect: options.effect ?? (zone === "ambient" ? "snake" : "breath"),
    foreground: options.foreground === true,
    holdMs: Math.round(holdSeconds * 1_000),
    intervalMs,
    slot: options.slot,
    speed: unitInterval(options.speed, "--speed", 0.4),
    threadId: options["thread-id"],
    zone,
  };
}

function claimDirectory() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `codex-micro-light-${uid}`);
}

async function withClaimPublicationLock(callback, dependencies = {}) {
  const acquireLock = dependencies.acquireLock ?? acquireHidWriteLock;
  const release = await acquireLock(
    { lockPath: path.join(claimDirectory(), "claim-publication.lock") },
    dependencies,
  );
  let result;
  try {
    result = await callback();
  } finally {
    try {
      await release();
    } catch {
      // Preserve a callback error or its durable result. The OS releases the
      // file lock when its helper exits, even if cleanup reports a failure.
    }
  }
  return result;
}

function claimIdForTarget(target) {
  if (target?.zone === "ambient") return "ambient";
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
  if (!/^(ambient|slot-[1-6]|thread-[0-9a-f]{32})$/.test(claimId)) {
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
  pruneClaims(claimId, fileSystem);
  return destination;
}

function claimCandidates(claimId, fileSystem = fs) {
  const prefix = path.basename(claimPathForId(claimId));
  try {
    return fileSystem
      .readdirSync(claimDirectory())
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
      .sort()
      .reverse();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function pruneClaims(claimId, fileSystem = fs) {
  if (typeof fileSystem.unlinkSync !== "function") return;
  try {
    for (const name of claimCandidates(claimId, fileSystem).slice(
      MAX_CLAIM_GENERATIONS,
    )) {
      fileSystem.unlinkSync(path.join(claimDirectory(), name));
    }
  } catch {
    // The new generation is already durable; pruning must not turn success
    // into a partial failure. A later publication can retry cleanup.
  }
}

function readClaim(claimId, fileSystem = fs) {
  for (const name of claimCandidates(claimId, fileSystem)) {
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

async function publishClaims(
  {
    command,
    holdMs,
    now = Date.now,
    primaryClaimId,
    state,
    taskClaim,
    token,
  },
  fileSystem = fs,
  lockPublication,
) {
  const lock =
    lockPublication ??
    (fileSystem === fs
      ? withClaimPublicationLock
      : async (callback) => callback());

  return lock(async () => {
    const wallNowMs = now();
    const existingStarts = [
      taskClaim ? readClaim(taskClaim, fileSystem)?.startedAtMs : null,
      readClaim(primaryClaimId, fileSystem)?.startedAtMs,
    ].filter(Number.isFinite);
    const startedAtMs = Math.max(
      wallNowMs,
      existingStarts.length > 0 ? Math.max(...existingStarts) + 1 : 0,
    );
    const activeUntilMs =
      wallNowMs + (command === "flash" ? holdMs : 5_000);

    if (taskClaim) {
      writeClaim(taskClaim, token, fileSystem, startedAtMs, { activeUntilMs });
    }
    writeClaim(primaryClaimId, token, fileSystem, startedAtMs, {
      activeUntilMs,
      state,
    });

    return { activeUntilMs, startedAtMs };
  });
}

function ownsClaim(claimId, token, fileSystem = fs) {
  return readClaim(claimId, fileSystem)?.token === token;
}

function slotClaimId(slot) {
  return `slot-${slot}`;
}

function taskClaimId(target) {
  if (target?.zone === "ambient") return null;
  return target?.source === "explicit" ? null : claimIdForTarget(target);
}

function ambientTarget() {
  return {
    zone: "ambient",
    source: "ambient",
    id: "outer-ring",
    label: "Codex Micro outer ambient ring",
  };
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

function stateFromAmbientClaim(claim) {
  const state = claim?.state;
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  try {
    return createAmbientLightingConfig({
      color: state.ambient?.c,
      brightness: state.ambient?.b,
      effect: state.ambient?.e,
      speed: state.ambient?.s,
    });
  } catch {
    return null;
  }
}

const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function withConnectedDevice(callback, Device = CodexMicroHid) {
  const device = new Device();
  try {
    await device.connect();
    return await callback(device);
  } finally {
    await device.close();
  }
}

async function writeState(state, Device = CodexMicroHid) {
  return withConnectedDevice((device) => device.setThread(state), Device);
}

async function applyClaimedLightingState(
  device,
  { claimId, token, state, write, repair },
  fileSystem = fs,
) {
  const before = readClaim(claimId, fileSystem);
  if (before?.token !== token) return { owned: false, applied: false };

  let appliedToken = token;
  let appliedState = state;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    await write(device, appliedState);
    const after = readClaim(claimId, fileSystem);
    if (after?.token === appliedToken) {
      return { owned: appliedToken === token, applied: true, appliedToken };
    }

    const repairState = repair(after);
    if (!after?.token || !repairState) {
      return { owned: false, applied: true, appliedToken };
    }
    appliedToken = after.token;
    appliedState = repairState;
  }

  return { owned: appliedToken === token, applied: true, appliedToken };
}

async function applyClaimedState(
  device,
  { slot, token, state },
  fileSystem = fs,
) {
  return applyClaimedLightingState(
    device,
    {
      claimId: slotClaimId(slot),
      token,
      state,
      write: (connectedDevice, nextState) =>
        connectedDevice.setThread(nextState),
      repair: (claim) => stateFromSlotClaim(claim, slot),
    },
    fileSystem,
  );
}

async function applyClaimedAmbientState(
  device,
  { token, state },
  fileSystem = fs,
) {
  return applyClaimedLightingState(
    device,
    {
      claimId: "ambient",
      token,
      state,
      write: (connectedDevice, nextState) =>
        connectedDevice.setLightingConfig(nextState),
      repair: stateFromAmbientClaim,
    },
    fileSystem,
  );
}

async function writeClaimedState(
  claimedState,
  Device = CodexMicroHid,
  fileSystem = fs,
) {
  return withConnectedDevice(
    (device) => applyClaimedState(device, claimedState, fileSystem),
    Device,
  );
}

async function writeClaimedAmbientState(
  claimedState,
  Device = CodexMicroHid,
  fileSystem = fs,
) {
  return withConnectedDevice(
    (device) => applyClaimedAmbientState(device, claimedState, fileSystem),
    Device,
  );
}

async function holdState(
  {
    activeUntilMs,
    holdMs = 0,
    zone = "agent",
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
  const ambient = zone === "ambient";
  const primaryClaimId = ambient ? "ambient" : slotClaimId(currentSlot);
  const deadline = Number.isFinite(activeUntilMs)
    ? activeUntilMs
    : now() + holdMs;

  try {
    if (holdMs <= 0 || now() >= deadline) {
      const outcome = { active: false, reason: "expired" };
      if (onReady) await onReady(outcome);
      return outcome;
    }
    if (
      (taskClaim && !ownsClaim(taskClaim, token, fileSystem)) ||
      !ownsClaim(primaryClaimId, token, fileSystem)
    ) {
      const outcome = { active: false, reason: "superseded" };
      if (onReady) await onReady(outcome);
      return outcome;
    }
    device = new Device();
    await device.connect();
    if (now() >= deadline) {
      const outcome = { active: false, reason: "expired" };
      if (onReady) await onReady(outcome);
      return outcome;
    }
    if (
      (taskClaim && !ownsClaim(taskClaim, token, fileSystem)) ||
      !ownsClaim(primaryClaimId, token, fileSystem)
    ) {
      const outcome = { active: false, reason: "superseded" };
      if (onReady) await onReady(outcome);
      return outcome;
    }
    if (onReady) await onReady({ active: true, reason: null });

    while (now() < deadline) {
      await wait(Math.min(intervalMs, Math.max(0, deadline - now())));
      if (
        now() >= deadline ||
        (taskClaim && !ownsClaim(taskClaim, token, fileSystem))
      ) {
        break;
      }

      if (!ambient && target?.source !== "explicit" && target?.threadId) {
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

      if (taskClaim && !ownsClaim(taskClaim, token, fileSystem)) {
        break;
      }
      const applied = ambient
        ? await applyClaimedAmbientState(
            device,
            { token, state: currentState },
            fileSystem,
          )
        : await applyClaimedState(
            device,
            { slot: currentSlot, token, state: currentState },
            fileSystem,
          );
      if (!applied.owned) break;
    }
    return { active: true, reason: null };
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

  const declaredZone = payload?.zone;
  const targetZone = payload?.target?.zone;
  for (const zone of [declaredZone, targetZone]) {
    if (zone !== undefined && zone !== "agent" && zone !== "ambient") {
      throw new Error("Invalid background worker zone");
    }
  }
  if (
    declaredZone !== undefined &&
    targetZone !== undefined &&
    declaredZone !== targetZone
  ) {
    throw new Error("Background worker zone does not match its target");
  }
  const zone = declaredZone ?? targetZone ?? "agent";
  if (typeof payload?.token !== "string" || payload.token.length < 16) {
    throw new Error("Invalid background worker target");
  }
  const targetSlot = payload?.target?.slot;
  if (
    payload.slot !== undefined &&
    targetSlot !== undefined &&
    payload.slot !== targetSlot
  ) {
    throw new Error("Background worker slot does not match its target");
  }
  const slot = targetSlot ?? payload.slot;
  if (zone === "ambient" && slot !== undefined) {
    throw new Error("An ambient worker cannot target an Agent slot");
  }
  if (
    zone === "agent" &&
    (!Number.isInteger(slot) || slot < 1 || slot > 6)
  ) {
    throw new Error("Invalid background worker target");
  }

  const target =
    zone === "ambient"
      ? ambientTarget()
      : payload.target
        ? { ...payload.target, zone: "agent", slot, zeroBasedSlot: slot - 1 }
        : {
            zone: "agent",
            slot,
            zeroBasedSlot: slot - 1,
            threadId: null,
            source: "explicit",
            assignmentKey: null,
          };

  if (
    payload?.target?.zeroBasedSlot !== undefined &&
    payload.target.zeroBasedSlot !== slot - 1
  ) {
    throw new Error("Invalid background worker target");
  }

  return {
    activeUntilMs:
      payload.activeUntilMs === undefined
        ? null
        : finiteNumber(payload.activeUntilMs, "worker deadline", Date.now()),
    slot: target.slot,
    zone: target.zone,
    target,
    taskClaim: taskClaimId(target),
    token: payload.token,
    holdMs: finiteNumber(payload.holdMs, "worker hold", 0),
    intervalMs: finiteNumber(payload.intervalMs, "worker interval", 1_000),
    state:
      target.zone === "ambient"
        ? createAmbientLightingConfig({
            color: payload.color,
            brightness: payload.brightness,
            effect: payload.effect,
            speed: payload.speed,
          })
        : createThreadState({
            slot: target.slot - 1,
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
      resolve({
        active: message.active !== false,
        pid: child.pid,
        reason: message.reason ?? null,
      });
    });
  });
}

function publicResult({ command, target, state = null, normalized = null }) {
  const zone = target?.zone ?? "agent";
  const lightingState = zone === "ambient" ? state?.ambient : state;
  return {
    ok: true,
    command,
    target,
    lighting: state
      ? {
          color: `#${lightingState.c.toString(16).padStart(6, "0").toUpperCase()}`,
          effect: command === "clear" ? "off" : normalized?.effect,
          effectCode: lightingState.e,
          brightness: lightingState.b,
          speed: lightingState.s,
        }
      : null,
    holdSeconds:
      command === "flash" && normalized ? normalized.holdMs / 1_000 : null,
  };
}

async function execute(command, rawOptions, dependencies = {}) {
  const normalized = normalizeOptions(rawOptions);
  if (normalized.zone === "ambient" && command === "resolve") {
    throw new Error(
      "resolve only applies to Agent keys; the ambient ring needs no task or slot resolution",
    );
  }
  if (
    normalized.zone === "ambient" &&
    (normalized.slot !== undefined || normalized.threadId !== undefined)
  ) {
    throw new Error("--zone ambient does not accept --slot or --thread-id");
  }
  if (
    normalized.zone === "agent" &&
    command !== "clear" &&
    isSpatialEffect(normalized.effect)
  ) {
    throw new Error(
      `The ${normalized.effect} effect is not supported on an individual Agent key; use --zone ambient`,
    );
  }

  const target =
    normalized.zone === "ambient"
      ? ambientTarget()
      : {
          ...resolveAgentSlot(
            {
              slot: normalized.slot,
              threadId: normalized.threadId,
              env: dependencies.env ?? process.env,
            },
            dependencies.resolverDependencies,
          ),
          zone: "agent",
        };

  if (command === "resolve") {
    const result = publicResult({ command, target });
    return normalized.dryRun ? { ...result, dryRun: true } : result;
  }

  const ambient = normalized.zone === "ambient";
  let state;
  if (command === "clear") {
    state = ambient
      ? createOffAmbientLightingConfig()
      : createOffThreadState(target.zeroBasedSlot);
  } else {
    const lighting = {
      color: normalized.color,
      brightness: normalized.brightness,
      effect: normalized.effect,
      speed: normalized.speed,
    };
    state = ambient
      ? createAmbientLightingConfig(lighting)
      : createThreadState({ slot: target.zeroBasedSlot, ...lighting });
  }
  const result = publicResult({ command, target, state, normalized });
  if (normalized.dryRun) return { ...result, dryRun: true };

  const fileSystem = dependencies.fs ?? fs;
  const Device = dependencies.Device ?? CodexMicroHid;
  const token = crypto.randomUUID();
  const now = dependencies.now ?? Date.now;
  const taskClaim = taskClaimId(target);
  const primaryClaimId = ambient ? "ambient" : slotClaimId(target.slot);
  const { activeUntilMs } = await publishClaims(
    {
      command,
      holdMs: normalized.holdMs,
      now,
      primaryClaimId,
      state,
      taskClaim,
      token,
    },
    fileSystem,
    dependencies.withClaimPublicationLock,
  );

  const writeClaimed = ambient
    ? writeClaimedAmbientState
    : writeClaimedState;
  const claimedState = ambient
    ? { token, state }
    : { slot: target.slot, token, state };
  const initial = await writeClaimed(claimedState, Device, fileSystem);
  if (!initial.owned) {
    return {
      ...result,
      superseded: true,
      note: `A newer command for this ${ambient ? "ambient ring" : "Agent key"} took precedence.`,
    };
  }
  if (command !== "flash" || normalized.holdMs === 0) {
    return result;
  }

  const workerPayload = {
    zone: normalized.zone,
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
    const hold = await holdState(
      decodeWorkerPayload(encodeWorkerPayload(workerPayload)),
      {
        Device,
        fs: fileSystem,
        now: dependencies.now,
        resolveAgentSlot: dependencies.resolveAgentSlot,
        sleep: dependencies.sleep,
      },
    );
    if (!hold.active && hold.reason === "expired") {
      return {
        ...result,
        expired: true,
        foreground: true,
        note: "The initial light was applied, but its hold expired before the helper became ready.",
      };
    }
    if (!hold.active) {
      return {
        ...result,
        foreground: true,
        superseded: true,
        note: `A newer command for this ${ambient ? "ambient ring" : "Agent key"} took precedence before the helper started.`,
      };
    }
    return { ...result, foreground: true };
  }

  const worker = await spawnWorker(workerPayload, dependencies.spawn);
  if (!worker.active && worker.reason === "expired") {
    return {
      ...result,
      expired: true,
      note: "The initial light was applied, but its hold expired before the helper became ready.",
    };
  }
  if (!worker.active) {
    return {
      ...result,
      superseded: true,
      note: `A newer command for this ${ambient ? "ambient ring" : "Agent key"} took precedence before the helper started.`,
    };
  }
  return {
    ...result,
    backgroundPid: worker.pid,
    note: "The helper will stop reasserting after the hold; the next Codex lighting update regains control.",
  };
}

async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "__worker") {
    const payload = decodeWorkerPayload(argv[1] ?? "");
    await holdState(payload, {
      onReady: async ({ active, reason }) => {
        if (typeof process.send === "function") {
          process.send({ type: "ready", active, reason });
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
  ambientTarget,
  applyClaimedAmbientState,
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
  publishClaims,
  readClaim,
  resolveColor,
  spawnWorker,
  slotClaimId,
  writeClaim,
  writeState,
  withClaimPublicationLock,
};
