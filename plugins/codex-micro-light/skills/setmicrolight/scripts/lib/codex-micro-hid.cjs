"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomInt } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { withHidWriteLock } = require("./hid-write-lock.cjs");

const VENDOR_ID = 0x303a;
const PRODUCT_ID = 0x8360;
const USAGE_PAGE = 0xff00;
const REPORT_ID = 0x06;
const RPC_CHANNEL = 0x02;
const REPORT_SIZE = 64;
const MAX_CHUNK_SIZE = 61;

const EFFECTS = Object.freeze({
  off: 0,
  solid: 1,
  snake: 2,
  rainbow: 3,
  breath: 4,
  gradient: 5,
  "shallow-breath": 6,
});
const AGENT_EFFECT_NAMES = Object.freeze([
  "solid",
  "breath",
  "shallow-breath",
  "rainbow",
]);
const AMBIENT_EFFECT_NAMES = Object.freeze([
  "solid",
  "snake",
  "rainbow",
  "breath",
  "gradient",
  "shallow-breath",
]);
const SPATIAL_EFFECT_CODES = Object.freeze([
  EFFECTS.snake,
  EFFECTS.gradient,
]);

const DARWIN_ARCHITECTURE = process.arch === "x64" ? "x64" : "arm64";
const NATIVE_HID_CANDIDATES = ["input.app", "Input.app"].map(
  (appName) =>
    `/Applications/${appName}/Contents/Resources/app.asar.unpacked/node_modules/node-hid/prebuilds/HID-darwin-${DARWIN_ARCHITECTURE}/node-napi-v4.node`,
);
NATIVE_HID_CANDIDATES.push(
  `/Applications/ChatGPT.app/Contents/Resources/app.asar.unpacked/node_modules/@worklouder/device-kit-oai/node_modules/@worklouder/wl-device-kit/node_modules/node-hid/prebuilds/HID-darwin-${DARWIN_ARCHITECTURE}/node-napi-v4.node`,
);

function findNativeHidBinding() {
  const explicitPath = process.env.CODEX_MICRO_HID_BINDING;
  const candidates = explicitPath
    ? [path.resolve(explicitPath), ...NATIVE_HID_CANDIDATES]
    : NATIVE_HID_CANDIDATES;
  const bindingPath = candidates.find((candidate) => fs.existsSync(candidate));

  if (!bindingPath) {
    throw new Error(
      "Could not find the native HID binding bundled with Work Louder Input or ChatGPT",
    );
  }

  return { binding: require(bindingPath), bindingPath };
}

function parseColor(value) {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
      return value;
    }
    throw new Error("color number must be an integer from 0 through 0xFFFFFF");
  }

  if (typeof value !== "string") {
    throw new Error("color must be a packed RGB number or a six-digit hex string");
  }

  const normalized = value.replace(/^#|^0x/i, "");
  if (!/^[0-9a-f]{6}$/i.test(normalized)) {
    throw new Error("color must contain exactly six hexadecimal digits");
  }

  return Number.parseInt(normalized, 16);
}

function validateUnitInterval(value, name) {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number from 0 through 1`);
  }
  return value;
}

function normalizeEffect(value) {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 0 && value <= 6) {
      return value;
    }
    throw new Error("effect number must be an integer from 0 through 6");
  }

  if (typeof value === "string" && EFFECTS[value] !== undefined) {
    return EFFECTS[value];
  }

  throw new Error(`unknown effect: ${value}`);
}

function isSpatialEffect(value) {
  return SPATIAL_EFFECT_CODES.includes(normalizeEffect(value));
}

function normalizeAgentEffect(value) {
  const effect = normalizeEffect(value);
  if (isSpatialEffect(effect)) {
    throw new Error(
      `${String(value)} is a spatial effect; use --zone ambient`,
    );
  }
  return effect;
}

function createLightingSide({
  color = 0x00ff4c,
  brightness = 1,
  effect = "breath",
  speed = 0.4,
} = {}) {
  return {
    e: normalizeEffect(effect),
    b: validateUnitInterval(Number(brightness), "brightness"),
    s: validateUnitInterval(Number(speed), "speed"),
    m: 0,
    c: parseColor(color),
  };
}

function createOffLightingSide() {
  return createLightingSide({
    color: 0,
    brightness: 0,
    effect: "off",
    speed: 0,
  });
}

function createAmbientLightingConfig(options = {}) {
  return {
    keys: createOffLightingSide(),
    ambient: createLightingSide(options),
  };
}

function createOffAmbientLightingConfig() {
  return {
    keys: createOffLightingSide(),
    ambient: createOffLightingSide(),
  };
}

function createThreadState({
  slot,
  color = 0x00ff4c,
  brightness = 1,
  effect = "breath",
  speed = 0.4,
  syncKeys = false,
  syncAmbient = false,
}) {
  if (!Number.isInteger(slot) || slot < 0 || slot > 5) {
    throw new Error("zero-based slot must be an integer from 0 through 5");
  }

  return {
    id: slot,
    c: parseColor(color),
    b: validateUnitInterval(Number(brightness), "brightness"),
    e: normalizeAgentEffect(effect),
    s: validateUnitInterval(Number(speed), "speed"),
    sk: syncKeys ? 1 : 0,
    sa: syncAmbient ? 1 : 0,
  };
}

function createOffThreadState(slot) {
  return createThreadState({
    slot,
    color: 0,
    brightness: 0,
    effect: "off",
    speed: 0,
  });
}

function frameRpcRequest(request) {
  const message = Buffer.from(JSON.stringify(request));
  const reports = [];

  for (let offset = 0; offset < message.length; offset += MAX_CHUNK_SIZE) {
    const chunkSize = Math.min(MAX_CHUNK_SIZE, message.length - offset);
    const report = Buffer.alloc(REPORT_SIZE);
    report[0] = REPORT_ID;
    report[1] = RPC_CHANNEL;
    report[2] = chunkSize;
    message.copy(report, 3, offset, offset + chunkSize);
    reports.push(report);
  }

  return reports;
}

class AsyncHidHandle extends EventEmitter {
  constructor(rawHandle) {
    super();
    this.rawHandle = rawHandle;
    this.reading = false;
    this.closing = false;

    this.on("newListener", (eventName) => {
      if (eventName === "data") setImmediate(() => this.resume());
    });
    this.on("removeListener", (eventName) => {
      if (eventName === "data" && this.listenerCount("data") === 0) {
        setImmediate(() => this.pause());
      }
    });
  }

  resume() {
    if (this.reading || this.closing || this.listenerCount("data") === 0) return;
    this.reading = true;
    this.rawHandle.readStart((error, data) => {
      if (error) {
        this.reading = false;
        if (!this.closing) this.emit("error", error);
        return;
      }
      this.emit("data", data);
    });
  }

  pause() {
    if (!this.reading || this.closing) return;
    this.reading = false;
    this.rawHandle.readStop();
  }

  write(report) {
    return this.rawHandle.write(report);
  }

  async close() {
    this.closing = true;
    this.reading = false;
    await this.rawHandle.close();
    this.removeAllListeners();
  }
}

class CodexMicroHid {
  constructor({ timeoutMs = 10_000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.device = null;
    this.bindingPath = null;
    this.rpcBuffer = "";
    this.pending = new Map();
  }

  async connect() {
    if (this.device) return;

    const { binding, bindingPath } = findNativeHidBinding();
    const devices = await binding.devicesAsync(VENDOR_ID, PRODUCT_ID);
    const matches = devices.filter(
      (device) =>
        device.path &&
        device.vendorId === VENDOR_ID &&
        device.productId === PRODUCT_ID &&
        device.usagePage === USAGE_PAGE,
    );

    if (matches.length !== 1) {
      throw new Error(
        `Expected exactly one Codex Micro HID interface; found ${matches.length}`,
      );
    }

    this.bindingPath = bindingPath;
    const rawHandle = await binding.openAsyncHIDDevice(matches[0].path, {
      nonExclusive: true,
    });
    this.device = new AsyncHidHandle(rawHandle);
    this.device.on("data", (data) => this.handleData(data));
    this.device.on("error", (error) => this.rejectAll(error));
    this.device.on("close", () =>
      this.rejectAll(new Error("Codex Micro HID connection closed")),
    );
  }

  async close() {
    const device = this.device;
    this.device = null;
    this.rejectAll(new Error("Codex Micro HID connection closed"));
    this.rpcBuffer = "";

    if (!device) return;
    device.removeAllListeners();
    await device.close();
  }

  rejectAll(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  handleData(data) {
    if (data[1] !== RPC_CHANNEL) return;

    const length = data[2];
    this.rpcBuffer += data.slice(3, 3 + length).toString("utf8");
    const lines = this.rpcBuffer.split(/\r?\n/);
    this.rpcBuffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let response;
      try {
        response = JSON.parse(trimmed);
      } catch {
        continue;
      }

      const responseId = response.id ?? response.i;
      const pending = this.pending.get(String(responseId));
      if (!pending) continue;

      clearTimeout(pending.timer);
      this.pending.delete(String(responseId));

      if (response.error) {
        pending.reject(new Error(response.error.message ?? "Device RPC failed"));
      } else {
        pending.resolve(response);
      }
    }
  }

  async call(method, params) {
    if (!this.device) throw new Error("Codex Micro HID is not connected");

    return withHidWriteLock(async () => {
      const id = randomInt(0, 999);
      const idKey = String(id);
      const request = { method, params, id };
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(idKey);
          reject(new Error(`Timed out waiting for ${method}`));
        }, this.timeoutMs);
        this.pending.set(idKey, { resolve, reject, timer });
      });

      try {
        for (const report of frameRpcRequest(request)) {
          await this.device.write(report);
        }
      } catch (error) {
        const pending = this.pending.get(idKey);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(idKey);
          pending.reject(error);
        }
      }

      return result;
    });
  }

  setThread(state) {
    return this.call("v.oai.thstatus", [state]);
  }

  setLightingConfig(config) {
    return this.call("v.oai.rgbcfg", config);
  }
}

module.exports = {
  AGENT_EFFECT_NAMES,
  AMBIENT_EFFECT_NAMES,
  CodexMicroHid,
  EFFECTS,
  SPATIAL_EFFECT_CODES,
  createAmbientLightingConfig,
  createLightingSide,
  createOffAmbientLightingConfig,
  createOffThreadState,
  createOffLightingSide,
  createThreadState,
  findNativeHidBinding,
  frameRpcRequest,
  isSpatialEffect,
  parseColor,
};
