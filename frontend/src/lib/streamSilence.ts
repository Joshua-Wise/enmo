/**
 * How long the live stream may say nothing before it counts as dead. The server sends a heartbeat every
 * 25 s (backend/src/sse.ts), so this is two missed and some slack.
 */
export const SILENT_AFTER_MS = 60_000;
/** How often to look. */
export const CHECK_EVERY_MS = 5_000;

export interface SilenceWatch {
  /** Something arrived, or a new stream was just opened: count from now. */
  heard(): void;
  stop(): void;
}

/**
 * Calls `onSilent` once nothing has been heard for `silentAfterMs`, and again after as long again until
 * something is. A browser reports a stream that closes, not one whose server lost power or whose
 * connection a switch dropped: that looks like a quiet stream until TCP gives up, minutes later.
 *
 * `clock` is the wall clock, which keeps counting while a laptop sleeps, so one that wakes with a dead
 * stream finds out at the next look. A clock set back only starts the count again.
 */
export function watchSilence(onSilent: () => void, clock: () => number = Date.now, silentAfterMs = SILENT_AFTER_MS, checkEveryMs = CHECK_EVERY_MS): SilenceWatch {
  let last = clock();
  const timer = setInterval(() => {
    const now = clock();
    if (now < last) last = now;
    if (now - last < silentAfterMs) return;
    last = now;
    onSilent();
  }, checkEveryMs);
  return {
    heard: () => {
      last = clock();
    },
    stop: () => clearInterval(timer),
  };
}
