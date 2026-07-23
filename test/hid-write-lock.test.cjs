"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  withHidWriteLock,
} = require("../plugins/codex-micro-light/skills/setmicrolight/scripts/lib/hid-write-lock.cjs");

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function waitForLine(filePath, line, timeoutMs = 2_000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      let contents = "";
      try {
        contents = fs.readFileSync(filePath, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") return reject(error);
      }
      if (contents.split("\n").includes(line)) return resolve();
      if (Date.now() - startedAt > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${line}`));
      }
      setTimeout(check, 5);
    };
    check();
  });
}

function observeExit(child) {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve({ code, signal, stderr });
    });
  });
}

function requireCleanExit(outcome) {
  assert.equal(
    outcome.code,
    0,
    `worker failed (${outcome.signal ?? `code ${outcome.code}`}): ${
      outcome.stderr.trim()
    }`,
  );
}

test("serializes complete write transactions across concurrent clients", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "setmicrolight-lock-test-"),
  );
  const lockPath = path.join(root, "hid.lock");
  const firstEntered = deferred();
  const releaseFirst = deferred();
  const order = [];

  try {
    const first = withHidWriteLock(
      async () => {
        order.push("first:start");
        firstEntered.resolve();
        await releaseFirst.promise;
        order.push("first:end");
      },
      { lockPath },
    );

    await firstEntered.promise;
    const second = withHidWriteLock(
      async () => {
        order.push("second:start");
        order.push("second:end");
      },
      { lockPath },
    );

    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.deepEqual(order, ["first:start"]);

    releaseFirst.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, [
      "first:start",
      "first:end",
      "second:start",
      "second:end",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("serializes transactions from separate helper processes", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "setmicrolight-process-lock-test-"),
  );
  const lockPath = path.join(root, "hid.lock");
  const logPath = path.join(root, "order.log");
  const workerPath = path.join(__dirname, "fixtures", "hid-lock-worker.cjs");
  const spawn = (label, holdMs) =>
    childProcess.spawn(
      process.execPath,
      [workerPath, lockPath, logPath, label, String(holdMs)],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

  try {
    const first = spawn("first", 100);
    const firstExit = observeExit(first);
    await waitForLine(logPath, "first:start");

    const second = spawn("second", 0);
    const outcomes = await Promise.all([firstExit, observeExit(second)]);
    outcomes.forEach(requireCleanExit);

    assert.deepEqual(
      fs.readFileSync(logPath, "utf8").trim().split("\n"),
      ["first:start", "first:end", "second:start", "second:end"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("releases the operating-system lock when a holder is killed", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "setmicrolight-crash-lock-test-"),
  );
  const lockPath = path.join(root, "hid.lock");
  const logPath = path.join(root, "order.log");
  const workerPath = path.join(__dirname, "fixtures", "hid-lock-worker.cjs");
  const holder = childProcess.spawn(
    process.execPath,
    [workerPath, lockPath, logPath, "holder", "10000"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const holderExit = observeExit(holder);

  try {
    await waitForLine(logPath, "holder:start");
    holder.kill("SIGKILL");
    const killed = await holderExit;
    assert.equal(killed.signal, "SIGKILL");

    let entered = false;
    await withHidWriteLock(
      async () => {
        entered = true;
      },
      { lockPath, timeoutMs: 2_000 },
    );
    assert.equal(entered, true);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill("SIGKILL");
      await holderExit;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
