"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  CodexMicroHid,
  createAmbientLightingConfig,
  createLightingSide,
  createOffAmbientLightingConfig,
  createOffThreadState,
  createOffLightingSide,
  createThreadState,
  frameRpcRequest,
  parseColor,
} = require("../plugins/codex-micro-light/skills/setmicrolight/scripts/lib/codex-micro-hid.cjs");

test("parses packed RGB colors", () => {
  assert.equal(parseColor("#00ff4c"), 0x00ff4c);
  assert.equal(parseColor("0x304FFE"), 0x304ffe);
  assert.equal(parseColor(0xff0033), 0xff0033);
  assert.throws(() => parseColor("fff"), /six hexadecimal digits/);
});

test("creates the known Codex green breathing state", () => {
  assert.deepEqual(createThreadState({ slot: 5 }), {
    id: 5,
    c: 0x00ff4c,
    b: 1,
    e: 4,
    s: 0.4,
    sk: 0,
    sa: 0,
  });
});

test("creates an explicit off state", () => {
  assert.deepEqual(createOffThreadState(0), {
    id: 0,
    c: 0,
    b: 0,
    e: 0,
    s: 0,
    sk: 0,
    sa: 0,
  });
});

test("rejects strip-only effects for an individual Agent key", () => {
  for (const effect of ["snake", "gradient", 2, 5]) {
    assert.throws(
      () => createThreadState({ slot: 0, effect }),
      /spatial effect; use --zone ambient/,
    );
  }
});

test("creates every ambient lighting effect with the firmware config shape", () => {
  const effects = [
    ["off", 0],
    ["solid", 1],
    ["snake", 2],
    ["rainbow", 3],
    ["breath", 4],
    ["gradient", 5],
    ["shallow-breath", 6],
  ];

  for (const [name, code] of effects) {
    assert.deepEqual(
      createLightingSide({
        color: "#12ABEF",
        brightness: 0.75,
        effect: name,
        speed: 0.25,
      }),
      {
        e: code,
        b: 0.75,
        s: 0.25,
        m: 0,
        c: 0x12abef,
      },
    );
    assert.equal(createLightingSide({ effect: code }).e, code);
  }
});

test("creates an exact all-off lighting side", () => {
  assert.deepEqual(createOffLightingSide(), {
    e: 0,
    b: 0,
    s: 0,
    m: 0,
    c: 0,
  });
});

test("creates a full ambient config while keeping all keys off", () => {
  assert.deepEqual(
    createAmbientLightingConfig({
      color: "#00FF4C",
      brightness: 0.8,
      effect: "snake",
      speed: 0.35,
    }),
    {
      keys: {
        e: 0,
        b: 0,
        s: 0,
        m: 0,
        c: 0,
      },
      ambient: {
        e: 2,
        b: 0.8,
        s: 0.35,
        m: 0,
        c: 0x00ff4c,
      },
    },
  );
});

test("creates an exact all-off ambient lighting config", () => {
  assert.deepEqual(createOffAmbientLightingConfig(), {
    keys: { e: 0, b: 0, s: 0, m: 0, c: 0 },
    ambient: { e: 0, b: 0, s: 0, m: 0, c: 0 },
  });
});

test("sends a lighting config directly to the ambient RGB RPC", async () => {
  const device = new CodexMicroHid();
  const config = createAmbientLightingConfig({
    color: "#A855F7",
    effect: "gradient",
  });
  const calls = [];
  device.call = async (method, params) => {
    calls.push({ method, params });
    return { result: true };
  };

  assert.deepEqual(await device.setLightingConfig(config), { result: true });
  assert.deepEqual(calls, [
    {
      method: "v.oai.rgbcfg",
      params: config,
    },
  ]);
});

test("frames JSON-RPC into 64-byte HID reports", () => {
  const request = {
    method: "v.oai.thstatus",
    params: [createThreadState({ slot: 5 })],
    id: 123,
  };
  const reports = frameRpcRequest(request);

  assert.ok(reports.length > 1);
  assert.ok(reports.every((report) => report.length === 64));
  assert.ok(reports.every((report) => report[0] === 0x06));
  assert.ok(reports.every((report) => report[1] === 0x02));

  const decoded = Buffer.concat(
    reports.map((report) => report.slice(3, 3 + report[2])),
  ).toString("utf8");
  assert.deepEqual(JSON.parse(decoded), request);
});
