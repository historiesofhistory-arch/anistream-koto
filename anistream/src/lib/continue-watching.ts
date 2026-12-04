import { useState, useEffect, useCallback } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// Continue Watching — localStorage based history (NO server storage)
//
// When a user clicks an episode on the watch page, we save:
//   - animeId, episodeId, episodeNumber
//   - anime title + poster URL (for display)
//   - timestamp (for sorting)
//
// All data lives in the browser's localStorage. No server calls, no account,
// no DB. If the user clears browser data, history is gone (intentional).
//
// The history is capped at 10 entries (user spec 2026-10-10): watching an
// 11th anime makes the OLDEST entry slide out — same sliding-window behavior
// the old 50 cap had, just tighter. If localStorage quota is exceeded, we
// progressively remove the OLDEST entries and retry until it fits.
// ─────────────────────────────────────────────────────────────────────────────

export interface ContinueWatchingEntry {
  animeId:        number;
  episodeId:      number;
  episodeNumber:  number;
  title:          string;
  posterUrl:      string;
  episodeThumb?:  string;   // 16:9 Kitsu episode still (tube-style row)
  progress?:      number;   // 0..1 playback position (for the red progress bar)
  watchedAt:      number;  // ms timestamp
  lang:           string;  // audio language: "sub" | "dub" | "hsub" | custom
  provider:       string;  // provider id: "core" | "vidstream" | "aninico" | etc.
}

const STORAGE_KEY = "anistream:continue-watching";
const MAX_ENTRIES = 10;

function readFromStorage(): ContinueWatchingEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ContinueWatchingEntry[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(e =>
      typeof e.animeId === "number" &&
      typeof e.episodeId === "number" &&
      typeof e.title === "string" &&
      typeof e.posterUrl === "string"
    ).map(e => ({
      animeId: e.animeId,
      episodeId: e.episodeId,
      episodeNumber: e.episodeNumber,
      title: e.title,
      posterUrl: e.posterUrl,
      episodeThumb: e.episodeThumb || undefined,
      progress: typeof e.progress === "number" ? Math.min(Math.max(e.progress, 0), 1) : undefined,
      watchedAt: e.watchedAt,
      // Backward compat: old entries without lang/provider get defaults
      lang: e.lang || "sub",
      provider: e.provider || "core",
    })).slice(0, MAX_ENTRIES); // trim on read — migrates old 50-entry stores to the 10 cap
  } catch {
    return [];
  }
}

function writeToStorage(entries: ContinueWatchingEntry[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    return true;
  } catch {
    // localStorage is full — progressively remove oldest entries and retry
    let trimmed = [...entries];
    while (trimmed.length > 1) {
      trimmed.pop(); // remove last (oldest) entry
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
        return true;
      } catch {
        // still full, keep trimming
      }
    }
    // Even 1 entry doesn't fit — clear everything
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {}
    return false;
  }
}

/**
 * Save an episode to continue watching history.
 * If the same anime already exists, update its episode + timestamp.
 * The list is sorted by most recently watched first.
 * If localStorage is full, oldest entries are removed to make room.
 *
 * @param entry - Must include animeId, episodeId, episodeNumber, title, posterUrl
 * @param lang  - Audio language the user was watching in (e.g., "sub", "dub", "hsub")
 * @param provider - Provider the user was watching on (e.g., "core", "vidstream")
 */
export function saveToContinueWatching(
  entry: Omit<ContinueWatchingEntry, "watchedAt" | "lang" | "provider">,
  lang: string = "sub",
  provider: string = "core",
) {
  const entries = readFromStorage();
  // Remove any existing entry for this anime (so we don't show duplicates)
  const filtered = entries.filter(e => e.animeId !== entry.animeId);
  // Prepend the new entry
  const newEntry: ContinueWatchingEntry = {
    ...entry,
    lang,
    provider,
    watchedAt: Date.now(),
  };
  let updated = [newEntry, ...filtered].slice(0, MAX_ENTRIES);

  // Try to write — if it fails (quota), writeToStorage handles trimming
  const success = writeToStorage(updated);
  if (!success) {
    // Last resort: try with just the new entry alone
    writeToStorage([newEntry]);
  }

  // Dispatch a custom event so other components (like the homepage) can
  // reactively update without re-reading localStorage on a timer.
  window.dispatchEvent(new CustomEvent("anistream:continue-watching-updated"));
}

/**
 * Get the stored entry for one anime (or null) — used by the watch page to
 * RESUME the exact audio language + provider the user last watched with
 * (user spec: "it should know that language and which server").
 * Reads localStorage synchronously; safe to call inside useState initializers.
 */
export function getContinueWatchingEntry(animeId: number): ContinueWatchingEntry | null {
  return readFromStorage().find(e => e.animeId === animeId) ?? null;
}

/**
 * React hook that returns the continue watching list, sorted by most recent.
 * Automatically updates when a new entry is saved (via custom event).
 */
export function useContinueWatching(): ContinueWatchingEntry[] {
  const [entries, setEntries] = useState<ContinueWatchingEntry[]>([]);

  useEffect(() => {
    // Initial read
    setEntries(readFromStorage());

    // Listen for updates from saveToContinueWatching
    const handler = () => setEntries(readFromStorage());
    window.addEventListener("anistream:continue-watching-updated", handler);
    // Also listen for storage events (other tabs)
    window.addEventListener("storage", (e) => {
      if (e.key === STORAGE_KEY) handler();
    });

    return () => {
      window.removeEventListener("anistream:continue-watching-updated", handler);
    };
  }, []);

  return entries;
}

/**
 * Update playback progress (0..1) on an existing entry WITHOUT re-sorting
 * the list or touching watchedAt — called every few seconds by the watch
 * page while the video plays. Silent no-op if the anime isn't stored.
 */
export function updateWatchProgress(animeId: number, fraction: number) {
  if (!Number.isFinite(fraction)) return;
  const entries = readFromStorage();
  const idx = entries.findIndex(e => e.animeId === animeId);
  if (idx === -1) return;
  entries[idx] = {
    ...entries[idx],
    progress: Math.min(Math.max(fraction, 0), 0.98), // never 100% — keep it resumable
  };
  writeToStorage(entries);
  // NOTE: no custom event — firing this every 5s would re-render the homepage
  // row constantly; progress bars refresh on next mount instead.
}

/**
 * Clear the entire continue watching history.
 */
export function clearContinueWatching() {
  writeToStorage([]);
  window.dispatchEvent(new CustomEvent("anistream:continue-watching-updated"));
}

/**
 * Remove a single anime from continue watching.
 */
export function removeFromContinueWatching(animeId: number) {
  const entries = readFromStorage();
  const updated = entries.filter(e => e.animeId !== animeId);
  writeToStorage(updated);
  window.dispatchEvent(new CustomEvent("anistream:continue-watching-updated"));
}
