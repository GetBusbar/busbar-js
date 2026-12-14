import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const MAX_START_ATTEMPTS = 3;

export async function pollReadiness(url, headers, deadline, hasExited) {
  while (performance.now() < deadline && !hasExited()) {
    try {
      const response = await fetch(url, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(5_000, Math.max(1, Math.floor(deadline - performance.now())))),
      });
      if (response.status === 200) {
        const info = await response.json();
        if (hasExited() || performance.now() >= deadline) return false;
        if (typeof info?.version === "string" && Number.isInteger(info.api_revision) &&
            info.readiness?.ready === true) return true;
      } else {
        void response.body?.cancel().catch(() => {});
      }
    } catch { /* startup can leave the port unavailable or unresponsive */ }
    const remaining = deadline - performance.now();
    if (remaining > 0 && !hasExited()) await delay(Math.min(500, remaining));
  }
  return false;
}

export async function retryPortConflicts(start) {
  for (let attempt = 1; ; attempt++) {
    const result = await start();
    if (result.ready) return;
    const conflict = result.exited && /\b(?:EADDRINUSE|address already in use)\b/i.test(result.log);
    if (!conflict || attempt === MAX_START_ATTEMPTS) {
      throw new Error(`busbar not ready:\n${result.log}`);
    }
  }
}
