import { AsyncLocalStorage } from "node:async_hooks";

/* ────────────────────────────────────────────────────────────────────────────
   al-priority — request priority context for the AniList token bucket.

   WHY (2026-10-11, "details page takes too long" report):
   The alQuery token bucket (30 burst, 0.75/s refill) is shared by USER
   page loads AND the catalog-mirror sync worker. With a plain FIFO queue
   a cold user request could land behind a whole sync pass worth of
   waiters — at 0.75 tokens/s, ~20 queued calls ≈ 27 s of waiting while
   the user stared at a trickling progress bar (measured: 13–30 s cold
   /details on production).

   THE FIX — the sync worker runs inside a "background" AsyncLocalStorage
   zone (propagates through every await inside the fetcher chain, but
   never leaks into concurrent user requests). alAcquire() tags each
   waiter user/background, and alPump() grants USER waiters the next
   available token first. A page load can then never queue behind more
   than one token's worth of sync traffic (≤ ~1.3 s worst case, typically
   immediate).
   ──────────────────────────────────────────────────────────────────────────── */

const als = new AsyncLocalStorage<{ bg: boolean }>();

/** True when the current async chain was started by the sync worker
 *  (or any other background consumer wrapping its calls in runAsBackground). */
export function alIsBackground(): boolean {
  return als.getStore()?.bg === true;
}

/** Run fn (and everything it awaits) as background-priority work. */
export function runAsBackground<T>(fn: () => T): T {
  return als.run({ bg: true }, fn);
}
