import { EXIT } from '../errors.ts';
import { startSession, type RunRequest, type Session, type SessionOptions } from './ws.ts';

/** How long a run waits for the service to have room for it (--queue-timeout). */
export const QUEUE_TIMEOUT_S = 1800;
/**
 * Between tries: 30 to 60 s. The server takes 30 sockets a minute per token,
 * and a CI matrix brings all its jobs back at once, so each picks its own time.
 */
export const RETRY_MIN_MS = 30_000;
export const RETRY_SPREAD_MS = 30_000;
/** Say again that the run is still waiting. */
const REMIND_MS = 5 * 60_000;
/**
 * A socket refused with a valid token is a full service or a proxy that
 * passes no WebSocket: the two look the same from here, and only the first
 * gets better by waiting. Until this command has reached the server once, it
 * tries this many times.
 */
export const BLIND_TRIES = 4;

/** `run.rejected` codes that say "not now": nothing ran, nothing was billed. */
const BUSY_CODES = new Set(['concurrency', 'rate_limited', 'server_restarting']);

export function isBusyCode(code: string): boolean {
  return BUSY_CODES.has(code);
}

export interface QueueOptions extends SessionOptions {
  /** 0: a refusal is reported at once. */
  queueTimeoutMs?: number;
  /** For the tests. */
  retryDelayMs?: () => number;
  now?: () => number;
}

/**
 * A session that waits for its turn. The server lets an account have a few
 * runs waiting and refuses the next one with `concurrency` (exit 4); a matrix
 * of ten boards lost the ones over that number, red for no fault of theirs.
 * Such a refusal is tried again until `queueTimeoutMs`, and only then
 * reported as the server gave it.
 */
export function startQueuedSession(req: RunRequest, opts: QueueOptions): Session {
  const now = opts.now ?? Date.now;
  const delay = opts.retryDelayMs ?? (() => RETRY_MIN_MS + Math.random() * RETRY_SPREAD_MS);
  const deadline = now() + (opts.queueTimeoutMs ?? QUEUE_TIMEOUT_S * 1000);
  let current: Session | null = null;
  let cancelled = false;
  let wake: (() => void) | null = null;
  let greeted = false;
  let tries = 0;
  let saidAt = -Infinity;

  const run = async (): Promise<number> => {
    for (;;) {
      tries += 1;
      const pause = Math.max(0, delay());
      let waits = false;
      current = startSession(req, {
        ...opts,
        repeat: greeted,
        onWelcome: () => (greeted = true),
        onBusy: (message, reached) => {
          if (cancelled || now() + pause > deadline) return false;
          if (!reached && !greeted && tries >= BLIND_TRIES) return false;
          waits = true;
          if (now() - saidAt >= REMIND_MS) {
            saidAt = now();
            const left = Math.max(1, Math.round((deadline - now()) / 60_000));
            opts.renderer.note(`${message} Waiting for room, up to ${left} min more (--queue-timeout); nothing is billed meanwhile.`);
          }
          return true;
        },
      });
      const code = await current.done;
      if (!waits) return code;
      current = null;
      if (cancelled) return EXIT.INTERRUPT;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
      if (cancelled) return EXIT.INTERRUPT;
    }
  };

  return {
    done: run(),
    cancel() {
      cancelled = true;
      if (current) current.cancel();
      else wake?.();
    },
  };
}
