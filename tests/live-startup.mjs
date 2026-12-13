const MAX_START_ATTEMPTS = 3;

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
