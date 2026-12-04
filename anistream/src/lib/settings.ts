import { useEffect, useState, useCallback } from "react";

/* ────────────────────────────────────────────────────────────────────────────
   Settings — user preferences, persisted in localStorage under
   "anistream.settings" and applied to <html> as data-attributes:

     data-theme   = "dark" | "light" | "system" → resolved live
                    ("system" follows prefers-color-scheme; .light class
                    flips the token set)
     data-accent  = red|amber|emerald|sky|violet → [data-accent=…]
                    overrides --primary/--ring

   Behavioural preferences (player, navigation, display) are read by the
   watch page, cards and home page on mount — no cross-component sync
   needed since settings and those pages are never mounted at the same
   time (different routes).

   The old "classic" (black & white) accent was REMOVED — saved "classic"
   values migrate to "red". Older saved objects that only carry
   {theme, accent} merge cleanly with the new defaults.

   index.html runs an inline FOUC guard that mirrors this logic BEFORE
   first paint — keep the two in sync when changing keys.
   ──────────────────────────────────────────────────────────────────────────── */

export type ThemeMode = "dark" | "light" | "system";
export type AccentColor =
  | "red" | "amber" | "emerald" | "sky" | "violet";
export type ServerId = "core" | "hd" | "salt" | "vidstream" | "reanime";
export type TitleLanguage = "english" | "romaji" | "japanese";
export type EpisodeLayout = "list" | "minimal" | "grid";
export type CardClickAction = "info" | "watch";

export interface Settings {
  /* Appearance */
  theme: ThemeMode;
  accent: AccentColor;
  /* Media / player */
  autoSkipIntro: boolean;        // auto-seek past OP/ED segments
  autoPlay: boolean;             // start playback as soon as the stream loads
  autoNextEpisode: boolean;      // roll into the next episode on "ended"
  defaultServer: ServerId;       // provider used on first load
  playbackSpeed: number;         // 0.5 .. 2
  /* Language + layout */
  titleLanguage: TitleLanguage;  // preferred title display (details/watch)
  episodeLayout: EpisodeLayout;  // watch-page episode sidebar style
  /* Navigation + display */
  cardClickAction: CardClickAction; // anime cards → info page or watch page
  showContinueWatching: boolean;   // home page Continue Watching row
  /* AniList sync */
  anilistSync: boolean;            // master: allow list sync to AniList
  anilistAutoSync: boolean;        // auto-update progress on meaningful watch
}

const KEY = "anistream.settings";

export const ACCENTS: { key: AccentColor; label: string; swatch: string; ring: string }[] = [
  { key: "red",      label: "Red",     swatch: "#cf3030", ring: "#cf3030" },
  { key: "amber",    label: "Amber",   swatch: "#f5a623", ring: "#f5a623" },
  { key: "emerald",  label: "Emerald", swatch: "#10b981", ring: "#10b981" },
  { key: "sky",      label: "Sky",     swatch: "#38bdf8", ring: "#38bdf8" },
  { key: "violet",   label: "Violet",  swatch: "#8b5cf6", ring: "#8b5cf6" },
];

// Server list — four-letter FRUIT names (user spec).
//   Kiwi = Megaplay default (★ recommended)
//   Lime = AnimeDekho — the HINDI dub server (+ up to 10 more real tracks)
//   Plum = Megaplay VidStream page
//   Date = ReAnime (flixcloud, ad-free direct embed)
export const SERVERS: { id: ServerId; label: string; hint: string }[] = [
  { id: "core",      label: "Kiwi ★",  hint: "SUB / DUB" },
  { id: "hd",        label: "Lime",    hint: "HINDI + MULTI-LANGUAGE" },
  { id: "salt",      label: "Salt",    hint: "SUB / DUB / HARDSUB — BIG CATALOG" },
  { id: "vidstream", label: "Plum",    hint: "SUB / DUB" },
  { id: "reanime",   label: "Date",    hint: "SUB / DUB (when available)" },
];

export const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  accent: "red",
  autoSkipIntro: false,
  autoPlay: true,
  autoNextEpisode: false,
  defaultServer: "core",
  playbackSpeed: 1,
  titleLanguage: "english",
  episodeLayout: "list",
  cardClickAction: "info",
  showContinueWatching: true,
  anilistSync: true,
  anilistAutoSync: true,
};

// ── Theme resolution (supports "system") ────────────────────────────────────

function systemPrefersLight(): boolean {
  return typeof window !== "undefined"
    && window.matchMedia("(prefers-color-scheme: light)").matches;
}

export function resolveTheme(theme: ThemeMode): "dark" | "light" {
  if (theme === "system") return systemPrefersLight() ? "light" : "dark";
  return theme;
}

// Keep the OS-level listener registered so "system" reacts live while the
// app is open. Registered once, on first applySettings() call.
let systemListenerBound = false;
function ensureSystemListener(getTheme: () => ThemeMode) {
  if (systemListenerBound || typeof window === "undefined") return;
  systemListenerBound = true;
  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (getTheme() === "system") applySettings(loadSettings());
  });
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<Settings>;
    // Saved "classic" (the removed B&W accent) migrates to the red default.
    // Cast to string — old localStorage may still hold the retired value.
    const saved = parsed.accent as string | undefined;
    const accent = saved === "classic" ? "red" : saved;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      theme: (["dark", "light", "system"] as const).includes(parsed.theme as ThemeMode)
        ? (parsed.theme as ThemeMode)
        : "dark",
      accent: ACCENTS.some(a => a.key === accent)
        ? (accent as AccentColor)
        : "red",
      // Sanitize a retired server id (e.g. old localStorage holding "vw",
      // the removed Pear/VidWish server) back to the recommended default.
      defaultServer: SERVERS.some(s => s.id === parsed.defaultServer)
        ? parsed.defaultServer!
        : "core",
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

let currentTheme: ThemeMode = DEFAULT_SETTINGS.theme;

export function applySettings(s: Settings) {
  currentTheme = s.theme;
  const root = document.documentElement;
  const resolved = resolveTheme(s.theme);
  root.dataset.theme = resolved;
  root.dataset.accent = s.accent;
  root.classList.toggle("light", resolved === "light");
  // Keep the browser chrome (address bar tint) in sync
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", resolved === "light" ? "#ffffff" : "#000000");
  ensureSystemListener(() => currentTheme);
}

export function saveSettings(s: Settings) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ }
  applySettings(s);
}

/** React hook — reads synchronously (lazy init, no load-order flash),
    applies on mount, and exposes an updater. */
export function useSettings() {
  const [settings, setSettings] = useState<Settings>(() =>
    typeof window === "undefined" ? { ...DEFAULT_SETTINGS } : loadSettings()
  );

  useEffect(() => {
    applySettings(settings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings(prev => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const reset = useCallback(() => {
    setSettings(() => {
      saveSettings({ ...DEFAULT_SETTINGS });
      return { ...DEFAULT_SETTINGS };
    });
  }, []);

  return { settings, update, reset };
}
