import { useEffect, useState, useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

// ─────────────────────────────────────────────────────────────────────────────
// AniList integration — OAuth token (via our api-server relay) + GraphQL client.
//
// FLOW (authorization-code grant, secret stays server-side):
//   connectAniList() → full page nav to /api/auth/anilist/start
//     → anilist.co login → "Authorization Request" → Authorize
//     → api-server exchanges the code → 302 /auth/anilist/callback#access_token=…
//     → AniListCallback route (App.tsx) parses the fragment and stores it here.
//
// All list reads/writes go straight from the browser to graphql.anilist.co
// with the Bearer token (same architecture j4a uses). Rate limit 90/min —
// react-query staleTime keeps us far below it.
//
// Storage: localStorage "anistream:anilist" = { token, expiresAt, user }.
// Logout = delete the entry (AniList tokens cannot be revoked remotely).
// ─────────────────────────────────────────────────────────────────────────────

export interface AniListUser {
  id: number;
  name: string;
  avatar: string | null;
  scoreFormat: ScoreFormat;
  animeCount?: number;
  episodesWatched?: number;
}

export type ScoreFormat = "POINT_100" | "POINT_10_DECIMAL" | "POINT_10" | "POINT_5" | "POINT_3";

export interface AniListEntry {
  id: number;
  status: AniListStatus;
  score10: number;      // normalized to 0..10 for the UI
  progress: number;
  repeat: number;
  startedAt: FuzzyDate | null;
  completedAt: FuzzyDate | null;
  updatedAt: number;
}

export type AniListStatus = "CURRENT" | "PLANNING" | "COMPLETED" | "DROPPED" | "PAUSED" | "REPEATING";

export interface FuzzyDate { year: number; month: number; day: number }

export const STATUS_OPTIONS: { value: AniListStatus; label: string }[] = [
  { value: "CURRENT",    label: "Watching" },
  { value: "COMPLETED",  label: "Completed" },
  { value: "PLANNING",   label: "Plan to Watch" },
  { value: "PAUSED",     label: "Paused" },
  { value: "DROPPED",    label: "Dropped" },
  { value: "REPEATING",  label: "Rewatching" },
];

export function statusLabel(s: AniListStatus): string {
  return STATUS_OPTIONS.find(o => o.value === s)?.label ?? s;
}

// ── Storage ─────────────────────────────────────────────────────────────────

const STORE_KEY = "anistream:anilist";
const RETURN_KEY = "anistream:anilist:returnTo";
const EVT = "anistream:anilist-updated";

interface AniListStore {
  token: string;
  expiresAt: number;
  user: AniListUser | null;
}

function readStore(): AniListStore | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as AniListStore;
    if (typeof s.token !== "string" || !s.token) return null;
    if (s.expiresAt && Date.now() > s.expiresAt) return null; // expired
    return s;
  } catch { return null; }
}

function writeStore(s: AniListStore | null) {
  try {
    if (s) localStorage.setItem(STORE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STORE_KEY);
  } catch { /* private mode — best effort */ }
  window.dispatchEvent(new CustomEvent(EVT));
}

export function getAniListToken(): string | null {
  return readStore()?.token ?? null;
}

export function getAniListUser(): AniListUser | null {
  return readStore()?.user ?? null;
}

/**
 * Kick off the sign-in flow.
 *
 * Two flows, picked automatically by host:
 *   • fcapp.run gateways reject plain browser navigations (the AniList OAuth
 *     callback redirect can never reach the server), so there we use
 *     AniList's official PIN flow: the site opens AniList's authorization
 *     page, the user authorizes, AniList displays a PIN, and the user
 *     pastes it into the dialog this call opens.
 *   • Every normal deployment (Render, Docker, any plain domain) uses the
 *     standard redirect flow — full-page navigation to /api/auth/anilist/
 *     start, AniList redirects back to /api/auth/anilist/callback, the
 *     server exchanges the code and lands the user on the callback page.
 *     This is the same one-tap Authorize experience just4anime has.
 */
export const ANILIST_PIN_EVENT = "anistream:anilist-pin-flow";

function gatewayBlocksRedirects(): boolean {
  try {
    return /(^|\.)fcapp\.run$/i.test(location.hostname);
  } catch {
    return false;
  }
}

export function connectAniList(returnTo?: string) {
  try {
    sessionStorage.setItem(RETURN_KEY, returnTo || "/");
  } catch { /* ignore */ }
  if (gatewayBlocksRedirects()) {
    window.dispatchEvent(new CustomEvent(ANILIST_PIN_EVENT));
  } else {
    window.location.href = "/api/auth/anilist/start";
  }
}

/**
 * Exchange a PIN the user copied from AniList's authorization page for a
 * stored access token, then resolve the Viewer profile.
 * Throws on failure with a friendly message the dialog can show.
 */
export async function submitAniListPin(pin: string): Promise<AniListUser | null> {
  const r = await fetch("/api/auth/anilist/pin", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ pin }),
  });
  if (!r.ok) {
    let code = "network_error";
    try { code = ((await r.json()) as { error?: string }).error || code; } catch { /* ignore */ }
    throw new Error(
      code === "bad_pin"
        ? "That PIN doesn't look right — copy the whole code AniList showed you."
        : code === "not_configured"
          ? "AniList sign-in isn't configured on this server."
          : code === "exchange_failed"
            ? "AniList rejected that PIN. It may be expired or already used — generate a new one and try again."
            : "Couldn't reach the server. Check your connection and retry.",
    );
  }
  const data = (await r.json()) as { access_token: string; expires_in?: number };
  const expiresIn = Number.isFinite(data.expires_in) ? Number(data.expires_in) : 31536000;
  writeStore({ token: data.access_token, expiresAt: Date.now() + expiresIn * 1000, user: null });
  try {
    return await fetchAndStoreViewer();
  } catch {
    // Token is stored; profile will load on the next query.
    return null;
  }
}

export function disconnectAniList() {
  writeStore(null);
}

/** Consume the OAuth returnTo path saved before redirecting away. */
export function popAniListReturnTo(): string {
  try {
    const p = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    // Only internal paths — never bounce somewhere external.
    if (p && p.startsWith("/") && !p.startsWith("//")) return p;
  } catch { /* ignore */ }
  return "/settings";
}

/**
 * Parse the OAuth fragment handed back by the api-server relay
 * (#access_token=…&expires_in=… or #error=…) and store the token.
 * Called once by the /auth/anilist/callback route component.
 */
export function readTokenFromFragment(): { ok: true } | { ok: false; error: string } {
  const hash = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  const params = new URLSearchParams(hash);
  const token = params.get("access_token");
  if (token) {
    const expiresIn = Number(params.get("expires_in")) || 31536000;
    writeStore({ token, expiresAt: Date.now() + expiresIn * 1000, user: null });
    return { ok: true };
  }
  return { ok: false, error: params.get("error") || "unknown" };
}

// ── GraphQL client ──────────────────────────────────────────────────────────

const GRAPHQL = "https://graphql.anilist.co";

async function anilistFetch<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const token = getAniListToken();
  if (!token) throw new Error("not_connected");
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) {
    // Token revoked / expired early — drop it so the UI returns to the
    // signed-out state instead of erroring on every call.
    disconnectAniList();
    throw new Error("anilist_unauthorized");
  }
  const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (json.errors?.length) throw new Error(json.errors[0]?.message || "anilist_error");
  return json.data as T;
}

// ── Queries & mutations (AniList GraphQL) ───────────────────────────────────

const VIEWER_QUERY = /* GraphQL */ `
  query { Viewer {
    id name
    avatar { large }
    mediaListOptions { scoreFormat }
    statistics { anime { count episodesWatched } }
  } }`;

const ENTRY_QUERY = /* GraphQL */ `
  query ($userId: Int, $mediaId: Int) {
    MediaList(userId: $userId, mediaId: $mediaId, type: ANIME) {
      id status score(format: POINT_10) progress repeat updatedAt
      startedAt { year month day }
      completedAt { year month day }
    }
  }`;

const SAVE_MUTATION = /* GraphQL */ `
  mutation ($mediaId: Int, $status: MediaListStatus, $score: Float, $progress: Int,
            $repeat: Int, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput) {
    SaveMediaListEntry (mediaId: $mediaId, status: $status, score: $score, progress: $progress,
                        repeat: $repeat, startedAt: $startedAt, completedAt: $completedAt) {
      id status score(format: POINT_10) progress repeat updatedAt
      startedAt { year month day }
      completedAt { year month day }
    }
  }`;

const DELETE_MUTATION = /* GraphQL */ `
  mutation ($id: Int) { DeleteMediaListEntry (id: $id) { deleted } }`;

const COLLECTION_QUERY = /* GraphQL */ `
  query ($userId: Int, $statusIn: [MediaListStatus]) {
    MediaListCollection (userId: $userId, type: ANIME, status_in: $statusIn,
                         sort: UPDATED_AT_DESC, perChunk: 40, chunk: 1) {
      lists {
        name status
        entries {
          id status progress score(format: POINT_10) updatedAt
          media {
            id
            title { romaji english native userPreferred }
            coverImage { extraLarge large color }
            format status episodes averageScore
            nextAiringEpisode { episode airingAt }
          }
        }
      }
    }
  }`;

// ── Score format conversion (UI always 0..10, AniList stores raw) ───────────

export function scoreToRaw(ui: number, format: ScoreFormat): number {
  switch (format) {
    case "POINT_100":       return Math.round(ui * 10);
    case "POINT_5":         return Math.round(ui / 2);
    case "POINT_3":         return ui >= 8 ? 3 : ui >= 5 ? 2 : ui > 0 ? 1 : 0;
    default:                return ui; // POINT_10 / POINT_10_DECIMAL
  }
}

// ── Viewer bootstrap (called by the OAuth callback route) ───────────────────

export async function fetchAndStoreViewer(): Promise<AniListUser | null> {
  const data = await anilistFetch<{
    Viewer: {
      id: number; name: string;
      avatar: { large: string | null } | null;
      mediaListOptions: { scoreFormat: string } | null;
      statistics: { anime: { count: number; episodesWatched: number } | null } | null;
    };
  }>(VIEWER_QUERY);

  const v = data?.Viewer;
  if (!v?.id) throw new Error("viewer_missing");

  const user: AniListUser = {
    id: v.id,
    name: v.name,
    avatar: v.avatar?.large ?? null,
    scoreFormat: (v.mediaListOptions?.scoreFormat as ScoreFormat) || "POINT_10",
    animeCount: v.statistics?.anime?.count ?? undefined,
    episodesWatched: v.statistics?.anime?.episodesWatched ?? undefined,
  };

  const s = readStore();
  if (s) writeStore({ ...s, user });
  return user;
}

// ── Delete lag suppression ──────────────────────────────────────────────────
// AniList's GraphQL reads can lag behind DeleteMediaListEntry for several
// seconds (eventual consistency on their side). Without this, the UI
// refetches right after a successful delete, gets the STALE entry back and
// flips to "Watching" again — the "I removed it but it still shows" bug.
// For 2 minutes after a successful delete, entry + collection reads for
// that media suppress the lagged server data. Re-adding (save) clears it.
const recentlyDeleted = new Map<number, number>();
const DELETE_SUPPRESSION_MS = 120_000;

function wasRecentlyDeleted(mediaId: number): boolean {
  const until = recentlyDeleted.get(mediaId);
  if (until == null) return false;
  if (Date.now() > until) {
    recentlyDeleted.delete(mediaId);
    return false;
  }
  return true;
}

// ── Entry read / write ──────────────────────────────────────────────────────

async function fetchEntry(mediaId: number): Promise<AniListEntry | null> {
  const user = getAniListUser();
  const token = getAniListToken();
  if (!token) return null;
  // userId needed for the lookup — if we don't have it yet (fresh token,
  // Viewer not bootstrapped), fetch it first.
  let userId = user?.id;
  if (!userId) {
    await fetchAndStoreViewer();
    userId = getAniListUser()?.id;
  }
  if (!userId) return null;

  const data = await anilistFetch<{
    MediaList: {
      id: number; status: string; score: number; progress: number; repeat: number; updatedAt: number;
      startedAt: FuzzyDate | null; completedAt: FuzzyDate | null;
    } | null;
  }>(ENTRY_QUERY, { userId, mediaId });

  const m = data?.MediaList;
  // Suppress AniList's read-after-delete lag: if WE deleted this entry
  // recently, the server copy is stale — report "not in list" until the
  // suppression window expires or the user re-adds it.
  if (m && wasRecentlyDeleted(mediaId)) return null;
  if (!m) return null;
  return {
    id: m.id,
    status: m.status as AniListStatus,
    score10: m.score ?? 0,
    progress: m.progress ?? 0,
    repeat: m.repeat ?? 0,
    startedAt: m.startedAt ?? null,
    completedAt: m.completedAt ?? null,
    updatedAt: m.updatedAt ?? 0,
  };
}

export interface SaveEntryInput {
  mediaId: number;
  status: AniListStatus;
  score10?: number;             // 0..10 UI score
  progress?: number;
  repeat?: number;
  startedAt?: FuzzyDate | null;
  completedAt?: FuzzyDate | null;
}

export async function saveAniListEntry(input: SaveEntryInput): Promise<AniListEntry> {
  const user = getAniListUser();
  const score = input.score10 != null && input.score10 > 0
    ? scoreToRaw(input.score10, user?.scoreFormat ?? "POINT_10")
    : 0;

  // A save over a recently-deleted entry = the user re-added it; stop
  // suppressing server reads for this media again.
  recentlyDeleted.delete(input.mediaId);

  const data = await anilistFetch<{
    SaveMediaListEntry: {
      id: number; status: string; score: number; progress: number; repeat: number; updatedAt: number;
      startedAt: FuzzyDate | null; completedAt: FuzzyDate | null;
    };
  }>(SAVE_MUTATION, {
    mediaId: input.mediaId,
    status: input.status,
    score,
    progress: input.progress ?? 0,
    repeat: input.repeat ?? 0,
    startedAt: input.startedAt ?? null,
    completedAt: input.completedAt ?? null,
  });

  const m = data.SaveMediaListEntry;
  return {
    id: m.id,
    status: m.status as AniListStatus,
    score10: m.score ?? 0,
    progress: m.progress ?? 0,
    repeat: m.repeat ?? 0,
    startedAt: m.startedAt ?? null,
    completedAt: m.completedAt ?? null,
    updatedAt: m.updatedAt ?? 0,
  };
}

/**
 * Delete a list entry. Pass the mediaId as well — it arms the read-lag
 * suppression (see `recentlyDeleted` above) so the UI immediately and
 * durably reflects the removal even while AniList's reads still return
 * the stale entry.
 */
export async function deleteAniListEntry(entryId: number, mediaId?: number): Promise<boolean> {
  const data = await anilistFetch<{ DeleteMediaListEntry: { deleted: boolean } }>(
    DELETE_MUTATION, { id: entryId },
  );
  const deleted = !!data?.DeleteMediaListEntry?.deleted;
  if (deleted && mediaId != null) {
    recentlyDeleted.set(mediaId, Date.now() + DELETE_SUPPRESSION_MS);
  }
  return deleted;
}

// ── Watch-page auto progress sync (forward-only, once per episode) ──────────
//
// Module-level guards: one in-flight promise per anime + a last-synced map,
// so the 5s progress poller and onEnded can both call this cheaply.

const syncInFlight = new Map<number, Promise<{ synced: boolean; reason?: string }>>();
const lastSynced = new Map<number, number>();

export async function syncAniListProgress(
  mediaId: number,
  episode: number,
  totalEpisodes: number | null,
): Promise<{ synced: boolean; reason?: string }> {
  if (!getAniListToken()) return { synced: false, reason: "not_connected" };

  // Skip if we already synced THIS episode (or higher) this session.
  const last = lastSynced.get(mediaId) ?? 0;
  if (episode <= last) return { synced: false, reason: "already_synced" };

  const existing = syncInFlight.get(mediaId);
  if (existing) return existing;

  const p = (async () => {
    try {
      const entry = await fetchEntry(mediaId);

      // Respect the user's list: never move progress backwards, never
      // disturb COMPLETED / DROPPED entries via auto-sync (manual edits in
      // the Add-to-List modal still can).
      if (entry && entry.progress >= episode) {
        lastSynced.set(mediaId, entry.progress);
        return { synced: false, reason: "behind_local" };
      }
      if (entry && (entry.status === "COMPLETED" || entry.status === "DROPPED")) {
        lastSynced.set(mediaId, episode);
        return { synced: false, reason: "locked_status" };
      }

      const finishing = totalEpisodes != null && totalEpisodes > 0 && episode >= totalEpisodes;
      const saved = await saveAniListEntry({
        mediaId,
        status: entry
          ? entry.status                       // keep PAUSED/CURRENT/etc.
          : finishing
            ? "COMPLETED"
            : "CURRENT",                       // new entry → Watching
        progress: episode,
        // First watch reaching the finale completes the entry (j4a behavior).
        ...(finishing && (!entry || entry.status !== "REPEATING")
          ? { completedAt: todayFuzzy() }
          : {}),
      });
      lastSynced.set(mediaId, episode);
      // Refresh react-query caches for this media.
      window.dispatchEvent(new CustomEvent("anistream:anilist-entry-saved", {
        detail: { mediaId, entry: saved },
      }));
      return { synced: true };
    } catch {
      return { synced: false, reason: "error" };
    } finally {
      syncInFlight.delete(mediaId);
    }
  })();

  syncInFlight.set(mediaId, p);
  return p;
}

export function todayFuzzy(): FuzzyDate {
  const d = new Date();
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
}

// ── React hooks ─────────────────────────────────────────────────────────────

/** Signed-in state + user profile; reacts to connect/disconnect events. */
export function useAniList(): { connected: boolean; user: AniListUser | null } {
  const [store, setStore] = useState<AniListStore | null>(() => readStore());
  useEffect(() => {
    const h = () => setStore(readStore());
    window.addEventListener(EVT, h);
    // storage events from other tabs
    const s = (e: StorageEvent) => { if (e.key === STORE_KEY) h(); };
    window.addEventListener("storage", s);
    return () => { window.removeEventListener(EVT, h); window.removeEventListener("storage", s); };
  }, []);
  return { connected: !!store?.token, user: store?.user ?? null };
}

/** The signed-in user's list entry for one anime (null = not in list). */
export function useAniListEntry(mediaId: number | null) {
  const { connected, user } = useAniList();
  const [savedTick, setSavedTick] = useState(0);
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d?.mediaId === mediaId) setSavedTick(t => t + 1);
    };
    window.addEventListener("anistream:anilist-entry-saved", h);
    return () => window.removeEventListener("anistream:anilist-entry-saved", h);
  }, [mediaId]);

  return useQuery<AniListEntry | null>({
    queryKey: ["anilist-entry", user?.id, mediaId, savedTick],
    queryFn: () => fetchEntry(mediaId!),
    enabled: connected && !!user?.id && mediaId != null,
    staleTime: 60_000,
    retry: 1,
  });
}

export interface AniListCollectionItem {
  entryId: number;
  status: AniListStatus;
  progress: number;
  score10: number;
  updatedAt: number;
  media: {
    id: number;
    title: string;
    romaji: string | null;
    posterUrl: string;
    color: string | null;
    format: string | null;
    status: string | null;
    episodes: number | null;
    averageScore: number | null;
    nextAiringEpisode: number | null;
  };
}

/** The signed-in user's active list (Watching + Rewatching) — home page row. */
export function useAniListCollection(statusIn: AniListStatus[] = ["CURRENT", "REPEATING"]) {
  const { connected, user } = useAniList();
  const queryClient = useQueryClient();
  const [savedTick, setSavedTick] = useState(0);
  useEffect(() => {
    const h = () => setSavedTick(t => t + 1);
    window.addEventListener("anistream:anilist-entry-saved", h);
    return () => window.removeEventListener("anistream:anilist-entry-saved", h);
  }, []);

  const q = useQuery<AniListCollectionItem[]>({
    queryKey: ["anilist-collection", user?.id, statusIn, savedTick],
    queryFn: async () => {
      const data = await anilistFetch<{
        MediaListCollection: {
          lists: {
            entries: {
              id: number; status: string; progress: number; score: number; updatedAt: number;
              media: {
                id: number;
                title: { romaji: string | null; english: string | null; native: string | null; userPreferred: string | null };
                coverImage: { large: string | null; color: string | null } | null;
                format: string | null; status: string | null; episodes: number | null;
                averageScore: number | null;
                nextAiringEpisode: { episode: number } | null;
              };
            }[];
          }[];
        };
      }>(COLLECTION_QUERY, { userId: user!.id, statusIn });

      const out: AniListCollectionItem[] = [];
      for (const list of data?.MediaListCollection?.lists ?? []) {
        for (const e of list.entries ?? []) {
          // Read-lag suppression: entries we deleted <2 min ago can still
          // come back from AniList's collection cache — drop them.
          if (wasRecentlyDeleted(e.media.id)) continue;
          out.push({
            entryId: e.id,
            status: e.status as AniListStatus,
            progress: e.progress ?? 0,
            score10: e.score ?? 0,
            updatedAt: e.updatedAt ?? 0,
            media: {
              id: e.media.id,
              title: e.media.title.english || e.media.title.userPreferred || e.media.title.romaji || `Anime #${e.media.id}`,
              romaji: e.media.title.romaji,
              posterUrl: e.media.coverImage?.large ?? "",
              color: e.media.coverImage?.color ?? null,
              format: e.media.format,
              status: e.media.status,
              episodes: e.media.episodes,
              averageScore: e.media.averageScore,
              nextAiringEpisode: e.media.nextAiringEpisode?.episode ?? null,
            },
          });
        }
      }
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    enabled: connected && !!user?.id,
    staleTime: 5 * 60_000,
    retry: 1,
  });

  // Allow the watch page to force a refresh after auto-sync.
  useEffect(() => {
    if (!savedTick) return;
    queryClient.invalidateQueries({ queryKey: ["anilist-entry"] });
  }, [savedTick, queryClient]);

  return q;
}

/** Invalidate entry+collection caches (used after manual saves in the modal). */
export function useInvalidateAniList() {
  const queryClient = useQueryClient();
  return useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["anilist-entry"] });
    queryClient.invalidateQueries({ queryKey: ["anilist-collection"] });
  }, [queryClient]);
}
