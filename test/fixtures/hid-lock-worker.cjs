"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { withHidWriteLock } = require(
  "../../plugins/codex-micro-light/skills/setmicrolight/scripts/lib/hid-write-lock.cjs"
);

const [lockPath, logPath, label, holdMsValue = "0"] = process.argv.slice(2);
const holdMs = Number(holdMsValue);

if (!lockPath || !logPath || !label || !Number.isFinite(holdMs)) {
  throw new Error("Expected lock path, log path, label, and hold duration");
}

withHidWriteLock(
  async () => {
    fs.appendFileSync(logPath, `${label}:start\n`);
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    fs.appendFileSync(logPath, `${label}:end\n`);
  },
  { lockPath },
).catch((error) => {
  process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});
