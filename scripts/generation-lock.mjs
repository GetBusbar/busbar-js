import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

export const destination = fileURLToPath(new URL("../src", import.meta.url));
const root = dirname(destination);
const lock = join(root, ".busbar-js-generate-lock");
export const backup = join(root, ".busbar-js-generate-backup");
const stagingPattern = /^\.busbar-js-generate-(\d+)-[a-zA-Z0-9]+$/;

export async function withGenerationLock(action) {
  const staging = mkdtempSync(join(root, `.busbar-js-generate-${process.pid}-`));
  let release;
  try {
    release = await acquireLock(staging);
    // Recover a publisher killed between renames before opening any sources.
    if (existsSync(backup)) {
      if (existsSync(destination)) rmSync(backup, { recursive: true });
      else renameSync(backup, destination);
    }
    return await action(staging);
  } finally {
    // Keep the owner marker in place until its staging directory is gone.
    try { rmSync(staging, { recursive: true, force: true }); }
    finally { release?.(); }
  }
}

function isDead(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0, `Invalid generation lock PID: ${pid}`);
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    if (error.code === "EPERM") return false;
    throw error;
  }
}

function reclaimOrphanedStaging() {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = stagingPattern.exec(entry.name);
    if (entry.isDirectory() && match && isDead(Number(match[1]))) {
      rmSync(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

function removeEmptyLock() {
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

async function acquireLock(staging) {
  const timeout = Number(process.env.BUSBAR_JS_LOCK_TIMEOUT_MS ?? 30_000);
  assert(Number.isSafeInteger(timeout) && timeout >= 0, "BUSBAR_JS_LOCK_TIMEOUT_MS must be a nonnegative integer");
  const deadline = performance.now() + timeout;
  reclaimOrphanedStaging();
  const candidate = join(staging, "lock");
  const owner = `${process.pid}-${basename(staging)}`;
  mkdirSync(candidate);
  writeFileSync(join(candidate, owner), "");
  let ownerPid;
  const timedOut = () => new Error(`Timed out after ${timeout} ms acquiring generation lock ${lock} (recorded owner PID: ${ownerPid ?? "unknown"})`);
  acquire: while (true) {
    try {
      // Publish a nonempty lock in one step. A concurrent stale-lock cleanup
      // can remove only its old owner marker and an empty directory.
      renameSync(candidate, lock);
      return () => {
        rmSync(join(lock, owner));
        removeEmptyLock();
      };
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST"].includes(error.code) && !(error.code === "EPERM" && existsSync(lock))) throw error;
    }
    let owners;
    try {
      owners = readdirSync(lock);
    } catch (error) {
      if (error.code === "ENOENT") {
        if (performance.now() >= deadline) throw timedOut();
        continue;
      }
      throw error;
    }
    for (const entry of owners) {
      // Also accept markers left by versions that omitted the PID from staging names.
      const match = /^(\d+)-(\.busbar-js-generate-(?:\d+-)?[a-zA-Z0-9]+)$/.exec(entry);
      const pid = Number(match?.[1]);
      assert(Number.isSafeInteger(pid) && pid > 0 && !["lock", "backup"].includes(match[2].slice(".busbar-js-generate-".length)), `Invalid generation lock owner: ${entry}`);
      ownerPid = pid;
      if (isDead(pid)) {
        rmSync(join(root, match[2]), { recursive: true, force: true });
        rmSync(join(lock, entry), { force: true });
        continue;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw timedOut();
      await setTimeout(Math.min(100, remaining));
      continue acquire;
    }
    removeEmptyLock();
    if (performance.now() >= deadline) throw timedOut();
  }
}
