import { useState, useEffect } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// Favorites — localStorage based (NO server storage), mirroring the
// continue-watching pattern.
//
// Saved from the details-page "⋯ → Add to Favorites" menu item; shown in
// the home page "My Favorites" section. Sign-in sync (AniList/MAL) is a
// planned feature — see docs/signin-plan.md — until then everything is
// device-local, exactly like just4anime's local favorites.
// ─────────────────────────────────────────────────────────────────────────────

export interface FavoriteEntry {
  animeId:   number;
  title:     string;
  posterUrl: string;
  color?:    string | null;  // the anime's own AniList cover color (card glow)
  addedAt:   number;         // ms timestamp — newest first
}

const STORAGE_KEY = "anistream:favorites";
const MAX_ENTRIES = 100;

const EVT = "anistream:favorites-updated";

function readFromStorage(): FavoriteEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as FavoriteEntry[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(e =>
      typeof e.animeId === "number" &&
      typeof e.title === "string" &&
      typeof e.posterUrl === "string"
    ).map(e => ({
      animeId: e.animeId,
      title: e.title,
      posterUrl: e.posterUrl,
      color: e.color ?? null,
      addedAt: e.addedAt || Date.now(),
    }));
  } catch {
    return [];
  }
}

function writeToStorage(entries: FavoriteEntry[]) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(entries)); }
  catch { /* private mode / quota — best effort */ }
  window.dispatchEvent(new CustomEvent(EVT));
}

/** True when the anime is already favorited (synchronous read). */
export function isFavorite(animeId: number): boolean {
  return readFromStorage().some(e => e.animeId === animeId);
}

/**
 * Toggle a favorite. Returns the NEW state (true = now favorited).
 * Fires the update event so mounted lists (home page) refresh instantly.
 */
export function toggleFavorite(entry: Omit<FavoriteEntry, "addedAt">): boolean {
  const entries = readFromStorage();
  const exists = entries.some(e => e.animeId === entry.animeId);
  let next: FavoriteEntry[];
  if (exists) {
    next = entries.filter(e => e.animeId !== entry.animeId);
  } else {
    next = [{ ...entry, addedAt: Date.now() }, ...entries].slice(0, MAX_ENTRIES);
  }
  writeToStorage(next);
  return !exists;
}

/** React hook — the favorites list, newest first. Reacts to changes live. */
export function useFavorites(): FavoriteEntry[] {
  const [entries, setEntries] = useState<FavoriteEntry[]>([]);

  useEffect(() => {
    const handler = () => setEntries(readFromStorage());
    handler();
    window.addEventListener(EVT, handler);
    // Other tabs
    const onStorage = (e: StorageEvent) => { if (e.key === STORAGE_KEY) handler(); };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(EVT, handler);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return entries;
}

/** React hook — live "is this anime favorited" flag. */
export function useIsFavorite(animeId: number | null): boolean {
  const [fav, setFav] = useState(false);
  useEffect(() => {
    const handler = () => setFav(animeId != null && readFromStorage().some(e => e.animeId === animeId));
    handler();
    window.addEventListener(EVT, handler);
    return () => window.removeEventListener(EVT, handler);
  }, [animeId]);
  return fav;
}

/** Clear all favorites (settings page). */
export function clearFavorites() {
  writeToStorage([]);
}
