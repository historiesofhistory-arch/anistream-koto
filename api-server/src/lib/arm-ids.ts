// ─────────────────────────────────────────────────────────────────────────────
// arm-ids — AniList-free ID translation via ARM (relations.yuna.moe)
// ─────────────────────────────────────────────────────────────────────────────
//
// WHY THIS EXISTS (2026-11-02, "details never load" fix):
// The MAL fallback layer used to translate anilist_id ↔ mal_id by querying
// AniList itself (Media.idMal). That fails EXACTLY when the fallback is
// needed — AniList degraded to 30 req/min (x-ratelimit-limit: 30, measured)
// returns 429s — and the old code then negative-cached "no mapping" for a
// full hour, poisoning the fallback even after AniList recovered.
//
// ARM (Anime Relations Mapping) is a tiny static mapping service that knows
// anilist ↔ myanimelist ↔ kitsu ↔ anidb IDs, needs no auth, and answers in
// ~260 ms. ID mappings NEVER change, so every result is cached forever.
//
// Politeness: min 90 ms between request starts, max 5 concurrent, 4 s
// timeout. Definitive "no mapping" (404 / empty) is cached as null;
// transport errors are NOT cached so the next call retries.

const ARM_URL = "https://relations.yuna.moe/api/ids";
const UA      = "Mozilla/5.0 (compatible; AniStream/1.0)";

export interface ArmIds {
  anilist?:    number | null;
  myanimelist?: number | null;
  kitsu?:      number | null;
  anidb?:      number | null;
}

export type ArmSource = "anilist" | "myanimelist" | "kitsu" | "anidb";

// Permanent cache: `${source}:${id}` → ids (null = definitively unmapped)
const cache   = new Map<string, ArmIds | null>();
const inflight = new Map<string, Promise<ArmIds | null>>();

// Start-gate: serialize request starts with a min gap + concurrency cap.
const GAP_MS  = 90;
const MAX_CONC = 5;
let lastStart = 0;
let active    = 0;
const queue: Array<() => void> = [];

function pump(): void {
  while (active < MAX_CONC && queue.length > 0) {
    const now  = Date.now();
    const wait = lastStart + GAP_MS - now;
    if (wait > 0) {
      setTimeout(pump, wait);
      return;
    }
    lastStart = Date.now();
    active++;
    queue.shift()!();
  }
}

function acquire(): Promise<void> {
  return new Promise<void>((resolve) => {
    queue.push(resolve);
    pump();
  });
}

function release(): void {
  active--;
  pump();
}

/** Look up the cross-database ID mapping for one anime.
 *  Returns null when there is definitely no mapping (cached) OR when ARM was
 *  unreachable (not cached — retried next call). */
export function armIds(source: ArmSource, id: number): Promise<ArmIds | null> {
  if (!Number.isFinite(id) || id <= 0) return Promise.resolve(null);
  const key = `${source}:${id}`;
  if (cache.has(key)) return Promise.resolve(cache.get(key) ?? null);
  const ex = inflight.get(key);
  if (ex) return ex;

  const p = (async (): Promise<ArmIds | null> => {
    await acquire();
    try {
      const r = await fetch(`${ARM_URL}?source=${source}&id=${id}`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal:  AbortSignal.timeout(4_000),
      });
      if (r.status === 404) {
        cache.set(key, null); // definitive: no mapping for this id
        return null;
      }
      if (!r.ok) return null; // 5xx / weird — do NOT cache, retry later
      const d = (await r.json()) as ArmIds | null;
      if (!d || typeof d !== "object"
        || (d.anilist == null && d.myanimelist == null && d.kitsu == null && d.anidb == null)) {
        cache.set(key, null); // definitive empty payload
        return null;
      }
      cache.set(key, d);
      return d;
    } catch {
      return null; // timeout / network — do NOT cache
    } finally {
      inflight.delete(key);
      release();
    }
  })();

  inflight.set(key, p);
  return p;
}

// ── convenience translators (share the same cache entry per anime) ──────────

export async function armAnilistToMal(anilistId: number): Promise<number | null> {
  const d = await armIds("anilist", anilistId);
  return d?.myanimelist ?? null;
}

export async function armMalToAnilist(malId: number): Promise<number | null> {
  const d = await armIds("myanimelist", malId);
  return d?.anilist ?? null;
}

export async function armAnilistToKitsu(anilistId: number): Promise<number | null> {
  const d = await armIds("anilist", anilistId);
  return d?.kitsu ?? null;
}

export async function armKitsuToAnilist(kitsuId: number): Promise<number | null> {
  const d = await armIds("kitsu", kitsuId);
  return d?.anilist ?? null;
}

/** Inspection helper for health/diag routes. */
export function armStats() {
  return {
    cachedMappings: cache.size,
    inflight: inflight.size,
    active,
    queued: queue.length,
  };
}
