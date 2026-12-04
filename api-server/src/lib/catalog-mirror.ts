import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger";
import { runAsBackground } from "./al-priority";

/* ────────────────────────────────────────────────────────────────────────────
   catalog-mirror — the reanime.to resilience model, sized for one container.

   WHY (user report 2026-10-11: "loading for 5 minutes but it loads"):
   AniList stalls used to hang requests forever (no fetch timeout), the mkSwr
   caches were MEMORY-ONLY (a Render cold start began with an empty cache and
   a full cold burst), and users waited on skeletons with no error state.
   reanime.to never shows this because their users hit their OWN database,
   refreshed by a background worker — the provider's health is decoupled from
   the user's request path.

   WHAT THIS DOES (same model, zero new dependencies):
   1. BOOT SEED   — every mkSwr store registered here is re-seeded from
                    runtime/mirror/catalog.json on start, so a cold boot
                    serves last-known-good data INSTANTLY (stale-while-
                    revalidate refreshes in the background through the
                    existing token bucket). AniList down at boot = the site
                    still works with yesterday's catalog.
   2. SYNC LOOP   — every 15 min a worker refreshes the catalog surfaces
                    (home / trending / upcoming + the schedule weeks users
                    actually request) so user traffic hits warm memory.
                    A failing sync keeps serving the old entry — never
                    propagates an outage. This is a mirror, not a cache:
                    the worker owns the freshness, users own the reads.
   3. PERSIST     — after every sync the registered stores are written to
                    disk atomically (tmp + rename), capped per store.

   Routes and query functions don't change at all — they keep calling the
   same mkSwr instances; this module just makes those instances warm,
   durable, and self-refreshing.

   Env knobs (all optional):
     CATALOG_MIRROR_DIR  — where catalog.json lives (default runtime/mirror)
     CATALOG_SYNC_MS     — sync interval (default 15 min; min 60 s)
     CATALOG_MIRROR_OFF  — "1" disables the whole thing (dev escape hatch)
   ──────────────────────────────────────────────────────────────────────────── */

// ── the mkSwr instance shape this module talks to ───────────────────────────

export interface SwrMirror<T = unknown> {
  (key: string): Promise<T>;
  peek(key: string): { data: T; at: number } | undefined;
  seed(key: string, data: T, at?: number): void;
  keys(): string[];
}

interface Registered {
  inst: SwrMirror;
  /** background-sync this store (catalog surfaces) */
  sync: boolean;
  /** keys to sync even when the store has never seen traffic */
  defaultKeys: string[];
  /** how many SEEN keys to also sync (most-recent-first) */
  maxSyncKeys: number;
  /** max entries persisted per store (most-recent-first) */
  maxPersist: number;
}

const registry = new Map<string, Registered>();

const MIRROR_DIR =
  process.env.CATALOG_MIRROR_DIR?.trim() ||
  path.join(process.cwd(), "runtime", "mirror");
const MIRROR_FILE = path.join(MIRROR_DIR, "catalog.json");
const SYNC_MS = Math.max(
  60_000,
  Number(process.env.CATALOG_SYNC_MS) || 15 * 60_000,
);
const DISABLED = process.env.CATALOG_MIRROR_OFF === "1";
/** Entries older than this are not worth seeding (nor persisting). */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;

// ── popular pre-warm hook (set by routes/anime.ts) ──────────────────────────
// The catalog surfaces (home/trending) are synced, but a user's FIRST tap on
// a trending card still hits a COLD details/episodes entry → live AniList +
// j4a round-trips (the "details page is a tortoise" report). The routes
// register a warmer here: after every sync pass it warms the top trending
// anime's details+episodes, so the pages users actually open are warm memory.
let popularWarmer: (() => Promise<void>) | null = null;
export function setPopularWarmer(fn: () => Promise<void>): void {
  popularWarmer = fn;
}

// ── registration (called by routes/anime.ts at module init) ─────────────────

export function registerSwr(
  name: string,
  inst: SwrMirror,
  opts: { sync?: boolean; defaultKeys?: string[]; maxSyncKeys?: number; maxPersist?: number } = {},
) {
  if (DISABLED) return;
  registry.set(name, {
    inst,
    sync: !!opts.sync,
    defaultKeys: opts.defaultKeys ?? [],
    maxSyncKeys: opts.maxSyncKeys ?? 0,
    maxPersist: opts.maxPersist ?? 300,
  });
}

// ── disk layer ───────────────────────────────────────────────────────────────

type DiskEntry = { data: unknown; at: number };
type DiskFile = Record<string, Record<string, DiskEntry>>;

function loadMirror(): number {
  let parsed: DiskFile;
  try {
    parsed = JSON.parse(fs.readFileSync(MIRROR_FILE, "utf8")) as DiskFile;
  } catch {
    return 0; // no file yet (first boot) or corrupt — start empty
  }
  let seeded = 0;
  const now = Date.now();
  for (const [name, entries] of Object.entries(parsed)) {
    const reg = registry.get(name);
    if (!reg || !entries || typeof entries !== "object") continue;
    for (const [key, e] of Object.entries(entries)) {
      if (!e || typeof e.at !== "number" || e.data === undefined) continue;
      if (now - e.at > MAX_AGE_MS) continue;
      // Seeding never triggers network traffic by itself — mkSwr only
      // revalidates when the key is READ (user request / sync loop), and
      // even then it serves the seeded data immediately while refreshing.
      reg.inst.seed(key, e.data, e.at);
      seeded++;
    }
  }
  if (seeded) logger.info({ seeded, file: MIRROR_FILE }, "Catalog mirror: warm boot from disk");
  return seeded;
}

function persistNow(): void {
  try {
    const out: DiskFile = {};
    for (const [name, reg] of registry) {
      const keys = reg.inst.keys()
        .map((k) => ({ k, at: reg.inst.peek(k)?.at ?? 0 }))
        .filter((x) => x.at > 0)
        .sort((a, b) => b.at - a.at)
        .slice(0, reg.maxPersist)
        .map((x) => x.k);
      const section: Record<string, DiskEntry> = {};
      for (const k of keys) {
        const p = reg.inst.peek(k);
        if (p && p.data !== undefined && Date.now() - p.at <= MAX_AGE_MS) {
          section[k] = { data: p.data, at: p.at };
        }
      }
      if (Object.keys(section).length) out[name] = section;
    }
    fs.mkdirSync(MIRROR_DIR, { recursive: true });
    const tmp = `${MIRROR_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out));
    const kb = Math.round(fs.statSync(tmp).size / 1024);
    fs.renameSync(tmp, MIRROR_FILE);
    logger.info({ file: MIRROR_FILE, kb }, "Catalog mirror: persisted");
  } catch (e) {
    logger.warn({ err: e }, "Catalog mirror: persist failed (non-fatal)");
  }
}

// ── sync worker ──────────────────────────────────────────────────────────────

let lastSyncAt = 0;

async function syncOnce(): Promise<void> {
  lastSyncAt = Date.now();
  let refreshed = 0;
  for (const [name, reg] of registry) {
    if (!reg.sync) continue;
    // default keys + the most recently used seen keys
    const seen = reg.inst.keys()
      .map((k) => ({ k, at: reg.inst.peek(k)?.at ?? 0 }))
      .sort((a, b) => b.at - a.at)
      .slice(0, reg.maxSyncKeys)
      .map((x) => x.k);
    const keys = [...new Set([...reg.defaultKeys, ...seen])];
    for (const key of keys) {
      try {
        // runAsBackground: every alQuery inside this refresh is tagged
        // background in the AniList token bucket — a USER page load is
        // granted contested tokens FIRST, so the sync pass can never stall
        // a cold /details or /episodes behind its own burst.
        await runAsBackground(() => reg.inst(key)); // failure inside mkSwr keeps the old entry
        refreshed++;
      } catch {
        // AniList hiccup — the stale entry keeps serving; next cycle retries.
      }
    }
  }
  logger.info({ refreshed, intervalMs: SYNC_MS }, "Catalog mirror: sync pass done");

  // Post-sync: warm the popular details/episodes pages (bounded to the top
  // trending cards; runAsBackground so user page loads always win contested
  // AniList tokens). mkSwr TTLs make steady-state passes cheap — only airing
  // entries actually re-fetch.
  if (popularWarmer) {
    try {
      await runAsBackground(popularWarmer);
      logger.info("Catalog mirror: popular pre-warm pass done");
    } catch {
      // AniList/j4a hiccup — whatever warmed stays warm; next pass retries.
    }
  }
}

let started = false;

export function startCatalogMirror(): void {
  if (started || DISABLED) return;
  started = true;

  // 1 — warm boot from disk BEFORE any user request can hit a cold store.
  loadMirror();

  // 2 — the sync worker. First pass ~3 s after boot (not in the listen
  //     callback's critical path), then every SYNC_MS. Timers are unref'd
  //     so they never keep the process alive on shutdown.
  const tick = async () => {
    try {
      await syncOnce();
      persistNow();
    } catch {
      /* the loop itself must never die */
    }
  };
  const boot = setTimeout(() => {
    void tick();
    const t = setInterval(() => void tick(), SYNC_MS);
    t.unref?.();
  }, 3000);
  boot.unref?.();

  // 3 — persist on graceful shutdown too (SIGTERM on Render redeploys).
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      try { persistNow(); } catch { /* best effort */ }
      // Let the default exit flow continue — Express handles the rest.
    });
  }
}

/** Inspection helper (health/diag routes). */
export function mirrorStats() {
  return {
    enabled: !DISABLED,
    file: MIRROR_FILE,
    syncIntervalMs: SYNC_MS,
    lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
    stores: [...registry.entries()].map(([name, r]) => ({
      name,
      entries: r.inst.keys().length,
      sync: r.sync,
    })),
  };
}
