"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  createOffThreadState,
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
