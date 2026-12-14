import { setTimeout as delay } from "node:timers/promises";

const MAX_START_ATTEMPTS = 3;

export async function pollReadiness(url, headers, deadline, hasExited) {
  while (Date.now() < deadline && !hasExited()) {
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(Math.min(5_000, Math.max(1, deadline - Date.now()))),
      });
      void response.body?.cancel().catch(() => {});
      if (hasExited() || Date.now() >= deadline) return false;
      if (response.status === 200) return true;
    } catch { /* startup can leave the port unavailable or unresponsive */ }
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(500, remaining));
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
