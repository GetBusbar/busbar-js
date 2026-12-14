import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

export const destination = fileURLToPath(new URL("../src", import.meta.url));
const root = dirname(destination);
const lock = join(root, ".busbar-js-generate-lock");
export const backup = join(root, ".busbar-js-generate-backup");

export async function withGenerationLock(action) {
  const staging = mkdtempSync(join(root, ".busbar-js-generate-"));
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

function removeEmptyLock() {
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

async function acquireLock(staging) {
  const candidate = join(staging, "lock");
  const owner = `${process.pid}-${basename(staging)}`;
  mkdirSync(candidate);
  writeFileSync(join(candidate, owner), "");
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
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of owners) {
      const match = /^(\d+)-(\.busbar-js-generate-[a-zA-Z0-9]+)$/.exec(entry);
      const pid = Number(match?.[1]);
      assert(Number.isSafeInteger(pid) && pid > 0 && !["lock", "backup"].includes(match[2].slice(".busbar-js-generate-".length)), `Invalid generation lock owner: ${entry}`);
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") {
          rmSync(join(root, match[2]), { recursive: true, force: true });
          rmSync(join(lock, entry), { force: true });
          continue;
        }
        if (error.code !== "EPERM") throw error;
      }
      await setTimeout(100);
      continue acquire;
    }
    removeEmptyLock();
  }
}
