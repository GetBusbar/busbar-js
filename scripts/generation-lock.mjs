import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

export const destination = fileURLToPath(new URL("../src", import.meta.url));
const root = dirname(destination);
const lock = join(root, ".busbar-js-generate-lock");
export const backup = join(root, ".busbar-js-generate-backup");
export const dist = join(root, "dist");
export const distBackup = join(root, ".busbar-js-build-backup");
const stagingPattern = /^\.busbar-js-generate-(\d+)-[a-zA-Z0-9]+$/;

export async function withGenerationLock(action, { processStart: lookupStart = processStart } = {}) {
  const staging = mkdtempSync(join(root, `.busbar-js-generate-${process.pid}-`));
  let release;
  try {
    release = await acquireLock(staging, lookupStart);
    // Recover a publisher killed between renames before opening any sources.
    recoverDirectory(destination, backup);
    recoverDirectory(dist, distBackup);
    return await action(staging);
  } finally {
    // Keep the owner marker in place until its staging directory is gone.
    try { rmSync(staging, { recursive: true, force: true }); }
    finally { release?.(); }
  }
}

function recoverDirectory(target, previous) {
  if (!existsSync(previous)) return;
  if (existsSync(target)) rmSync(previous, { recursive: true });
  else renameSync(previous, target);
}

export function publishDirectory(output, target, previous) {
  if (existsSync(target)) renameSync(target, previous);
  try {
    renameSync(output, target);
  } catch (error) {
    recoverDirectory(target, previous);
    throw error;
  }
  recoverDirectory(target, previous);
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

export function processStart(pid) {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The parenthesized command name can contain spaces and parentheses.
      const start = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (boot && /^\d+$/.test(start)) return `proc:${boot}:${start}`;
    } catch {
      // /proc can be unavailable in a restricted environment.
    }
  }
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" } };
  try {
    const windows = process.platform === "win32";
    const start = windows
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], options)
      : execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], options);
    const normalized = start.trim().replace(/\s+/g, " ");
    if (normalized) return `${windows ? "windows" : "ps"}:${normalized}`;
  } catch {
    // An unobservable start time leaves the PID liveness check authoritative.
  }
}

function isStaleOwner(pid, marker, lookupStart) {
  if (isDead(pid)) return true;
  let ownerStart;
  try {
    ownerStart = readFileSync(marker, "utf8").trim();
  } catch {
    return false;
  }
  if (!ownerStart) return false;
  const start = lookupStart(pid);
  // A fallback to a different clock cannot establish that the PID was reused.
  const source = ownerStart.slice(0, ownerStart.indexOf(":") + 1);
  return Boolean(source && start?.startsWith(source) && start !== ownerStart);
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

async function acquireLock(staging, lookupStart) {
  const timeout = Number(process.env.BUSBAR_JS_LOCK_TIMEOUT_MS ?? 30_000);
  assert(Number.isSafeInteger(timeout) && timeout >= 0, "BUSBAR_JS_LOCK_TIMEOUT_MS must be a nonnegative integer");
  const deadline = performance.now() + timeout;
  reclaimOrphanedStaging();
  const candidate = join(staging, "lock");
  const owner = `${process.pid}-${basename(staging)}`;
  mkdirSync(candidate);
  writeFileSync(join(candidate, owner), lookupStart(process.pid) ?? "", { flag: "wx" });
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
      if (error.code === "EPERM" && process.platform === "win32") {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw error;
        if (!existsSync(lock)) {
          await setTimeout(Math.min(25, remaining));
          continue acquire;
        }
      } else if (!["ENOTEMPTY", "EEXIST"].includes(error.code) && !(error.code === "EPERM" && existsSync(lock))) {
        throw error;
      }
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
      const marker = join(lock, entry);
      if (isStaleOwner(pid, marker, lookupStart)) {
        rmSync(join(root, match[2]), { recursive: true, force: true });
        rmSync(marker, { force: true });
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
