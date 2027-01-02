/**
 * Wait (bounded) until nothing listens on any of `ports`. True when all are free, false when one is still taken after `ms`.
 * `isListening(port)` is the caller's own check. Used after a gateway was stopped: its two servers end one after the other.
 */
export async function waitForFreePorts(ports, isListening, ms) {
  const end = Date.now() + ms;
  for (;;) {
    let taken = false;
    for (const port of ports) if (await isListening(port)) { taken = true; break; }
    if (!taken) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}
