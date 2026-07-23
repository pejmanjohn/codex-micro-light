"use strict";

const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_TIMEOUT_MS = 20_000;

function defaultLockPath() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `codex-micro-light-${uid}`, "hid-write.lock");
}

function formatLockFailure({ code, signal, stderr, timeoutSeconds }) {
  const detail = stderr.trim();
  if (code === 75) {
    return new Error(
      `Timed out after ${timeoutSeconds}s waiting for another Codex Micro LED writer`,
    );
  }
  return new Error(
    `Codex Micro LED lock helper failed (${signal ?? `code ${code}`}): ${
      detail || "no diagnostic output"
    }`,
  );
}

async function acquireHidWriteLock(options = {}, dependencies = {}) {
  const fileSystem = dependencies.fs ?? fs;
  const spawn = dependencies.spawn ?? childProcess.spawn;
  const lockPath = options.lockPath ?? defaultLockPath();
  const lockfPath = options.lockfPath ?? "/usr/bin/lockf";
  const catPath = options.catPath ?? "/bin/cat";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("HID lock timeout must be a positive number");
  }
  if (!fileSystem.existsSync(lockfPath)) {
    throw new Error("macOS /usr/bin/lockf is required for safe HID writes");
  }
  if (!fileSystem.existsSync(catPath)) {
    throw new Error("macOS /bin/cat is required for the HID lock gate");
  }

  fileSystem.mkdirSync(path.dirname(lockPath), {
    recursive: true,
    mode: 0o700,
  });

  const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
  const probe = `setmicrolight-lock-${crypto.randomUUID()}\n`;
  const child = spawn(
    lockfPath,
    ["-k", "-t", String(timeoutSeconds), lockPath, catPath],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  return new Promise((resolve, reject) => {
    let acquired = false;
    let finished = false;
    let releaseRequested = false;
    let stdout = "";
    let stderr = "";
    let finishOutcome;
    const outcome = new Promise((resolveOutcome) => {
      finishOutcome = resolveOutcome;
    });

    const finish = (result) => {
      if (finished) return;
      finished = true;
      finishOutcome(result);
      if (!acquired) {
        reject(
          result.error ??
            formatLockFailure({
              ...result,
              stderr,
              timeoutSeconds,
            }),
        );
      }
    };

    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => finish({ error }));
    child.once("exit", (code, signal) => finish({ code, signal }));

    child.stdout.on("data", (chunk) => {
      if (acquired) return;
      stdout += chunk.toString("utf8");
      if (!stdout.includes(probe)) return;

      acquired = true;
      let released = false;
      resolve(async () => {
        if (released) return;
        released = true;
        releaseRequested = true;
        if (!child.stdin.destroyed) child.stdin.end();
        const result = await outcome;
        if (result.error) throw result.error;
        if (result.code !== 0) {
          throw formatLockFailure({
            ...result,
            stderr,
            timeoutSeconds,
          });
        }
      });
    });

    child.stdin.on("error", (error) => {
      if (!releaseRequested) finish({ error });
    });
    child.stdin.write(probe, (error) => {
      if (error && !releaseRequested) finish({ error });
    });
  });
}

async function withHidWriteLock(callback, options = {}, dependencies = {}) {
  const release = await acquireHidWriteLock(options, dependencies);
  let callbackError;
  try {
    return await callback();
  } catch (error) {
    callbackError = error;
    throw error;
  } finally {
    try {
      await release();
    } catch (releaseError) {
      if (!callbackError) throw releaseError;
    }
  }
}

module.exports = {
  acquireHidWriteLock,
  defaultLockPath,
  formatLockFailure,
  withHidWriteLock,
};
