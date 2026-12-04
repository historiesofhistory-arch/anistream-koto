import { useParams, Link, useLocation } from "wouter";
import { customFetch, withClientHeader } from "../lib/custom-fetch";
import { apiUrl, serverUrl } from "../lib/api";
import { saveToContinueWatching, updateWatchProgress, getContinueWatchingEntry } from "../lib/continue-watching";
import { useQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import {
  useState, useEffect, useRef, useMemo, useCallback, forwardRef,
  type ComponentRef,
} from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import Hls from "hls.js";
import {
  MediaPlayer, MediaProvider, Track, isHLSProvider,
  useMediaState, useMediaRemote,
  type MediaPlayerInstance, type MediaProviderAdapter,
} from "@vidstack/react";
import { DefaultVideoLayout, defaultLayoutIcons } from "@vidstack/react/player/layouts/default";
import "@vidstack/react/player/styles/base.css";
import "@vidstack/react/player/styles/default/theme.css";
import "@vidstack/react/player/styles/default/layouts/video.css";
import {
  Play, AlertCircle, ChevronLeft, Layers,
  Headphones, SkipForward, SkipBack, Tv2,
  ChevronDown, X, ChevronsRight, Globe, Menu, Lock, Star, Clock, Clock3,
  MessageSquare, Loader2,
} from "lucide-react";
import { cn, cardPoster } from "../lib/utils";
import { TacComments } from "../components/community/tac-comments";
import { useSettings, loadSettings } from "../lib/settings";
import { useAniList, syncAniListProgress } from "../lib/anilist";
import { navTo } from "../lib/nav-soul";
import { toast } from "../hooks/use-toast";

// ── Types ──────────────────────────────────────────────────────────────────

interface EpisodeStreamResult {
  streamUrl:   string;
  isEmbed?:    boolean;
  artworkUrl?: string | null;
  provider?:   string;
  providerLabel?: string;
  isHardSub?:  boolean;
  subtitles?:  Array<{ url: string; label: string; srclang: string; format?: string }>;
  currentLang?: string;
  // The provider tab the caller actually asked for, and whether the backend
  // had to fall back to a different one because the requested provider
  // doesn't have this audio track for this episode (e.g. AniDB has no
  // English dub) — used to move the active tab to match reality instead of
  // silently playing from a provider the user didn't pick.
  requestedProvider?: string;
  switchedProvider?: boolean;
  // True when the requested provider was fine but didn't have the
  // requested audio track for this episode, so the SAME provider served
  // whatever track it does have instead (see `currentLang` for which one)
  // — distinct from `switchedProvider`, which means a different server
  // had to be used because the requested one was down/broken.
  audioFallback?: boolean;
}

interface AudioOption { code: string; label: string }

// Hardcoded provider list. Each tab is fetched only when the user actually
// selects it (or on first load for the default), never all at once.
// KOTO VERSION — server → source mapping (four-letter FRUIT names, user spec):
//   Kiwi  (core)      → KotoPlay's OWN official player (kotoplay.to
//                       "Vidstream-2" embed) — the default
//   Lime  (hd)        → AnimeDekho (ravok.buzz) — the built-in HINDI server
//                       (Hindi + 10 more Indian/Asian languages)
//   Plum  (vidstream) → AniKoto (anikototv.bz) — Vidstream/Vidstack player
// Kiwi's and Plum's embeds (both megaplay.buzz Vidstream-family players) are
// wrapped in our /koto.to relay, Lime's ravok embed in our /animedekho relay
// (see api-server/src/app.ts) — same-origin iframes whose URLs carry the
// ad-skip referrer trick, so the players load ZERO ad scripts. No video bytes
// are ever proxied. ★ marks the recommended default server.
const PROVIDER_TABS = [
  { id: "core",      label: "Kiwi",  recommended: true  },
  { id: "hd",        label: "Lime",  recommended: false },
  { id: "vidstream", label: "Plum",  recommended: false },
] as const;
type ProviderId = typeof PROVIDER_TABS[number]["id"];

// Stable display/prefetch order for audio codes — Japanese first, then
// English, then the Indian/Asian languages Lime carries, H-Sub last.
// Module-level so the audio modal rows and the modal-open prefetch effect
// share ONE ordering.
const AUDIO_ORDER = [
  "sub", "dub", "hin", "tam", "tel", "ben", "mal", "mar", "kan", "kor", "hsub",
];

interface Episode {
  id:        number;
  number:    number;
  number2?:  number | null;
  title?:    string | null;
  thumbnail?: string | null;  // Kitsu episode thumbnail (16:9)
  filler?:   boolean;
  hasSub?:   boolean;
  hasDub?:   boolean;
  airDate?:  string | null;
  aired?:    boolean;         // explicit flag from backend (AniList authoritative)
  airsAt?:   number | null;   // ms timestamp for the immediate next episode
}

// Returns true if an episode has aired.
// Uses the explicit `aired` flag from the backend when available (AniList-authoritative).
// Falls back to airDate comparison for backwards-compat with cached data.
function isEpisodeAired(ep: Episode): boolean {
  if (ep.aired !== undefined) return ep.aired;
  if (!ep.airDate) return true; // no air date info → assume aired
  return new Date(ep.airDate).getTime() <= Date.now();
}

// Format milliseconds remaining into live ticking clock format.
// Always shows seconds — ticks down every second like a real clock.
function formatCountdown(ms: number): string {
  if (ms <= 0) return "Airing now";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (d > 0) return `${d}d ${pad(h)}:${pad(m)}:${pad(sec)}`;
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

interface Season {
  id:        number;
  title:     string;
  isCurrent: boolean;
  posterUrl?: string | null;
  position?: number;
  type?: string | null;
}

// ── Helpers ────────────────────────────────────────────────────────────────

// Returns a HONEST label for the given audio code.
// If we have a confirmed option list and the code is in it, use that label.
// If the code is NOT in the confirmed list, return a neutral "Loading…" style
// label instead of GUESSING "English Dub" (which was wrong for providers that
// only have Japanese sub but were being shown as "English" in the button).
//
// Special-cases:
//   - code === "sub" → "Japanese" (always Japanese audio with subtitles, by
//     convention across all providers — this is always safe to claim)
//   - code === "dub" → ONLY return "English Dub" if dub is actually in the
//     confirmed options list. Otherwise return "Dub" (neutral).
//   - isHardSub === true → append " (H-Sub)" to the label
function getAudioLabel(code: string, options: AudioOption[], isHardSub?: boolean): string {
  // Confirmed label from the backend's audio-options probe
  const opt = options.find((o) => o.code === code);
  if (opt) {
    return code === "sub" && isHardSub ? `${opt.label} (H-Sub)` : opt.label;
  }

  // Fallbacks — only claim things we're SURE about
  if (code === "sub") {
    // "sub" is by convention Japanese audio + subtitles — universally true
    return isHardSub ? "Japanese (H-Sub)" : "Japanese";
  }
  if (code === "hin") {
    // "hin" is only ever issued by the Hindi (AnimeDekho/Lime) server — safe claim
    return "Hindi";
  }
  // Indian/Asian languages (AnimeDekho/Lime ravok tracks) — static labels
  const LANG_FALLBACKS: Record<string, string> = {
    tam: "Tamil", tel: "Telugu", ben: "Bengali", mal: "Malayalam",
    mar: "Marathi", kan: "Kannada", kor: "Korean",
  };
  if (LANG_FALLBACKS[code]) return LANG_FALLBACKS[code];
  if (code === "dub") {
    // Don't claim "English" unless the backend confirmed it — could be any
    // language dub. Use neutral "Dub" until the probe resolves.
    return "Dub";
  }
  // Unknown code — just show it capitalized, no language guess
  return code.charAt(0).toUpperCase() + code.slice(1);
}

// ── Stream progress bar ────────────────────────────────────────────────────
// A thin bar across the top of the player that animates while the API is
// fetching the stream URL, then snaps to 100% and fades out on completion.
// Gives instant visual feedback that something is happening after episode
// selection even before the API responds.
function StreamProgressBar({ isLoading }: { isLoading: boolean }) {
  type Phase = "idle" | "loading" | "completing";
  const [phase, setPhase] = useState<Phase>("idle");

  useEffect(() => {
    if (isLoading) {
      setPhase("loading");
      return undefined;
    }
    if (phase === "loading") {
      // Snap to 100%, then fade out.
      setPhase("completing");
      const t = setTimeout(() => setPhase("idle"), 650);
      return () => clearTimeout(t);
    }
    return undefined;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading]);

  if (phase === "idle") return null;

  return (
    <div className="absolute top-0 left-0 right-0 z-30 h-[3px] overflow-hidden">
      {/* dim track */}
      <div className="absolute inset-0 bg-white/5" />
      <motion.div
        className="h-full bg-primary"
        initial={{ width: "0%", opacity: 1 }}
        animate={
          phase === "loading"
            ? { width: "82%", opacity: 1 }
            : { width: "100%", opacity: 0 }
        }
        transition={
          phase === "loading"
            ? { width: { duration: 9, ease: [0.05, 0.25, 0.55, 0.92] }, opacity: { duration: 0 } }
            : { width: { duration: 0.22, ease: "easeOut" }, opacity: { duration: 0.35, delay: 0.2 } }
        }
      />
    </div>
  );
}

// ── Main Component ─────────────────────────────────────────────────────────



export function Watch() {
  const { animeId, episodeId: episodeIdParam } = useParams<{ animeId: string; episodeId?: string }>();
  const id = Number(animeId);
  const [, setLocation] = useLocation();

  // User preferences (settings page) — autoplay, speed, auto-next,
  // auto-skip, episode layout, title language. Loaded synchronously so the
  // player mounts with the right configuration from the very first render.
  const { settings } = useSettings();
  // AniList connection — auto progress sync runs only while signed in.
  const { connected: anilistConnected } = useAniList();

  // Read lang and provider from URL query params (set by Continue Watching links).
  // This allows the user to resume in the same audio language + provider they
  // were using when they last watched the anime.
  // wouter doesn't have a built-in searchParams hook, so we parse it manually.
  const searchParams = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search)
    : null;
  const urlLang = searchParams?.get('lang');
  const urlProvider = searchParams?.get('provider');

  // ── Resume memory (user spec: "when I tap it should resume — it should know
  // that language and which server") ─────────────────────────────────────
  // When the URL carries no lang/provider, fall back to whatever the user
  // LAST watched this anime with (localStorage). URL params (from history
  // cards) always win; the stored combo covers every other entry path
  // (details-page Watch button, search result, direct link, …).
  // Read once per anime — useMemo so the 1s countdown clock re-renders never
  // re-read localStorage.
  const storedEntry = useMemo(
    () => (typeof window !== 'undefined' ? getContinueWatchingEntry(id) : null),
    [id],
  );
  const resumeLang = urlLang || storedEntry?.lang || undefined;
  const resumeProvider = urlProvider || storedEntry?.provider || undefined;

  // Episode selection: initialize ONCE from URL param — never reset by effects
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<number | null>(
    episodeIdParam ? Number(episodeIdParam) : null
  );
  // Default straight to Japanese/sub — no upfront "choose audio" step.
  // Priority: URL ?lang= (history links) → stored combo (resume memory) → sub.
  const [selectedLang, setSelectedLang] = useState<string>(resumeLang || "sub");
  // Which provider tab is active. Persists across episode/lang changes —
  // switching episodes keeps using the same provider, exactly like the user
  // asked, instead of silently resetting to the default every time.
  // Priority: URL ?provider= (history links) → stored combo (resume memory)
  // → the user's chosen Default Server (settings page).
  const [activeProvider, setActiveProvider] = useState<ProviderId>(() => {
    // Clamp retired ids (e.g. an old Continue-Watching URL or stale settings
    // still naming the removed Pear/vw server) to the recommended default.
    const wanted = (resumeProvider as ProviderId) || loadSettings().defaultServer;
    return PROVIDER_TABS.some((t) => t.id === wanted) ? wanted : "core";
  });

  // ── Stream prefetch on episode hover ─────────────────────────────────────
  // When the user hovers an episode card for >100 ms, prefetch its stream URL
  // so the cache is warm before they click — zero-latency playback on click.
  const queryClient = useQueryClient();
  const prefetchEpisodeStream = useCallback(
    (epId: number) => {
      queryClient.prefetchQuery({
        queryKey: ["/api/stream", id, epId, activeProvider, selectedLang],
        queryFn: () =>
          fetch(
            apiUrl(`/api/anime/${id}/stream/${epId}?lang=${selectedLang}&provider=${activeProvider}`),
            { headers: withClientHeader() }
          ).then((r) => r.json()),
        staleTime: 5 * 60 * 1000,
      });
    },
    [queryClient, id, activeProvider, selectedLang]
  );

  // ── Data fetching ────────────────────────────────────────────────────────

  const { data: animeDetails } = useQuery({
    queryKey: ["anime-details", id],
    queryFn: () => fetch(apiUrl(`/api/anime/${id}/details`), { headers: withClientHeader() }).then(r => r.json()),
    staleTime: 5 * 60 * 1000,
  });

  // TVDB stylized logo URL — fetched once per anime, cached permanently.
  // Used as the branded loading overlay while the stream URL resolves.
  // Returns { logoUrl: string | null }. When null (no logo found on TVDB),
  // the watch page falls back to its default black-screen loading state.
  const { data: logoData } = useQuery<{ logoUrl: string | null }>({
    queryKey: ["anime-logo", id],
    queryFn: () => fetch(apiUrl(`/api/anime/${id}/logo`), { headers: withClientHeader() }).then(r => r.json()),
    staleTime: Infinity,        // TVDB slugs never change — cache forever
    retry: false,               // Don't retry on failure — fall back silently
  });
  const logoUrl = logoData?.logoUrl ?? null;

  // Season chain — the COMPLETE prequel/sequel line (walks backwards through
  // prequels + forwards through sequels on the backend), so even the LAST
  // season of a franchise shows every earlier season here.
  const { data: seasonsData } = useQuery<{ seasons: Season[] }>({
    queryKey: ["season-chain", id],
    queryFn: () => fetch(apiUrl(`/api/anime/${id}/season-chain`), { headers: withClientHeader() }).then(r => r.json()),
    staleTime: 20 * 60 * 1000,
  });

  const { data: episodesData, isLoading: episodesLoading, isError: episodesError } =
    useQuery<{ episodes: Episode[]; nextAiring: { episode: number; airsAt: number } | null }>({
      queryKey: ["anime-episodes", id],
      queryFn: () => fetch(apiUrl(`/api/anime/${id}/episodes`), { headers: withClientHeader() }).then(r => r.json()),
      enabled: !!id,
      staleTime: 30 * 60 * 1000,
    });

  const episodes = (episodesData?.episodes ?? []) as Episode[];

  // Live clock — updates every second for countdown timers on upcoming episodes.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const seasons = seasonsData?.seasons ?? [];

  // Only episodes that have aired (or have no air-date info) can be watched.
  // This is the single source of truth — all selection paths (list click,
  // prev/next, URL param, auto-select, prefetch) go through this check.
  const airedEpisodes = useMemo(() => episodes.filter(isEpisodeAired), [episodes]);

  // Auto-select first AIRED episode only once, when nothing is in URL.
  // If the URL carries an episode ID that hasn't aired yet, redirect to
  // the first aired episode instead so the stream query is never triggered
  // for unreleased content.
  const initialSelectDone = useRef(false);
  useEffect(() => {
    if (airedEpisodes.length === 0) return;
    if (!initialSelectDone.current) {
      initialSelectDone.current = true;
      if (!selectedEpisodeId) {
        // No URL param — RESUME the last-watched episode when history has
        // one for this anime (covers the details-page Watch button and bare
        // /watch/{id} links); otherwise the first aired episode.
        const resumeEp = airedEpisodes.find((e) => e.id === storedEntry?.episodeId);
        const firstId = resumeEp ? resumeEp.id : airedEpisodes[0]!.id;
        userClickedEpRef.current = 2;
        setSelectedEpisodeId(firstId);
        setLocation(`/watch/${id}/${firstId}`, { replace: true });
      } else {
        // URL param present — verify it's actually aired.
        const epFromUrl = episodes.find((e) => e.id === selectedEpisodeId);
        if (epFromUrl && !isEpisodeAired(epFromUrl)) {
          // Episode hasn't aired yet — fall back to first aired one.
          const firstId = airedEpisodes[0]!.id;
          setSelectedEpisodeId(firstId);
          setLocation(`/watch/${id}/${firstId}`, { replace: true });
        }
      }
    }
  }, [airedEpisodes, episodes, selectedEpisodeId, id, setLocation, storedEntry?.episodeId]);

  // Only the currently-active provider tab is ever fetched — switching tabs
  // fires exactly one new request for that provider; the other two are never
  // called until the user actually clicks them.
  // Deliberately NOT using `placeholderData: keepPreviousData` here — with
  // it, switching episodes/providers/language kept the OLD video silently
  // playing (status stayed "success" the whole time) until the new stream
  // resolved or failed, which is exactly why clicking an episode looked
  // like nothing happened. Without it, the query key change immediately
  // flips to pending/loading so the spinner shows the moment you click.
  const { data: stream, isLoading: streamLoading, isFetching: streamFetching, isError: streamError } = useQuery<EpisodeStreamResult>({
    queryKey: ["/api/stream", id, selectedEpisodeId, activeProvider, selectedLang],
    // Only fetch when the episode exists AND has actually aired — never fire
    // a stream request for unreleased content even if selectedEpisodeId is set.
    enabled: !!selectedEpisodeId && airedEpisodes.some((e) => e.id === selectedEpisodeId),
    staleTime: 8 * 60 * 1000,
    queryFn: ({ signal }) => {
      return customFetch<EpisodeStreamResult>(
        apiUrl(`/api/anime/${id}/stream/${selectedEpisodeId}?lang=${selectedLang}&provider=${activeProvider}`),
        { signal },
      );
    },
  });

  // Real per-episode audio-track list — fetched for ALL providers the moment
  // the episode is selected, IN PARALLEL with the stream fetch. Server-side
  // results are cached (3 h SWR + in-process probe cache) so firing all 5 at
  // once costs ≤15 Koyeb probes for the very first user on a given episode;
  // everyone else hits the cache.
  const audioOptionQueries = useQueries({
    queries: PROVIDER_TABS.map((tab) => ({
      queryKey: ["audio-options", id, selectedEpisodeId, tab.id],
      // NO stream?.streamUrl gate (user spec 2026-10-10: "dubs should be
      // there fast when I tap the anime"). The old gate stacked the ENTIRE
      // probe wait AFTER the stream URL arrived — the Lime (Hindi) probe
      // needs 5–15 s cold, so the audio modal showed only Japanese/English
      // with no hint more was coming, and Hindi looked "not there" until
      // the user happened to re-open it later. Firing at episode-select
      // overlaps the probe with the stream fetch (they're I/O-bound on
      // different upstreams) — the video still starts at the same moment,
      // and the dub list is ready as early as physically possible
      // (j4a-style upfront server-availability data).
      enabled: !!selectedEpisodeId,
      staleTime: 8 * 60 * 1000,
      queryFn: () =>
        customFetch<{ provider: string; options: AudioOption[] }>(
          apiUrl(`/api/anime/${id}/audio-options/${selectedEpisodeId}?provider=${tab.id}`),
        ),
    })),
  });
  // Cheap (5 providers max) — recomputed plainly every render instead of
  // useMemo, since useQueries returns a fresh array each render anyway and
  // a memo key here would need to serialize every provider's options list.
  const audioOptionsByProvider: Record<string, AudioOption[]> = {};
  PROVIDER_TABS.forEach((tab, i) => {
    audioOptionsByProvider[tab.id] = audioOptionQueries[i]?.data?.options ?? [];
  });
  const currentAudioOptions = audioOptionsByProvider[activeProvider] ?? [];

  // ── All servers always visible ────────────────────────────────────────
  // Lime (hd, AnimeDekho) is the Hindi server: a Hindi dub site, so every
  // episode it resolves is Hindi-first by definition — no conditional gating
  // needed (episodes it doesn't have simply report no options and show as
  // unavailable, same as every other server).
  const visibleProviderTabs = PROVIDER_TABS;
  // True while the active provider's probe hasn't settled yet — used to
  // suppress "not on this server" labels that would be incorrect while loading.
  const activeProviderIdx     = PROVIDER_TABS.findIndex(t => t.id === activeProvider);
  const currentProviderLoading = !(audioOptionQueries[activeProviderIdx]?.isFetched ?? false);
  // True while ANY provider's audio probe is still in flight. Drives the
  // "checking more servers…" row in the Audio modal and the per-row
  // "checking audio…" chips in the Servers modal — a partially-populated
  // union reads as "more coming", NOT "Hindi isn't there" (the exact
  // confusion the user reported: opening the servers modal and closing it
  // made Hindi "appear", because by then the slow probe had landed).
  const anyAudioProbeLoading = audioOptionQueries.some((q) => !q.isFetched);
  // Union across all providers, first-seen label wins — what the Audio
  // modal actually lists, so picking a track absent from the current
  // provider is possible in the first place.
  const mergedAudioOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const tab of PROVIDER_TABS) {
      for (const opt of audioOptionsByProvider[tab.id] ?? []) {
        if (!seen.has(opt.code)) seen.set(opt.code, opt.label);
      }
    }
    // Deduplicate: ensure only one entry per code (no duplicate "English" etc.)
    return [...seen.entries()].map(([code, label]) => ({ code, label }));
  }, [audioOptionsByProvider]);

  // No hidden-active guard needed — every provider tab is always visible.
  // (A provider that can't serve an episode reports no audio options and the
  // UI shows "Stream Unavailable" for it, exactly like before.)

  // ── AUDIO-FIRST selection (user spec 2026-10-10, j4a-style) ──────────────
  // The user picks the AUDIO; the SERVER follows automatically:
  //   - Active server carries the track → stay put. Japanese (sub) and
  //     English (dub) live on every server, so picking them never hops.
  //   - Active server lacks it → auto-switch to a server that has it.
  //     Priority: the user's Default Server (settings) → Kiwi (recommended)
  //     → tab order. Hindi/Tamil/Telugu/… live on Lime → picking one hops to
  //     Lime instantly; the audio button + audio modal show which server is
  //     serving (the "indicator" the user asked for).
  // Manual server picks (Servers modal) invert the rule: the AUDIO follows
  // the server — if the chosen server lacks the current track, its best
  // available track (Japanese first) is selected instead. The user's
  // explicit server choice always wins over the audio.
  const manualProviderRef = useRef<ProviderId | null>(null);

  function pickProviderForAudio(code: string): ProviderId | null {
    const has = (pid: string) =>
      (audioOptionsByProvider[pid] ?? []).some((o) => o.code === code);
    const def = settings.defaultServer as ProviderId;
    const priority: ProviderId[] = [
      activeProvider,
      PROVIDER_TABS.some((t) => t.id === def) ? def : "core",
      "core",
      ...PROVIDER_TABS.map((t) => t.id),
    ];
    for (const pid of priority) if (has(pid)) return pid;
    return null;
  }

  function selectAudio(code: string) {
    setShowAudioModal(false);
    manualProviderRef.current = null; // audio-first again — server follows audio
    const activeOpts = audioOptionsByProvider[activeProvider] ?? [];
    if (activeOpts.some((o) => o.code === code)) {
      setSelectedLang(code); // current server carries it — no switch, no hop
      return;
    }
    const target = pickProviderForAudio(code);
    if (target && target !== activeProvider) setActiveProvider(target);
    setSelectedLang(code);
  }

  // Brief dismissable notice (e.g. "that audio isn't available here").
  const [switchNotice, setSwitchNotice] = useState<string | null>(null);

  // ── Reconciliation ────────────────────────────────────────────────────────
  // Runs whenever the real per-provider audio options update. If the current
  // (server, audio) pair turns out invalid — a Continue-Watching URL like
  // ?provider=core&lang=hin, a stale saved combo, or a pick that outran the
  // probe — fix it the audio-first way: switch the SERVER. Only when no
  // server carries the requested audio do we correct the audio to what the
  // active server actually serves. One attempt per combo — never loops. A
  // manually-picked server is never switched away from; its audio moves
  // instead (the user's explicit server choice wins).
  const reconcileTried = useRef<Set<string>>(new Set());
  // Stable signature of the probe results — audioOptionsByProvider is
  // rebuilt every render, so depending on it directly would re-run this
  // effect on every render. The signature captures exactly what matters:
  // per-provider fetched-ness + the option codes.
  const audioProbeSig = audioOptionQueries
    .map((q, i) => `${PROVIDER_TABS[i]!.id}:${q.isFetched ? 1 : 0}:${(q.data?.options ?? []).map((o) => o.code).join(",")}`)
    .join("|");
  useEffect(() => {
    if (!selectedEpisodeId || !selectedLang) return;
    const activeOpts = audioOptionsByProvider[activeProvider] ?? [];
    if (!(audioOptionQueries[activeProviderIdx]?.isFetched ?? false)) return;
    if (activeOpts.some((o) => o.code === selectedLang)) {
      // Valid pair — if the backend still served another track (rare race
      // between the probe cache and the stream), trust the stream so the
      // audio label never lies.
      if (stream?.audioFallback && stream.currentLang && stream.currentLang !== selectedLang) {
        setSelectedLang(stream.currentLang);
      }
      return;
    }
    const key = `${selectedEpisodeId}:${selectedLang}:${activeProvider}`;
    if (reconcileTried.current.has(key)) return;
    reconcileTried.current.add(key);
    if (manualProviderRef.current === activeProvider) {
      // Deliberate server choice — keep the server, move the audio.
      const best = activeOpts.find((o) => o.code === "sub") ?? activeOpts[0];
      if (best && best.code !== selectedLang) {
        setSelectedLang(best.code);
        setSwitchNotice(`${PROVIDER_TABS.find((t) => t.id === activeProvider)?.label ?? "This server"} doesn't carry that audio here — playing ${best.label ?? best.code}.`);
      }
      return;
    }
    const target = pickProviderForAudio(selectedLang);
    if (target && target !== activeProvider) {
      setActiveProvider(target); // audio-first: the server follows the audio
      return;
    }
    // No server has this audio for this episode — settle honestly.
    const best = activeOpts.find((o) => o.code === "sub") ?? activeOpts[0];
    if (best && best.code !== selectedLang) {
      setSelectedLang(best.code);
      setSwitchNotice(`That audio isn't available for this episode — playing ${best.label ?? best.code}.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEpisodeId, selectedLang, activeProvider, activeProviderIdx, audioProbeSig, stream?.audioFallback, stream?.currentLang]);

  useEffect(() => {
    if (!switchNotice) return;
    const t = setTimeout(() => setSwitchNotice(null), 8000);
    return () => clearTimeout(t);
  }, [switchNotice]);

  // Track providers that failed (stream error) so they can be flagged in the
  // server modal. Reset when the episode changes.
  useEffect(() => {
    if ((streamError || (!streamLoading && !stream?.streamUrl)) && activeProvider) {
      setFailedProviders((prev) => new Set([...prev, activeProvider]));
    }
  }, [streamError, stream?.streamUrl, streamLoading, activeProvider]);

  useEffect(() => {
    // Reset failed-provider tracking on episode change so stale errors
    // from a previous episode don't persist.
    setFailedProviders(new Set());
  }, [selectedEpisodeId]);

  // Prefetch the next AIRED episode's stream on the same provider/lang once
  // the current one has loaded, so hitting "next" feels instant.
  // Unaired episodes are never prefetched — they have no stream yet.
  useEffect(() => {
    if (!stream?.streamUrl) return;
    const currentIdx2 = airedEpisodes.findIndex((e) => e.id === selectedEpisodeId);
    const next = currentIdx2 >= 0 ? airedEpisodes[currentIdx2 + 1] : null;
    if (!next) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      customFetch<EpisodeStreamResult>(
        apiUrl(`/api/anime/${id}/stream/${next.id}?lang=${selectedLang}&provider=${activeProvider}`),
        { signal: controller.signal },
      ).catch(() => {});
    }, 1500); // slight delay so it never competes with the current episode's own request
    return () => { clearTimeout(timer); controller.abort(); };
  }, [stream?.streamUrl, selectedEpisodeId, activeProvider, selectedLang, episodes, id]);

  // ── Save to Continue Watching (localStorage) ──────────────────────────────
  // When the stream URL is ready, save this episode to the user's local
  // continue watching history. All data stays in the browser — no server
  // storage, no account needed. The homepage reads this and shows a
  // "Continue Watching" row.
  useEffect(() => {
    if (!stream?.streamUrl || !selectedEpisodeId) return;
    const ep = episodes.find((e) => e.id === selectedEpisodeId);
    if (!ep) return;
    saveToContinueWatching(
      {
        animeId:       id,
        episodeId:     selectedEpisodeId,
        episodeNumber: ep.number,
        title:         animeDetails?.title || "",
        posterUrl:     animeDetails?.posterUrl || animeDetails?.bannerUrl || "",
        episodeThumb:  ep.thumbnail || undefined, // 16:9 still for the tube row
      },
      selectedLang,     // pass the user's selected audio language
      activeProvider,   // pass the user's selected provider
    );
  }, [stream?.streamUrl, selectedEpisodeId, id, episodes, animeDetails?.title, animeDetails?.posterUrl, animeDetails?.bannerUrl, selectedLang, activeProvider]);

  // ── AniList auto progress sync ─────────────────────────────────────────────
  // Fires only on MEANINGFUL watch — player progress ≥ 80%, episode end, or
  // (embeds, where we can't read the player) when the stream loads. The
  // lib-level guards make it forward-only and once-per-episode-per-session,
  // and COMPLETED/DROPPED list entries are never touched automatically.
  const anilistEpRef = useRef({ ep: 0, total: null as number | null });
  anilistEpRef.current = {
    ep: episodes.find(e => e.id === selectedEpisodeId)?.number ?? 0,
    total: (animeDetails as { episodeCount?: number | null } | undefined)?.episodeCount ?? null,
  };
  const anilistToastedRef = useRef(false);

  const triggerAniListSync = useCallback(() => {
    if (!anilistConnected) return;
    // Read settings fresh (loadSettings) so toggling sync mid-session applies
    // immediately — no stale closure.
    const s = loadSettings();
    if (!s.anilistSync || !s.anilistAutoSync) return;
    const { ep, total } = anilistEpRef.current;
    if (!ep) return;
    syncAniListProgress(id, ep, total).then(r => {
      if (r.synced && !anilistToastedRef.current) {
        anilistToastedRef.current = true; // one heads-up per session
        toast({
          title: "AniList progress synced",
          description: `Episode ${ep} saved to your list. Manage syncing in Settings.`,
        });
      }
    }).catch(() => { /* silent — never interrupt playback */ });
  }, [anilistConnected, id]);

  // Keep the latest callback reachable from long-lived intervals/handlers.
  const anilistSyncFnRef = useRef(triggerAniListSync);
  anilistSyncFnRef.current = triggerAniListSync;

  // Embed streams expose no player state — sync when the stream loads (the
  // same moment the episode enters Continue Watching).
  useEffect(() => {
    if (!stream?.streamUrl || !stream.isEmbed || !selectedEpisodeId) return;
    const t = setTimeout(() => anilistSyncFnRef.current(), 2500);
    return () => clearTimeout(t);
  }, [stream?.streamUrl, stream?.isEmbed, selectedEpisodeId]);

  // ── Playback progress tracking (for the tube-style progress bar) ────────
  // Poll the player every 5s and persist currentTime/duration as a 0..1
  // fraction. Reading playerRef.current.state directly avoids re-rendering
  // this whole page component on every player time update.
  useEffect(() => {
    const t = setInterval(() => {
      const p = playerRef.current;
      if (!p) return;
      const ct = p.state.currentTime;
      const dur = p.state.duration;
      if (ct > 0 && dur > 0) {
        updateWatchProgress(id, ct / dur);
        // AniList auto-sync — only once the watch is meaningful (≥ 80%).
        if (ct / dur >= 0.8) anilistSyncFnRef.current();
      }
    }, 5000);
    return () => {
      // Save the final position when leaving the page / switching episodes
      const p = playerRef.current;
      const ct = p?.state.currentTime ?? 0;
      const dur = p?.state.duration ?? 0;
      if (ct > 0 && dur > 0) {
        updateWatchProgress(id, ct / dur);
        // Leaving the page deep into the episode (≥ 80%) also counts as a
        // meaningful watch — sync before unmounting.
        if (ct / dur >= 0.8) anilistSyncFnRef.current();
      }
      clearInterval(t);
    };
  }, [id]);

  // ── Episode navigation ───────────────────────────────────────────────────

  const currentEp = episodes.find((e) => e.id === selectedEpisodeId);

  // When the selected episode changes, auto-correct selectedLang if the new
  // episode explicitly lacks the currently-selected audio track.
  // hasSub/hasDub can be undefined (= unknown) — only switch when explicitly false.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!currentEp) return;
    if (selectedLang === "dub" && currentEp.hasDub === false && currentEp.hasSub !== false) {
      setSelectedLang("sub");
    } else if (selectedLang === "sub" && currentEp.hasSub === false && currentEp.hasDub !== false) {
      setSelectedLang("dub");
    }
    // hsub is aninico-specific — no episode-level flag for it, leave it as-is
  }, [currentEp?.id]);

  // Prev/Next navigate within the AIRED subset only — unaired episodes are
  // skipped so the buttons can never land on an unreleased entry.
  const currentAiredIdx = airedEpisodes.findIndex((e) => e.id === selectedEpisodeId);
  const prevEp = currentAiredIdx > 0 ? airedEpisodes[currentAiredIdx - 1] : null;
  const nextEp = currentAiredIdx >= 0 && currentAiredIdx < airedEpisodes.length - 1
    ? airedEpisodes[currentAiredIdx + 1]
    : null;

  function selectEpisode(epId: number) {
    // Central guard — silently ignore any attempt to navigate to an episode
    // that hasn't aired yet, regardless of how the call was triggered
    // (list click, URL param resolution, keyboard shortcut, etc.).
    const ep = episodes.find((e) => e.id === epId);
    if (ep && !isEpisodeAired(ep)) return;

    userClickedEpRef.current = 2;
    setSelectedEpisodeId(epId);
    // Deliberately do NOT reset selectedLang or activeProvider here — the
    // same audio track and provider tab should carry over to the new
    // episode instead of forcing the user to re-pick every time.
    setLocation(`/watch/${id}/${epId}`, { replace: true });

    // Episode switch → glide back to the player. On mobile the episode list
    // lives below the player, so after tapping an episode the user would
    // otherwise stare at the list while the player reloads off-screen.
    // Only scrolls when actually scrolled down (no-op at top, no jank),
    // smooth for the "settled" feel every major streaming site has.
    // Note: the router's scroll-reset doesn't fire for this navigation —
    // routeKey() ignores the episode segment, so this is the only scroll.
    if (window.scrollY > 24) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  // ── Batch selector (large series) ────────────────────────────────────────
  const BATCH_SIZE = 100;
  const batches = useMemo(() => {
    if (!episodes.length) return [];
    const res = [];
    for (let i = 0; i < episodes.length; i += BATCH_SIZE) {
      res.push(episodes.slice(i, i + BATCH_SIZE));
    }
    return res;
  }, [episodes]);

  const [activeBatchIdx, setActiveBatchIdx] = useState(0);

  // When an episode changes (prev/next, autoplay), sync batch to it.
  // CRITICAL: activeBatchIdx must NOT be in deps — that caused the reset bug.
  useEffect(() => {
    if (!selectedEpisodeId || !batches.length) return;
    const idx = batches.findIndex(b => b.some(e => e.id === selectedEpisodeId));
    if (idx >= 0) setActiveBatchIdx(idx);
  }, [selectedEpisodeId, batches]); // ← no activeBatchIdx here

  const activeBatch = batches[activeBatchIdx] ?? episodes;

  // Auto-scroll active episode into view in the sidebar.
  // We only scroll when the episode changes *programmatically* (initial load,
  // batch switch) — NOT when the user clicks an episode (it's already visible).
  const sidebarRef = useRef<HTMLDivElement>(null);
  const activeEpRef = useRef<HTMLButtonElement>(null);
  // Counter instead of boolean — a single user click triggers TWO effect runs:
  // one for selectedEpisodeId change and one for activeBatchIdx (batch-sync).
  // Setting to 2 skips both, preventing the "scroll to top" jump on click.
  const userClickedEpRef = useRef(0);

  useEffect(() => {
    // If the user just clicked this episode manually, skip scrolling.
    if (userClickedEpRef.current > 0) {
      userClickedEpRef.current--;
      return;
    }
    if (activeEpRef.current && sidebarRef.current) {
      const ep = activeEpRef.current;
      const sb = sidebarRef.current;
      const epTop = ep.offsetTop;
      const epH = ep.offsetHeight;
      const sbH = sb.offsetHeight;
      const sbScrollTop = sb.scrollTop;
      if (epTop < sbScrollTop + 40 || epTop + epH > sbScrollTop + sbH - 40) {
        sb.scrollTo({ top: Math.max(0, epTop - sbH / 3), behavior: "smooth" });
      }
    }
  }, [selectedEpisodeId, activeBatchIdx]);

  // ── Player state ─────────────────────────────────────────────────────────
  const playerRef = useRef<MediaPlayerInstance>(null);

  const [showSeasonModal, setShowSeasonModal] = useState(false);
  const [showAudioModal, setShowAudioModal] = useState(false);
  const [showProviderModal, setShowProviderModal] = useState(false);

  // ── Audio-modal open → prefetch the other audio tracks' streams ──────────
  // j4a-style seamlessness (their watch page preloads the player + server
  // data before the user taps): by the time the user picks a language, its
  // stream URL is already in the React Query cache → the auto server switch
  // feels instant. At most 3 other tracks, each prefetched on the server
  // that would serve it (audio-first resolution), using the same query-key
  // shape as the stream query. Backend SWR caches make this cheap — the
  // first requester warms them for everyone.
  const mergedAudioSig = mergedAudioOptions.map((o) => o.code).join(",");
  useEffect(() => {
    if (!showAudioModal || !selectedEpisodeId || mergedAudioSig === "") return;
    const others = AUDIO_ORDER
      .map((code) => mergedAudioOptions.find((o) => o.code === code))
      .filter((o): o is { code: string; label: string } => !!o && o.code !== selectedLang)
      .slice(0, 3);
    for (const opt of others) {
      const activeHas = (audioOptionsByProvider[activeProvider] ?? []).some((o) => o.code === opt.code);
      const provider = activeHas
        ? activeProvider
        : (pickProviderForAudio(opt.code) ?? activeProvider);
      queryClient.prefetchQuery({
        queryKey: ["/api/stream", id, selectedEpisodeId, provider, opt.code],
        queryFn: () =>
          fetch(
            apiUrl(`/api/anime/${id}/stream/${selectedEpisodeId}?lang=${opt.code}&provider=${provider}`),
            { headers: withClientHeader() }
          ).then((r) => r.json()),
        staleTime: 5 * 60 * 1000,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAudioModal, selectedEpisodeId, mergedAudioSig, activeProvider, selectedLang, id]);

  // Track which providers failed for the current episode so we can flag them
  // in the server list. Resets when the episode changes.
  const [failedProviders, setFailedProviders] = useState<Set<string>>(new Set());

  // Video duration — populated once the video loads and reports its duration.
  // Used to refetch skip-times with `?duration=` so AniSkip can filter
  // contributions by episode length (more accurate, fewer false positives).
  const [videoDuration, setVideoDuration] = useState<number | null>(null);

  // Intro/outro skip times for the current episode, resolved server-side
  // (anidb title → MAL id → AniSkip). Silently unavailable for anime AniSkip
  // doesn't know about — the popup simply never shows.
  // Query key includes `videoDuration` so it automatically refetches with the
  // real episode length once the video has loaded, improving AniSkip accuracy.
  const { data: skipTimes } = useQuery({
    queryKey: ["skip-times", id, currentEp?.number, videoDuration ?? 0],
    queryFn: async () => {
      const dur = videoDuration && videoDuration > 0 ? `?duration=${Math.round(videoDuration)}` : "";
      const r = await fetch(apiUrl(`/api/anime/${id}/skip-times/${currentEp!.number}${dur}`), { headers: withClientHeader() });
      if (!r.ok) return { op: null, ed: null };
      return (await r.json()) as {
        op: { start: number; end: number } | null;
        ed: { start: number; end: number } | null;
      };
    },
    enabled: !!id && !!currentEp?.number,
    staleTime: 60 * 60 * 1000,
    retry: false,
  });

  // Active audio option for display
  const activeLang = selectedLang ?? "sub";

  // NOTE: the old "auto-select safety" effect (which reset selectedLang to
  // "sub" the moment the active provider's probe lacked that code) was
  // REMOVED. The audio-first reconciliation effect above supersedes it: a
  // (server, audio) pair that the real probes prove invalid is fixed by
  // switching the SERVER (audio-first), or — for a manually-picked server —
  // by moving the audio. No races: it only acts on settled probe data and
  // attempts each combo once.

  // ── iframe watchdog ─────────────────────────────────────────────────────────
  // For embed-only streams (Core/ReAnime/AnimeDekho), the iframe loads via
  // /api/embed-proxy which itself does a server-side preflight. If the upstream
  // is down, the embed-proxy returns a branded error page (no URL leak). But
  // the iframe can ALSO hang silently — e.g. preflight passed but the actual
  // embed player never finishes loading, or a CDN edge takes 30+ s to respond.
  //
  // This watchdog fires 15s after the iframe URL changes. If `onLoad` hasn't
  // fired by then, we show a branded "Stream Unavailable" overlay over the
  // iframe with a "Switch Server" button — matching the same look as the
  // backend's 502 error page so the UX is consistent.
  //
  // The timeout was 8s originally but that was too aggressive — some legit
  // embed providers (especially FlixCloud/ReAnime multi-track players) take
  // 10-12s to fully initialize on cold CDN edges. 15s gives enough headroom
  // to avoid false "Stream Unavailable" errors on working anime while still
  // catching genuinely hung iframes in reasonable time.
  const [iframeLoaded, setIframeLoaded] = useState(false);
  // (iframeFailed + iframeWatchdogTimer removed — no watchdog timer per user request)

  // ── Minimum logo display time ─────────────────────────────────────────────
  // When the user clicks an episode, the logo overlay should stay visible
  // for AT LEAST this long — even if the iframe fires onLoad faster. This
  // bridges the perceived "gap" between clicking an episode and the video
  // actually being ready to play, so the breathing logo gives the user a
  // polished loading feel instead of an instant flash of black → iframe.
  //
  // The iframe keeps loading in the background during this delay — we just
  // keep the logo overlay up. Once the minimum time elapses AND the iframe
  // has loaded, the overlay fades out smoothly.
  //
  // NOTE: logoReadyToHide MUST be declared BEFORE the useEffect below that
  // references it, otherwise we hit a TDZ (temporal dead zone) ReferenceError
  // that crashes the entire Watch component → blank screen.
  const LOGO_MIN_DISPLAY_MS = 3000;  // 3 seconds minimum (user requested)
  const [logoMountedAt, setLogoMountedAt] = useState<number | null>(null);
  const [logoReadyToHide, setLogoReadyToHide] = useState(false);

  // "logoReadyToHide" — true if minimum display time has elapsed. The actual
  // hide also requires the loading to be done (checked in the visibility
  // condition below), so this is just one of two conditions for hiding.
  useEffect(() => {
    if (!logoMountedAt) {
      setLogoReadyToHide(false);
      return;
    }
    const elapsed = Date.now() - logoMountedAt;
    const remaining = Math.max(0, LOGO_MIN_DISPLAY_MS - elapsed);
    const t = setTimeout(() => setLogoReadyToHide(true), remaining);
    return () => clearTimeout(t);
  }, [logoMountedAt]);

  // Track when the logo overlay first becomes visible (when stream starts
  // loading or when iframe starts loading).
  // NOTE: streamFetching is deliberately EXCLUDED — it fires on background
  // refetches (window focus / reconnect) of an ALREADY-PLAYING stream, which
  // used to flash the black logo overlay over perfectly-playing video.
  // streamLoading alone covers the real loading states (no placeholderData,
  // so every key change flips isLoading on).
  useEffect(() => {
    const inLoadingState = streamLoading || (stream?.isEmbed === true && !iframeLoaded);
    if (inLoadingState && logoMountedAt === null) {
      setLogoMountedAt(Date.now());
    } else if (!inLoadingState && logoMountedAt !== null && logoReadyToHide) {
      // Reset only after we've actually hidden the overlay
      setLogoMountedAt(null);
    }
  }, [streamLoading, stream?.isEmbed, iframeLoaded, logoMountedAt, logoReadyToHide]);

  // Reset iframe state each time the stream URL changes.
  // NO WATCHDOG TIMER — the user explicitly asked us NOT to add an artificial
  // 15s timer. If the iframe errors out, the backend's embed-proxy route
  // already returns a branded error page (handled server-side), and the
  // iframe's onLoad will fire when that error page loads — no timer needed.
  //
  // ⚠️ RACE FIX ("stuck on logo while audio plays"): deps are ONLY
  // stream?.streamUrl. The old deps also included `activeLang` — switching
  // audio to a language the CURRENT server doesn't have served the SAME
  // streamUrl back from cache instantly, so the iframe never navigated,
  // onLoad never fired, but iframeLoaded was already reset to false → the
  // logo overlay showed forever while the video kept playing behind it.
  // Resetting only when the URL actually changes guarantees a navigation
  // (and therefore an onLoad) always follows the reset. Language switches
  // that keep the same URL intentionally keep the overlay hidden.
  useEffect(() => {
    setIframeLoaded(false);
  }, [stream?.streamUrl]);

  // ── Community comments (half-screen bottom sheet) ──────────────────────
  // The Comments card below the control bar is a trigger: tapping it pops
  // up a miruro-style sheet that covers the LOWER ~62% of the screen — the
  // video stays fully visible (and playing) above it. While the sheet is
  // open the mobile bottom pill nav slides out of the way; closing the
  // sheet slides it back in automatically. The TAC widget carries its own
  // sign-in ("Connect" inside the sheet) — no local auth UI needed.
  const [commentsOpen, setCommentsOpen] = useState(false);

  // Sheet-open side effects: lock page scroll + hide the mobile pill nav
  // (CSS reacts to the body class) + Esc to dismiss. Cleanup on close
  // unlocks scroll and pops the nav back up.
  //
  // STICKINESS: `nav-anim` (which enables the slide transition) is added
  // ONLY around REAL sheet toggles — never on the watch page's initial
  // mount, so entering/leaving the watch page never animates the pill. The
  // nav wrapper is plain `fixed bottom-0` (see components/mobile-nav.tsx —
  // animex.one exact), so scroll/URL-bar dynamics can never detach it;
  // this transform transition exists solely for the comments sheet slide
  // of the INNER nav element.
  const navAnimMounted = useRef(false);
  useEffect(() => {
    const firstRun = !navAnimMounted.current;
    navAnimMounted.current = true;
    if (!firstRun) document.body.classList.add("nav-anim");
    const animTimer = setTimeout(() => document.body.classList.remove("nav-anim"), 500);
    if (commentsOpen) {
      document.body.classList.add("comments-sheet-open");
    } else {
      document.body.classList.remove("comments-sheet-open");
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCommentsOpen(false);
    };
    if (commentsOpen) window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(animTimer);
      document.body.classList.remove("comments-sheet-open");
      document.body.classList.remove("nav-anim");
      window.removeEventListener("keydown", onKey);
    };
  }, [commentsOpen]);

  // ── Preferred title language (settings) ───────────────────────────────────
  const displayTitle = useMemo(() => {
    const d = animeDetails as
      | { title?: string | null; romaji?: string | null; titleNative?: string | null }
      | undefined
      | null;
    const english = d?.title ?? null;
    const romaji = d?.romaji ?? null;
    const native = d?.titleNative ?? null;
    if (settings.titleLanguage === "romaji") return romaji || english || "—";
    if (settings.titleLanguage === "japanese") return native || romaji || english || "—";
    return english || romaji || native || "—";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animeDetails, settings.titleLanguage]);

  return (
    <>
    <div className="flex flex-col lg:flex-row w-full lg:h-[calc(100dvh-3.5rem)] overflow-hidden bg-background">

      {/* ── Left: Player + Controls ─────────────────────────────────────── */}
      <div className="flex-1 flex flex-col min-w-0 overflow-x-hidden overflow-y-auto">

        {/* Player */}
        {/* PERF: CSS containment on the player container — prevents layout
            thrashing when the video player initializes and reflows. The
            player's internal layout changes don't bubble up to the rest of
            the page, so the post-transition "settle" lag is reduced.
            Pure CSS — no animation changes. */}
        <div
          className="w-full bg-black shrink-0 relative"
          style={{ contain: "layout style paint" }}
        >

          {/* NOTE: StreamProgressBar (the red bar that animated across the top
              of the player during loading) was REMOVED here per user request.
              The user wanted only the TVDB logo overlay during loading — no
              other red loading indicators anywhere on the watch page. */}

          <AnimatePresence>
            {switchNotice && (
              <motion.div
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                className="absolute top-2 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-1.5 bg-black/85 border border-primary/40 text-white/90 text-[11px] font-semibold rounded-sm shadow-lg backdrop-blur-sm whitespace-nowrap"
              >
                <span>{switchNotice}</span>
                <button
                  onClick={() => setSwitchNotice(null)}
                  className="text-white/40 hover:text-white transition-colors"
                >
                  <X className="w-3 h-3" />
                </button>
              </motion.div>
            )}
          </AnimatePresence>
          <div className="w-full aspect-video">
            <AnimatePresence mode="wait">
              {!selectedEpisodeId ? (
                <motion.div key="no-ep" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-white/20">
                  <Play className="w-16 h-16" />
                  <p className="text-sm font-bold tracking-widest uppercase">Select an episode</p>
                </motion.div>

              ) : streamError || (!streamLoading && !streamFetching && !stream?.streamUrl) ? (
                <motion.div key="error" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="absolute inset-0 flex flex-col items-center justify-center gap-4">
                  <AlertCircle className="w-12 h-12 text-destructive" />
                  <div className="text-center">
                    <p className="font-bold text-lg mb-1 text-destructive">Stream Unavailable</p>
                    <p className="text-white/40 text-sm">Try another server or episode.</p>
                  </div>
                </motion.div>
              ) : stream?.switchedProvider ? (
                // Backend couldn't get a stream from the requested provider and
                // fell back silently — we refuse to play the fallback and instead
                // tell the user this server is down, letting THEM choose to switch.
                (() => {
                  const requestedLabel = PROVIDER_TABS.find((t) => t.id === activeProvider)?.label ?? activeProvider;
                  const fallbackId = stream.provider as ProviderId | undefined;
                  const fallbackTab = fallbackId ? PROVIDER_TABS.find((t) => t.id === fallbackId) : null;
                  return (
                    <motion.div key="switched" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center">
                      <AlertCircle className="w-12 h-12 text-foreground/60" />
                      <div>
                        <p className="font-bold text-lg mb-1 text-white/90">{requestedLabel} is unavailable right now.</p>
                        <p className="text-white/40 text-sm">Please select another server below.</p>
                      </div>
                      {fallbackTab && (
                        <button
                          onClick={() => setActiveProvider(fallbackTab.id)}
                          className="px-5 py-2.5 bg-primary hover:bg-primary/80 text-primary-foreground text-sm font-black uppercase tracking-widest rounded-sm transition-colors"
                        >
                          Switch to {fallbackTab.label}
                        </button>
                      )}
                    </motion.div>
                  );
                })()
              ) : (
                // ── MAIN PLAYER STATE ────────────────────────────────────────────
                // Covers BOTH:
                //   a) streamLoading/streamFetching (stream URL not yet resolved)
                //   b) stream URL resolved, iframe/video is loading
                //
                // ONE SINGLE key for both states → no remount, no flicker.
                // The logo overlay is the same component, conditionally shown
                // based on a unified "still loading" check below.
                <motion.div
                  key="player"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.3 }}
                  className="absolute inset-0"
                >
                  {/* Render the iframe/video if we have a stream URL.
                      Embed URLs point at our own /koto.to relay page —
                      a same-origin iframe whose inner (megaplay) iframe sends
                      a whitelisted-domain referrer so the CDN skips ads; the
                      upstream domain never shows in the address bar. If we
                      don't have a URL yet, the area stays black (covered by
                      the logo overlay below). */}
                  {stream?.streamUrl && stream.isEmbed && (
                    <iframe
                      src={serverUrl(stream.streamUrl)}
                      className="w-full h-full border-0"
                      allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                      allowFullScreen
                      referrerPolicy="origin"
                      onLoad={() => setIframeLoaded(true)}
                    />
                  )}
                  {stream?.streamUrl && !stream.isEmbed && (
                    <VideoPlayer
                      ref={playerRef}
                      streamUrl={stream.streamUrl}
                      poster={stream.artworkUrl ?? animeDetails?.bannerUrl ?? animeDetails?.posterUrl}
                      title={displayTitle}
                      skipTimes={skipTimes ?? null}
                      autoPlay={settings.autoPlay}
                      playbackRate={settings.playbackSpeed}
                      autoSkip={settings.autoSkipIntro}
                      onEnded={() => {
                        // AniList: the episode finished — push progress before
                        // anything else (auto-next may swap the episode).
                        anilistSyncFnRef.current();
                        // Auto Next Episode (settings) — roll straight into
                        // the next AIRED episode when the current one ends.
                        if (settings.autoNextEpisode && nextEp) selectEpisode(nextEp.id);
                      }}
                      onDurationChange={setVideoDuration}
                    />
                  )}

                  {/* SINGLE LOGO OVERLAY ─────────────────────────────────────────
                      Mounts ONCE, stays in place through the entire loading
                      sequence. No flicker, no upar-neeche.

                      Animation: just4anime-style LEFT-TO-RIGHT CLIP-PATH WIPE
                      (their "RipplesLoader", decoded from their bundles):
                        - Logo is split into TWO layered copies:
                          1. Bottom layer: dim version (opacity 0.4)
                          2. Top layer: bright version (opacity 1.0) revealed
                             by clip-path: inset(0 100% 0 0) → inset(0 0% 0 0)
                        - The bright copy sweeps across the dim logo from
                          left to right every 0.6s, linear, infinite — a
                          bright wipe lighting the logo up left → right, over
                          and over, exactly while sources are resolving
                        - Logo itself stays STATIC (no scale, no up-down)

                      Visibility condition (unified):
                        - We're fetching the stream URL (streamLoading || streamFetching), OR
                        - We have an embed stream URL but the iframe hasn't fired onLoad yet, OR
                        - The minimum display time (LOGO_MIN_DISPLAY_MS = 3.5s) has NOT yet
                          elapsed since the overlay first appeared.

                      z-20 + pointer-events-none so it sits above the iframe
                      but never blocks user clicks. */}
                  <AnimatePresence>
                    {(
                      // Still fetching the stream URL from backend.
                      // (streamFetching intentionally excluded — background
                      // refetches must NOT flash the overlay over playing video)
                      streamLoading ||
                      // OR stream URL is ready but iframe is still loading
                      (stream?.isEmbed && !iframeLoaded)
                    ) ? (
                      // Loading is still in progress — show overlay
                      <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.45, ease: "easeOut" }}
                        className="absolute inset-0 bg-black flex items-center justify-center z-20 pointer-events-none"
                      >
                        {logoUrl ? (
                          // Logo with left-to-right wipe reveal.
                          // SIZE — compact (user-requested extra shrink): the wrapper is a
                          // % of the player box with a px cap (≤480px: 58% /
                          // 115px · ≤768px: 48% / 160px · desktop: 30% /
                          // 230px) — small, centered, tidy. Both img copies
                          // fill the wrapper (w-full h-auto) so the dim and
                          // bright layers stay pixel-identical.
                          <div className="relative w-[48%] max-w-[160px] max-[480px]:w-[58%] max-[480px]:max-w-[115px] md:w-[30%] md:max-w-[230px]">
                            {/* Bottom layer: DIM version of the logo */}
                            <motion.img
                              key={`${logoUrl}-dim`}
                              src={logoUrl}
                              alt=""
                              aria-hidden="true"
                              initial={{ opacity: 0, filter: "blur(8px)" }}
                              animate={{ opacity: 0.4, filter: "blur(0px)" }}
                              transition={{ duration: 0.5, ease: "easeOut" }}
                              className="w-full h-auto max-h-[24vh] object-contain"
                              onError={(e) => {
                                (e.currentTarget as HTMLImageElement).style.display = "none";
                              }}
                            />
                            {/* Top layer: BRIGHT version, revealed by a
                                left→right clip-path wipe (just4anime's
                                RipplesLoader rhythm): fully hidden at
                                inset(0 100% 0 0), fully revealed at
                                inset(0 0% 0 0), 0.6s linear infinite. */}
                            <div
                              className="absolute inset-0 pointer-events-none"
                              style={{ animation: "logo-wipe 0.6s linear infinite" }}
                            >
                              <motion.img
                                key={`${logoUrl}-bright`}
                                src={logoUrl}
                                alt=""
                                aria-hidden="true"
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                transition={{ duration: 0.5, ease: "easeOut", delay: 0.1 }}
                                className="w-full h-auto max-h-[24vh] object-contain"
                                onError={(e) => {
                                  (e.currentTarget as HTMLImageElement).style.display = "none";
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          // No logo available — show a subtle pulsing dot
                          <motion.div
                            className="w-2.5 h-2.5 rounded-full bg-white/40"
                            animate={{
                              opacity: [0.3, 0.9, 0.3],
                            }}
                            transition={{
                              duration: 1.6,
                              repeat: Infinity,
                              ease: "easeInOut",
                            }}
                          />
                        )}
                      </motion.div>
                    ) : logoMountedAt && !logoReadyToHide ? (
                      // Loading is technically done (iframe loaded + stream URL
                      // resolved), but we haven't yet hit the minimum display
                      // time — keep the overlay up so the user sees the
                      // wipe-reveal logo for at least LOGO_MIN_DISPLAY_MS (3s).
                      // The iframe/video is rendering underneath but the overlay
                      // sits on top (z-20) and is pointer-events-none, so playback
                      // can already begin in the background.
                      <motion.div
                        initial={{ opacity: 1 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.45, ease: "easeOut" }}
                        className="absolute inset-0 bg-black flex items-center justify-center z-20 pointer-events-none"
                      >
                        {logoUrl ? (
                          <div className="relative w-[48%] max-w-[160px] max-[480px]:w-[58%] max-[480px]:max-w-[115px] md:w-[30%] md:max-w-[230px]">
                            <img
                              src={logoUrl}
                              alt=""
                              aria-hidden="true"
                              className="w-full h-auto max-h-[24vh] object-contain"
                              style={{ opacity: 0.4 }}
                              onError={(e) => {
                                (e.currentTarget as HTMLImageElement).style.display = "none";
                              }}
                            />
                            <div
                              className="absolute inset-0 pointer-events-none"
                              style={{ animation: "logo-wipe 0.6s linear infinite" }}
                            >
                              <img
                                src={logoUrl}
                                alt=""
                                aria-hidden="true"
                                className="w-full h-auto max-h-[24vh] object-contain"
                                onError={(e) => {
                                  (e.currentTarget as HTMLImageElement).style.display = "none";
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          <motion.div
                            className="w-2.5 h-2.5 rounded-full bg-white/40"
                            animate={{
                              opacity: [0.3, 0.9, 0.3],
                            }}
                            transition={{
                              duration: 1.6,
                              repeat: Infinity,
                              ease: "easeInOut",
                            }}
                          />
                        )}
                      </motion.div>
                    ) : null}
                  </AnimatePresence>

                  {/* NO WATCHDOG OVERLAY — removed per user request.
                      The user wanted "simple" error handling: if the iframe
                      errors out, the backend's embed-proxy route already
                      returns a branded error page that the iframe will
                      display. No artificial 15s timer, no fake "Stream
                      Unavailable" UI. */}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Controls Bar */}
        <div className="shrink-0 px-4 sm:px-5 py-3.5 bg-surface border-b border-border/60 flex flex-col gap-3">

          {/* Row 1: Back + Title + Ep */}
          <div className="flex items-center gap-3 min-w-0">
            <Link
              href={`/anime/${id}`}
              className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-foreground/5 border border-foreground/10 text-foreground/70 hover:text-foreground hover:bg-foreground/10 hover:border-foreground/20 transition-all text-xs font-bold uppercase tracking-widest rounded-sm whitespace-nowrap"
            >
              <ChevronLeft className="w-3.5 h-3.5" /> Details
            </Link>
            <div className="flex-1 min-w-0">
              <p className="text-foreground font-bold text-sm leading-snug line-clamp-2">{displayTitle}</p>
              <div className="flex items-center gap-2 mt-0.5">
                {currentEp && (
                  <span className="text-primary text-xs font-bold">
                    Episode {currentEp.number}{currentEp.number2 ? `–${currentEp.number2}` : ""}
                  </span>
                )}
                {currentEp?.filler && (
                  <span className="px-1 py-0.5 bg-foreground/10 text-foreground/70 text-[9px] font-black uppercase tracking-widest rounded-sm">Filler</span>
                )}
                {/* Next episode countdown — capsule style with live clock.
                    Accent-colored: follows the color picked in the
                    customization (settings) menu. */}
                {episodesData?.nextAiring && (
                  <span className="inline-flex items-center gap-0 rounded-full bg-primary/15 overflow-hidden ring-1 ring-inset ring-primary/30">
                    <span className="px-2 py-0.5 bg-primary text-primary-foreground text-[9px] font-black uppercase tracking-wide">
                      EP {episodesData.nextAiring.episode}
                    </span>
                    <span className="w-px h-3 bg-primary/40" />
                    <span className="flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold tabular-nums text-primary">
                      <span className="w-1 h-1 rounded-full bg-primary animate-pulse" />
                      {formatCountdown(Math.max(0, episodesData.nextAiring.airsAt - now))}
                    </span>
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Row 2: Lang + Quality + Prev/Next */}
          <div className="flex items-center gap-2 flex-wrap">

            {/* Audio (language) selector — the PRIMARY control now: pick the
                audio and the server follows automatically. The label shows
                which server is serving the current track (the "indicator"
                the user asked for), so a Hindi pick visibly reads
                "HINDI · LIME" without opening anything. */}
            {stream?.streamUrl && (
              <button
                onClick={() => setShowAudioModal(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 border bg-foreground/[0.04] border-foreground/10 text-foreground/70 hover:text-foreground hover:border-foreground/25 text-[10px] font-black uppercase tracking-widest rounded-sm transition-all"
              >
                <Headphones className="w-3.5 h-3.5" />
                {/* Use currentAudioOptions (active provider only) so the label
                    never falsely claims "English Dub" when the active provider
                    only has Japanese. */}
                {getAudioLabel(activeLang, currentAudioOptions, stream.isHardSub)}
                <span className="text-foreground/25">·</span>
                <span className="text-primary/90">{PROVIDER_TABS.find((t) => t.id === activeProvider)?.label ?? activeProvider}</span>
                <ChevronDown className="w-3 h-3 text-foreground/45" />
              </button>
            )}

            {/* Server (provider) selector — compact popup trigger, mirrors
                the Season selector pattern instead of a flat tab row. Only
                the chosen provider is ever fetched; picking one here closes
                the sheet and switches instantly. */}
            <button
              onClick={() => setShowProviderModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 border bg-foreground/[0.04] border-foreground/10 text-foreground/70 hover:text-foreground hover:border-foreground/25 text-[10px] font-black uppercase tracking-widest rounded-sm transition-all"
            >
              <Menu className="w-3.5 h-3.5" />
              {PROVIDER_TABS.find((t) => t.id === activeProvider)?.label ?? activeProvider}
              <ChevronDown className="w-3 h-3 text-foreground/45" />
            </button>

            {/* Prev / Next */}
            <div className="flex items-center gap-1 ml-auto">
              <button
                disabled={!prevEp}
                onClick={() => prevEp && selectEpisode(prevEp.id)}
                title="Previous Episode"
                className="w-8 h-8 flex items-center justify-center bg-foreground/[0.04] border border-foreground/10 text-foreground disabled:opacity-20 disabled:cursor-not-allowed hover:bg-primary hover:border-primary hover:text-primary-foreground transition-all rounded-sm"
              >
                <SkipBack className="w-3.5 h-3.5" />
              </button>
              <button
                disabled={!nextEp}
                onClick={() => nextEp && selectEpisode(nextEp.id)}
                title="Next Episode"
                className="w-8 h-8 flex items-center justify-center bg-foreground/[0.04] border border-foreground/10 text-foreground disabled:opacity-20 disabled:cursor-not-allowed hover:bg-primary hover:border-primary hover:text-primary-foreground transition-all rounded-sm"
              >
                <SkipForward className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* ── Community comments — trigger card below the controls.
            Structure unchanged (icon + Comments + episode + chevron); the
            background is now a grey frosted-glass surface (miruro-style) so
            the card POPS from the page background instead of blending in.
            Tapping opens the half-screen sheet — the TAC widget's own
            sign-in ("Connect") lives inside it. */}
        <div className="shrink-0 px-4 sm:px-5 py-4">
          <button
            onClick={() => setCommentsOpen(true)}
            aria-haspopup="dialog"
            className="w-full flex items-center gap-2.5 px-4 py-3.5 text-left rounded-xl bg-foreground/[0.07] ring-1 ring-foreground/[0.14] backdrop-blur-md shadow-[0_10px_30px_rgba(0,0,0,0.35)] hover:bg-foreground/[0.11] hover:ring-foreground/25 active:scale-[0.99] transition-all"
          >
            <MessageSquare className="w-4 h-4 text-primary shrink-0" />
            <span className="font-display font-black text-[0.95rem] text-foreground">
              Comments
            </span>
            <span className="hidden sm:block min-w-0 flex-1 truncate text-[11px] font-bold text-foreground/50">
              Episode {currentEp?.number ?? "—"}
              {animeDetails ? ` · ${displayTitle}` : ""}
            </span>
            <span className="flex-1 sm:hidden" aria-hidden />
            <ChevronDown className="w-4 h-4 text-foreground/45 shrink-0" />
          </button>
        </div>
      </div>

      {/* ── Right: Episode Sidebar ──────────────────────────────────────── */}
      <div className="w-full lg:w-[340px] xl:w-[380px] shrink-0 border-t lg:border-t-0 lg:border-l border-border/60 bg-surface/60 flex flex-col h-[65vh] lg:h-full">

        {/* Sidebar header */}
        <div className="px-4 py-3.5 border-b border-foreground/[0.08] bg-foreground/[0.04] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Tv2 className="w-4 h-4 text-primary shrink-0" />
            <h2 className="font-display font-black text-base text-foreground truncate flex-1">
              {displayTitle || "Episodes"}
            </h2>
            <span className="text-xs font-bold text-foreground/45 shrink-0">
              {airedEpisodes.length} EP{airedEpisodes.length !== 1 ? "S" : ""}
            </span>
          </div>
        </div>

        {/* Season selector — tap to open full-screen modal */}
        {seasons.length > 1 && (
          <div className="px-3 py-2 border-b border-foreground/[0.08] bg-foreground/[0.02] shrink-0">
            <button
              onClick={() => setShowSeasonModal(true)}
              className="w-full flex items-center justify-between px-3 py-2 bg-foreground/[0.04] border border-foreground/[0.08] hover:bg-foreground/[0.08] hover:border-primary/30 transition-all rounded-sm text-left group"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Layers className="w-3.5 h-3.5 text-primary shrink-0" />
                <span className="text-[11px] font-bold text-foreground/70 truncate group-hover:text-foreground transition-colors">
                  {seasons.find(s => s.isCurrent)?.title ?? seasons[0]?.title ?? "Season 1"}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0 ml-2">
                <span className="text-[9px] font-black text-foreground/40 uppercase tracking-widest">{seasons.length} Seasons</span>
                <ChevronDown className="w-3.5 h-3.5 text-foreground/40 group-hover:text-foreground/55 transition-colors" />
              </div>
            </button>
          </div>
        )}

        {/* Batch range selector */}
        {batches.length > 1 && (
          <div className="px-2.5 py-2 border-b border-foreground/[0.08] bg-foreground/[0.02] shrink-0 flex gap-1.5 overflow-x-auto no-scrollbar">
            {batches.map((batch, i) => {
              const first = batch[0]!.number;
              const last = batch[batch.length - 1]!.number;
              const isActive = i === activeBatchIdx;
              return (
                <button
                  key={i}
                  onClick={() => setActiveBatchIdx(i)}
                  className={cn(
                    "px-2.5 py-1.5 text-[9px] font-black uppercase tracking-widest whitespace-nowrap rounded-sm transition-all border shrink-0",
                    isActive
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-transparent text-foreground/50 border-foreground/10 hover:text-foreground hover:border-foreground/25"
                  )}
                >
                  {first}–{last}
                </button>
              );
            })}
          </div>
        )}

        {/* Episode list — layout from settings: List (thumbnailed rows,
            the default), Minimal (compact rows, no thumbnails), Grid (number
            grid, j4a-style). */}
        <div
          ref={sidebarRef}
          className={cn(
            "flex-1 overflow-y-auto custom-scrollbar p-2",
            settings.episodeLayout === "grid" ? "grid grid-cols-5 sm:grid-cols-6 gap-1 content-start" : "space-y-1",
          )}
        >
          {episodesLoading ? (
            <div className={cn("p-1", settings.episodeLayout === "grid" ? "col-span-full grid grid-cols-5 sm:grid-cols-6 gap-1" : "flex flex-col gap-1.5")}>
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className={cn("w-full shimmer rounded-sm", settings.episodeLayout === "grid" ? "h-9" : "h-[70px]")} />
              ))}
            </div>
          ) : episodesError ? (
            <div className="flex items-center justify-center h-32 text-sm text-destructive font-bold">
              Failed to load episodes.
            </div>
          ) : activeBatch.length === 0 ? (
            <div className="flex items-center justify-center h-32 text-sm text-muted-foreground">
              No episodes found.
            </div>
          ) : (
            activeBatch.map((ep) => {
              const isSelected = selectedEpisodeId === ep.id;
              const aired = isEpisodeAired(ep);
              const epTitle = ep.title || `Episode ${ep.number}${ep.number2 ? `–${ep.number2}` : ""}`;

              // ── GRID layout — compact number grid (j4a "Grid" mode) ──────
              if (settings.episodeLayout === "grid") {
                return (
                  <button
                    key={ep.id}
                    ref={isSelected ? activeEpRef : undefined}
                    onClick={() => aired && selectEpisode(ep.id)}
                    onPointerEnter={() => aired && !isSelected && prefetchEpisodeStream(ep.id)}
                    disabled={!aired}
                    title={!aired ? "Not yet aired" : `${epTitle}${ep.filler ? " (filler)" : ""}`}
                    className={cn(
                      "h-9 rounded-sm text-xs font-bold tabular-nums transition-all border",
                      !aired
                        ? "opacity-40 cursor-not-allowed border-transparent text-foreground/40"
                        : isSelected
                        ? "bg-primary text-primary-foreground border-primary shadow-lg shadow-primary/25"
                        : "bg-foreground/[0.04] border-foreground/10 text-foreground/65 hover:bg-foreground/[0.1] hover:text-foreground hover:border-foreground/25",
                    )}
                  >
                    {ep.number}
                  </button>
                );
              }

              // ── MINIMAL layout — compact rows, no thumbnails ──────────────
              if (settings.episodeLayout === "minimal") {
                return (
                  <button
                    key={ep.id}
                    ref={isSelected ? activeEpRef : undefined}
                    onClick={() => aired && selectEpisode(ep.id)}
                    onPointerEnter={() => aired && !isSelected && prefetchEpisodeStream(ep.id)}
                    disabled={!aired}
                    title={!aired ? "Not yet aired" : epTitle}
                    className={cn(
                      "flex items-center gap-2.5 px-2.5 py-2 w-full text-left transition-all relative rounded-sm overflow-hidden border group",
                      !aired
                        ? "opacity-40 cursor-not-allowed bg-transparent border-transparent"
                        : isSelected
                        ? "bg-foreground/[0.08] border-foreground/10"
                        : "bg-transparent border-transparent hover:bg-foreground/[0.04] hover:border-foreground/[0.08]"
                    )}
                  >
                    {isSelected && <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-primary" />}
                    <span className={cn(
                      "text-[9px] font-black px-1.5 py-0.5 rounded-sm tracking-widest shrink-0",
                      isSelected ? "bg-primary text-primary-foreground" : "bg-foreground/10 text-foreground/65"
                    )}>
                      EP {ep.number}
                    </span>
                    <span className={cn(
                      "flex-1 min-w-0 truncate text-[11px] font-semibold leading-snug",
                      !aired ? "text-foreground/45" : isSelected ? "text-foreground" : "text-foreground/60 group-hover:text-foreground/85"
                    )}>
                      {epTitle}
                    </span>
                    {ep.filler && (
                      <span className="text-[8px] font-black text-foreground/70 bg-foreground/10 px-1 py-0.5 rounded-sm tracking-widest shrink-0">FILLER</span>
                    )}
                    {aired && (
                      <span className="flex items-center gap-1 shrink-0">
                        {ep.hasSub !== false && <span className="text-[8px] text-foreground/45 font-bold uppercase tracking-widest">Sub</span>}
                        {ep.hasSub !== false && ep.hasDub !== false && <span className="text-[9px] text-foreground/25">·</span>}
                        {ep.hasDub !== false && <span className="text-[8px] text-foreground/45 font-bold uppercase tracking-widest">Dub</span>}
                      </span>
                    )}
                  </button>
                );
              }

              // ── LIST layout (default) — thumbnailed rows ──────────────────
              return (
                <button
                  key={ep.id}
                  ref={isSelected ? activeEpRef : undefined}
                  onClick={() => aired && selectEpisode(ep.id)}
                  onPointerEnter={() => aired && !isSelected && prefetchEpisodeStream(ep.id)}
                  disabled={!aired}
                  title={!aired ? "Not yet aired" : undefined}
                  // NOTE: no per-item content-visibility here on purpose. Batches
                  // already cap the list at 100 small rows; culling tiny rows
                  // individually caused relayout hitches + scrollbar jumps when
                  // scrolling up/down (the reported "scroll glitch/lag").
                  className={cn(
                    "flex gap-3 p-2 w-full text-left transition-all relative rounded-sm overflow-hidden border group",
                    !aired
                      ? "opacity-40 cursor-not-allowed bg-transparent border-transparent"
                      : isSelected
                      ? "bg-foreground/[0.08] border-foreground/10"
                      : "bg-transparent border-transparent hover:bg-foreground/[0.04] hover:border-foreground/[0.08]"
                  )}
                >
                  {/* Active indicator */}
                  {isSelected && (
                    <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-primary" />
                  )}

                  {/* Thumbnail — 16:9 episode screenshot or anime poster fallback */}
                  <div className="w-[88px] shrink-0 aspect-video bg-foreground/5 overflow-hidden relative rounded-sm border border-foreground/[0.08] shadow-md">
                    {(ep.thumbnail || animeDetails?.posterUrl) && (
                      <img
                        src={ep.thumbnail || cardPoster(animeDetails?.posterUrl ?? "")}
                        loading="lazy"
                        decoding="async"
                        ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
                        onLoad={(e) => e.currentTarget.classList.add("img-loaded")}
                        className={cn(
                          "img-fade w-full h-full object-cover transition-transform duration-500",
                          isSelected ? "scale-105" : "group-hover:scale-110"
                        )}
                        alt=""
                      />
                    )}
                    {!aired && (
                      <div className="absolute inset-0 bg-black/60 flex items-center justify-center">
                        <Lock className="w-3 h-3 text-white/40" />
                      </div>
                    )}
                    {aired && isSelected && (
                      <div className="absolute inset-0 bg-primary/20 flex items-center justify-center">
                        <Play className="w-4 h-4 fill-white text-white" />
                      </div>
                    )}
                    {aired && !isSelected && (
                      <div className="absolute inset-0 bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                        <Play className="w-4 h-4 fill-white text-white" />
                      </div>
                    )}
                  </div>

                  {/* Info */}
                  <div className="flex-1 min-w-0 flex flex-col justify-center py-0.5">
                    <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                      <span className={cn(
                        "text-[9px] font-black px-1.5 py-0.5 rounded-sm tracking-widest shrink-0",
                        isSelected ? "bg-primary text-primary-foreground" : "bg-foreground/10 text-foreground/65"
                      )}>
                        EP {ep.number}
                      </span>
                      {ep.filler && (
                        <span className="text-[9px] font-black text-foreground/70 bg-foreground/10 px-1.5 py-0.5 rounded-sm tracking-widest">
                          FILLER
                        </span>
                      )}
                      {!aired && ep.airsAt && (
                        /* Next episode: live countdown */
                        <span className="flex items-center gap-0.5 text-[9px] font-black text-foreground/70 bg-foreground/10 px-1.5 py-0.5 rounded-sm tracking-widest">
                          <Clock className="w-2 h-2" />
                          {formatCountdown(Math.max(0, ep.airsAt - now))}
                        </span>
                      )}
                      {!aired && !ep.airsAt && (
                        <span className="flex items-center gap-0.5 text-[9px] font-black text-foreground/45 bg-foreground/5 px-1.5 py-0.5 rounded-sm tracking-widest">
                          <Lock className="w-2 h-2" /> NOT YET AIRED
                        </span>
                      )}
                    </div>
                    <p className={cn(
                      "text-[11px] font-semibold leading-snug transition-colors",
                      !aired ? "text-foreground/45" : isSelected ? "text-foreground" : "text-foreground/60 group-hover:text-foreground/85"
                    )}>
                      {ep.title || `Episode ${ep.number}${ep.number2 ? `–${ep.number2}` : ""}`}
                    </p>
                    {aired && (
                      <div className="flex items-center gap-1 mt-0.5">
                        {ep.hasSub !== false && <span className="text-[9px] text-foreground/45 font-bold uppercase tracking-widest">Sub</span>}
                        {ep.hasSub !== false && ep.hasDub !== false && <span className="text-[10px] text-foreground/25">·</span>}
                        {ep.hasDub !== false && <span className="text-[9px] text-foreground/45 font-bold uppercase tracking-widest">Dub</span>}
                      </div>
                    )}
                  </div>
                </button>
              );
            })
          )}
          {!episodesLoading && !episodesError && activeBatch.length > 0 && (
            <p className="text-center text-[10px] font-black uppercase tracking-widest text-foreground/30 py-4">
              You reached the end
            </p>
          )}
        </div>
      </div>
    </div>

    {/* ── Audio Modal (bottom-sheet) ──────────────────────────────────── */}
    {createPortal(
      <AnimatePresence>
        {showAudioModal && (
          <motion.div
            className="fixed inset-0 z-[200] flex items-end justify-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            <div
              className="absolute inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => setShowAudioModal(false)}
            />
            <motion.div
              className="relative w-full max-w-md bg-popover rounded-t-2xl flex flex-col z-10 overflow-hidden"
              style={{ maxHeight: "min(70dvh, 420px)" }}
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 32, stiffness: 300 }}
            >
              <div className="flex items-center justify-between px-5 py-4 border-b border-foreground/[0.08] shrink-0">
                <div className="flex items-center gap-2">
                  <Headphones className="w-4 h-4 text-primary" />
                  <span className="font-black text-base text-foreground">Audio</span>
                  <span className="text-xs text-foreground/45 font-bold ml-1">server switches automatically</span>
                </div>
                <button
                  onClick={() => setShowAudioModal(false)}
                  className="w-8 h-8 flex items-center justify-center rounded-full bg-foreground/[0.06] hover:bg-foreground/[0.12] text-foreground/55 hover:text-foreground transition-all"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="overflow-y-auto flex-1 p-2">
                {/* ── AUDIO MODAL — shows every language ANY server has ──────
                    The list is the union across ALL servers (mergedAudioOptions)
                    so Hindi (which lives on the Lime/AnimeDekho server) is
                    discoverable even while watching on Kiwi. Picking a track
                    the ACTIVE server doesn't carry now AUTO-SWITCHES to a
                    server that does (audio-first, j4a-style) — no prompt, no
                    hunting. Each row carries a server chip showing which
                    server serves (or would serve) that track, tinted when
                    picking it would hop servers.

                    Labels come from each provider's own probe:
                      sub  → "Japanese"   · dub → "English"
                      hin  → "Hindi" (AnimeDekho/Lime)
                      hsub → "Japanese (H-Sub)" (only AniNico ever had this)

                    While the probe is in-flight, show a "Loading audio
                    options…" hint instead of placeholders — the stream itself
                    does NOT wait for this probe, so Japanese still launches
                    instantly via selectedLang="sub" before the modal opens. */}

                {(() => {
                  // Probe in-flight and NOTHING has landed yet: show a subtle
                  // loading hint instead of false options.
                  if (mergedAudioOptions.length === 0) {
                    return (
                      <div className="px-4 py-3">
                        <p className="text-foreground/45 text-[11px] font-semibold">
                          Loading audio options…
                        </p>
                      </div>
                    );
                  }

                  // Stable order: Japanese first, then English, then the
                  // Indian/Asian languages, H-Sub last (shared AUDIO_ORDER).
                  const sorted = [...mergedAudioOptions].sort(
                    (a, b) => AUDIO_ORDER.indexOf(a.code) - AUDIO_ORDER.indexOf(b.code)
                  );

                  return (
                    <div>
                      {sorted.map(({ code, label }) => {
                        const isActive = activeLang === code;
                        // Trust the backend's label, but fall back to the same
                        // hardcoded mapping in case the backend omits a label.
                        const displayLabel =
                          label ||
                          (code === "sub"  ? "Japanese"
                          : code === "dub"  ? "English"
                          : code === "hin"  ? "Hindi"
                          : code === "hsub" ? "Japanese (H-Sub)"
                          : code.charAt(0).toUpperCase() + code.slice(1));
                        // Server indicator — which server serves (or WOULD
                        // serve, if picked) this track. Same resolution rule
                        // as selectAudio itself, so the chip never lies.
                        const activeHas = (audioOptionsByProvider[activeProvider] ?? []).some(
                          (o) => o.code === code
                        );
                        const rowProvider: ProviderId = activeHas
                          ? activeProvider
                          : (pickProviderForAudio(code) ?? activeProvider);
                        const rowServer =
                          PROVIDER_TABS.find((t) => t.id === rowProvider)?.label ?? rowProvider;
                        return (
                          <button
                            key={code}
                            onClick={() => selectAudio(code)}
                            className={cn(
                              "w-full flex items-center justify-between px-4 py-3 text-left text-sm font-bold rounded-sm transition-all",
                              isActive
                                ? "bg-primary/15 text-primary"
                                : "text-foreground/65 hover:text-foreground hover:bg-foreground/5"
                            )}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              {displayLabel}
                              <span
                                className={cn(
                                  "px-1.5 py-0.5 rounded-sm text-[9px] font-black uppercase tracking-widest shrink-0",
                                  isActive
                                    ? "bg-primary/20 text-primary"
                                    : rowProvider !== activeProvider
                                      ? "bg-primary/10 text-primary/70"
                                      : "bg-foreground/10 text-foreground/40"
                                )}
                              >
                                {rowServer}
                              </span>
                            </span>
                            {isActive && (
                              <span className="w-2 h-2 rounded-full bg-primary shrink-0" />
                            )}
                          </button>
                        );
                      })}

                      {/* More probes still in flight (typically the Lime/Hindi
                          one on a cold episode): tell the user extra dubs are
                          still being checked — instead of a silently partial
                          list that reads "Hindi isn't available here". */}
                      {anyAudioProbeLoading && (
                        <div className="px-4 py-3 flex items-center gap-2">
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-primary/70 shrink-0" />
                          <span className="text-primary/70 text-[11px] font-semibold">
                            Checking other servers for more audio…
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body
    )}

    {/* ── Server (provider) Modal (bottom-sheet) — mirrors Season modal ── */}
    {createPortal(
      <AnimatePresence>
        {showProviderModal && (
          <motion.div
            className="fixed inset-0 z-[200] flex items-end justify-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            {/* Backdrop */}
            <div
              className="absolute inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => setShowProviderModal(false)}
            />
            {/* Sheet */}
            <motion.div
              className="relative w-full max-w-md bg-popover rounded-t-2xl flex flex-col z-10 overflow-hidden"
              style={{ maxHeight: "min(70dvh, 460px)" }}
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 32, stiffness: 300 }}
            >
            <div className="flex items-center justify-between px-5 py-4 border-b border-foreground/[0.08] shrink-0">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-primary" />
                <span className="font-black text-base text-foreground">Servers</span>
                <span className="text-xs text-foreground/45 font-bold ml-1">{visibleProviderTabs.length} available</span>
              </div>
              <button
                onClick={() => setShowProviderModal(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full bg-foreground/[0.06] hover:bg-foreground/[0.12] text-foreground/55 hover:text-foreground transition-all"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-y-auto flex-1 p-2">
              {visibleProviderTabs.map((tab) => {
                const isActive = activeProvider === tab.id;
                const hasFailed = failedProviders.has(tab.id) && !isActive;
                const options = audioOptionsByProvider[tab.id] ?? [];
                const isHindiServer = tab.id === "hd"; // Lime = AnimeDekho, the Hindi dub server
                // This provider's own audio probe still in flight → its
                // language list would be silently missing/partial (the
                // "Hindi wasn't there until I reopened the list" glitch):
                // show a pulsing "checking" chip instead.
                const tabProbeIdx = PROVIDER_TABS.findIndex((t) => t.id === tab.id);
                const tabProbeLoading = !(audioOptionQueries[tabProbeIdx]?.isFetched ?? false);
                return (
                  <button
                    key={tab.id}
                    onClick={() => {
                      // Manual server pick — the audio follows the server
                      // (inverse of audio-first): keep the current track if
                      // this server carries it, else take its best (Japanese
                      // first). Marked manual so reconciliation never switches
                      // away from a deliberate choice.
                      const opts = audioOptionsByProvider[tab.id] ?? [];
                      if (opts.length > 0 && !opts.some((o) => o.code === selectedLang)) {
                        const best = opts.find((o) => o.code === "sub") ?? opts[0]!;
                        setSelectedLang(best.code);
                      }
                      manualProviderRef.current = tab.id;
                      setActiveProvider(tab.id);
                      setShowProviderModal(false);
                    }}
                    className={cn(
                      "w-full flex items-center justify-between px-4 py-3 text-left text-sm font-bold rounded-sm transition-all",
                      isActive
                        ? "bg-primary/15 text-primary"
                        : hasFailed
                          ? "text-foreground/50 hover:text-foreground hover:bg-foreground/5"
                          : "text-foreground/65 hover:text-foreground hover:bg-foreground/5"
                    )}
                  >
                    <span className="flex items-center gap-2">
                      {tab.recommended && !hasFailed && (
                        <Star className="w-3 h-3 fill-foreground text-foreground shrink-0" />
                      )}
                      {hasFailed && (
                        <AlertCircle className="w-3 h-3 text-foreground/60 shrink-0" />
                      )}
                      {tab.label}
                      {isHindiServer && (
                        <span className="text-[9px] font-black uppercase tracking-widest text-primary/80">
                          HINDI
                        </span>
                      )}
                      {tab.recommended && !hasFailed && (
                        <span className="text-[9px] font-black uppercase tracking-widest text-yellow-500/60">
                          Recommended
                        </span>
                      )}
                      {hasFailed && (
                        <span className="text-[9px] font-black uppercase tracking-widest text-foreground/50">
                          Unavailable
                        </span>
                      )}
                      {!tab.recommended && !hasFailed && tabProbeLoading && (
                        <span className="text-[9px] font-black uppercase tracking-widest text-foreground/30 animate-pulse">
                          checking audio…
                        </span>
                      )}
                      {!tab.recommended && !hasFailed && !tabProbeLoading && options.length > 0 && (
                        <span className="text-[9px] font-black uppercase tracking-widest text-foreground/40">
                          {options.map((o) => o.label).join(" / ")}
                        </span>
                      )}
                    </span>
                    {isActive && (
                      <span className="w-2 h-2 rounded-full bg-primary" />
                    )}
                  </button>
                );
              })}
            </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body
    )}

    {/* ── Season Modal (fullscreen bottom-sheet) ──────────────────────── */}
    {createPortal(
      <AnimatePresence>
        {showSeasonModal && (
          <motion.div
            className="fixed inset-0 z-[200] flex items-end justify-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            {/* Backdrop */}
            <div
              className="absolute inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => setShowSeasonModal(false)}
            />
            {/* Sheet */}
            <motion.div
              className="relative w-full max-w-2xl bg-popover rounded-t-2xl max-h-[82vh] flex flex-col z-10 overflow-hidden"
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 30, stiffness: 280 }}
            >
            {/* Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-foreground/[0.08] shrink-0">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-primary" />
                <span className="font-black text-base text-foreground">Seasons</span>
                <span className="text-xs text-foreground/45 font-bold ml-1">{seasons.length} entries</span>
              </div>
              <button
                onClick={() => setShowSeasonModal(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full bg-foreground/[0.06] hover:bg-foreground/[0.12] text-foreground/55 hover:text-foreground transition-all"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {/* Grid */}
            <div className="overflow-y-auto flex-1 p-4">
              <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-3">
                {seasons.map((s, idx) => (
                  <button
                    key={s.id}
                    onClick={() => {
                      setShowSeasonModal(false);
                      if (!s.isCurrent) navTo(`/watch/${s.id}`);
                    }}
                    className={cn(
                      "group text-left relative rounded-sm overflow-visible",
                      s.isCurrent ? "ring-2 ring-foreground/60 ring-offset-1 ring-offset-popover" : ""
                    )}
                  >
                    <div className="w-full aspect-[2/3] overflow-hidden border border-white/10 rounded-sm relative">
                      <img
                        src={s.posterUrl ?? `https://img.anili.st/media/${s.id}`}
                        alt={s.title}
                        className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                      />
                      {/* Overlay on hover */}
                      {!s.isCurrent && (
                        <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                          <Play className="w-6 h-6 fill-white text-white" />
                        </div>
                      )}
                      {/* Season badge */}
                      <div className={cn(
                        "absolute top-1.5 left-1.5 w-6 h-6 rounded-sm flex items-center justify-center text-[10px] font-black shadow-lg",
                        s.isCurrent ? "bg-primary text-primary-foreground" : "bg-black/70 text-white/80"
                      )}>
                        {idx + 1}
                      </div>
                      {/* NOW badge */}
                      {s.isCurrent && (
                        <div className="absolute top-1.5 right-1.5 px-1 py-0.5 bg-foreground text-background text-[7px] font-black uppercase tracking-widest rounded-sm">
                          NOW
                        </div>
                      )}
                    </div>
                    <p className={cn(
                      "mt-1.5 text-[9px] font-semibold line-clamp-2 leading-tight px-0.5",
                      s.isCurrent ? "text-foreground" : "text-foreground/60 group-hover:text-foreground/85"
                    )}>
                      {s.title}
                    </p>
                  </button>
                ))}
              </div>
            </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body
    )}

    {/* ── Comments Sheet (half-screen bottom popup) ──────────────────────
        miruro-style: rises over the LOWER ~62% of the screen only — the
        video player above it is never covered and keeps playing (the sheet
        is portaled to <body>, so the player subtree is untouched). While
        open, CSS (body.comments-sheet-open) locks page scroll and slides
        the mobile bottom pill nav out; closing (X / Esc) drops the sheet
        and the nav pops back automatically. No dark backdrop — the video
        must stay fully visible per the user's spec. */}
    {createPortal(
      <AnimatePresence>
        {commentsOpen && (
          <motion.div
            key="comments-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Comments"
            className="fixed inset-x-0 bottom-0 z-[80] mx-auto w-full sm:max-w-xl flex flex-col"
            style={{ height: "62dvh" }}
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", damping: 34, stiffness: 340 }}
          >
            <div className="h-full flex flex-col rounded-t-2xl border-t border-foreground/[0.12] bg-background shadow-[0_-16px_48px_rgba(0,0,0,0.6)] overflow-hidden">

              {/* Drag handle (miruro-style affordance) */}
              <div className="pt-2.5 pb-1 flex justify-center shrink-0">
                <div className="h-1 w-10 rounded-full bg-foreground/25" />
              </div>

              {/* Header */}
              <div className="flex items-center gap-2.5 px-4 sm:px-5 py-2.5 border-b border-foreground/[0.08] shrink-0">
                <MessageSquare className="w-4 h-4 text-primary shrink-0" />
                <span className="font-display font-black text-[0.95rem] text-foreground">
                  Comments
                </span>
                <span className="min-w-0 flex-1 truncate text-[11px] font-bold text-foreground/50">
                  Episode {currentEp?.number ?? "—"}
                  {animeDetails ? ` · ${displayTitle}` : ""}
                </span>
                <button
                  onClick={() => setCommentsOpen(false)}
                  aria-label="Close comments"
                  className="w-8 h-8 flex items-center justify-center rounded-full bg-foreground/[0.08] ring-1 ring-foreground/[0.12] text-foreground/70 hover:bg-foreground/[0.16] hover:text-foreground transition-all shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Body — the community widget (its own Connect/sign-in) */}
              <div className="flex-1 overflow-y-auto overscroll-contain px-3 sm:px-4 py-3">
                <TacComments
                  animeId={id}
                  malId={(animeDetails as { malId?: number | null } | undefined)?.malId ?? null}
                  episode={currentEp?.number ?? (Number(episodeIdParam) || 1)}
                  onSeek={(seconds) => {
                    // Comment timestamp tap → seek our vidstack player
                    // (embed/iframe streams have no seekable element — ignore).
                    const p = playerRef.current;
                    if (!p) return;
                    try {
                      p.currentTime = seconds;
                      p.play?.();
                    } catch { /* player not seekable — ignore */ }
                  }}
                />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body
    )}
    </>
  );
}

// ── HLS Video Player (Vidstack) ─────────────────────────────────────────────
//
// A fixed aspect-ratio container + `object-contain` media keeps the layout
// stable no matter what resolution/ratio the current stream is — the
// previous manual <video>+Plyr setup let the control bar's layout shift
// around based on the video's native size, which is what caused the
// floating/misaligned overlay some episodes showed.

interface SkipInterval { start: number; end: number }
interface SkipTimes { op: SkipInterval | null; ed: SkipInterval | null }

// Build a WebVTT chapters blob URL from AniSkip timestamps + video duration.
// Vidstack renders chapter boundaries as visual "crack" dividers in the seekbar.
// Returns a blob: URL (caller is responsible for revoking it via URL.revokeObjectURL).
function buildChaptersBlobUrl(skipTimes: SkipTimes, duration: number): string | null {
  if (!duration || duration < 5) return null;
  if (!skipTimes.op && !skipTimes.ed) return null;

  const fmt = (s: number) => {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = (s % 60).toFixed(3).padStart(6, "0");
    return h > 0
      ? `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${sec}`
      : `${String(m).padStart(2, "0")}:${sec}`;
  };

  type Seg = { start: number; end: number; label: string };
  const segs: Seg[] = [];

  if (skipTimes.op) {
    // Only add a "Cold Open" segment if the OP genuinely starts after the
    // first few seconds — avoids a meaningless 1-second Cold Open segment
    // when AniSkip reports startTime=1 (OP is essentially from the start).
    if (skipTimes.op.start > 3) {
      segs.push({ start: 0, end: skipTimes.op.start, label: "Cold Open" });
    }
    segs.push({ start: skipTimes.op.start, end: skipTimes.op.end, label: "Opening" });
  }

  const mainStart = skipTimes.op?.end ?? 0;
  const mainEnd = skipTimes.ed?.start ?? duration;
  if (mainEnd > mainStart + 1) {
    segs.push({ start: mainStart, end: mainEnd, label: "Episode" });
  }

  if (skipTimes.ed) {
    const edEnd = Math.min(skipTimes.ed.end, duration);
    segs.push({ start: skipTimes.ed.start, end: edEnd, label: "Ending" });
    if (edEnd < duration - 2) {
      segs.push({ start: edEnd, end: duration, label: "Post Credits" });
    }
  }

  if (segs.length === 0) return null;

  const cues = segs
    .map((s) => `${fmt(s.start)} --> ${fmt(s.end)}\n${s.label}`)
    .join("\n\n");

  const blob = new Blob([`WEBVTT\n\n${cues}`], { type: "text/vtt" });
  return URL.createObjectURL(blob);
}

// ── ChaptersTrack ───────────────────────────────────────────────────────────
// Must be a CHILD of <MediaPlayer> so that useMediaState() has access to the
// player context. Calling useMediaState at the VideoPlayer level (which renders
// <MediaPlayer>) would be outside the context boundary → duration always 0.
function ChaptersTrack({
  skipTimes,
  onDurationChange,
}: {
  skipTimes: SkipTimes | null;
  onDurationChange?: (duration: number) => void;
}) {
  const duration = useMediaState("duration");

  // Tell the parent the real episode length so it can refetch skip-times
  // with ?duration= for more accurate AniSkip episodeLength matching.
  useEffect(() => {
    if (duration && duration > 0) onDurationChange?.(duration);
  }, [duration, onDurationChange]);

  // Build the WebVTT blob URL for seekbar chapter dividers ("cracks").
  const chaptersUrl = useMemo(
    () => (skipTimes && duration > 0 ? buildChaptersBlobUrl(skipTimes, duration) : null),
    [skipTimes, duration],
  );

  // Revoke the previous blob URL whenever it changes or the component unmounts.
  useEffect(() => {
    return () => { if (chaptersUrl) URL.revokeObjectURL(chaptersUrl); };
  }, [chaptersUrl]);

  if (!chaptersUrl) return null;
  return <Track kind="chapters" src={chaptersUrl} language="en-US" default />;
}

const VideoPlayer = forwardRef<MediaPlayerInstance, {
  streamUrl: string;
  poster?: string;
  title?: string;
  skipTimes: SkipTimes | null;
  autoPlay?: boolean;
  playbackRate?: number;
  autoSkip?: boolean;
  onEnded?: () => void;
  onDurationChange?: (duration: number) => void;
}>(function VideoPlayer({ streamUrl, poster, title, skipTimes, autoPlay = true, playbackRate = 1, autoSkip = false, onEnded, onDurationChange }, ref) {
  const localRef = useRef<MediaPlayerInstance>(null);

  const setRefs = useCallback((instance: MediaPlayerInstance | null) => {
    (localRef as React.MutableRefObject<MediaPlayerInstance | null>).current = instance;
    if (typeof ref === "function") ref(instance);
    else if (ref) (ref as React.MutableRefObject<MediaPlayerInstance | null>).current = instance;
  }, [ref]);

  // Use our already-installed hls.js instead of Vidstack's default behaviour
  // of dynamically importing it from a CDN at runtime.
  const onProviderChange = useCallback((provider: MediaProviderAdapter | null) => {
    if (isHLSProvider(provider)) {
      provider.library = Hls;
    }
  }, []);

  return (
    <MediaPlayer
      ref={setRefs}
      className="w-full h-full"
      src={{ src: streamUrl, type: "application/x-mpegurl" }}
      poster={poster}
      title={title}
      aspectRatio="16/9"
      playsInline
      crossOrigin
      autoPlay={autoPlay}
      playbackRate={playbackRate}
      onEnded={onEnded}
      onProviderChange={onProviderChange}
    >
      <MediaProvider>
        {/* ChaptersTrack lives inside MediaPlayer so useMediaState works */}
        <ChaptersTrack skipTimes={skipTimes} onDurationChange={onDurationChange} />
      </MediaProvider>
      <DefaultVideoLayout
        icons={defaultLayoutIcons}
        // Override the default buffering spinner (the red spinning circle that
        // appears on top of our logo overlay during stream loading). We
        // replace it with an empty fragment so only OUR logo overlay shows
        // during the load state — the Vidstack player never shows its own
        // spinner. Once the stream is ready, playback just starts.
        slots={{ bufferingIndicator: () => null } as unknown as Record<string, React.ReactNode>}
      />
      <SkipButton skipTimes={skipTimes} autoSkip={autoSkip} />
    </MediaPlayer>
  );
});

// ── Skip intro/outro popup ───────────────────────────────────────────────
//
// Deliberately not a static always-there button: it only appears while
// playback is inside the op/ed window, auto-dismisses after a few seconds,
// and clicking it seeks past the segment. Positioned bottom-right of the
// video itself (Crunchyroll-style) so it works the same in fullscreen and
// normal/half-screen layouts. With the "Auto Skip Intro/Outro" setting on,
// the segment is seeked past automatically (see the autoSkip effect above)
// and this popup stays out of the way.
function SkipButton({ skipTimes, autoSkip = false }: { skipTimes: SkipTimes | null; autoSkip?: boolean }) {
  const currentTime = useMediaState("currentTime");
  const remote = useMediaRemote();
  const [dismissedFor, setDismissedFor] = useState<"op" | "ed" | null>(null);
  const [hidden, setHidden] = useState(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const active: { type: "op" | "ed"; interval: SkipInterval; label: string } | null = useMemo(() => {
    if (!skipTimes) return null;
    if (skipTimes.op && currentTime >= skipTimes.op.start && currentTime < skipTimes.op.end) {
      return { type: "op", interval: skipTimes.op, label: "Skip Intro" };
    }
    if (skipTimes.ed && currentTime >= skipTimes.ed.start && currentTime < skipTimes.ed.end) {
      return { type: "ed", interval: skipTimes.ed, label: "Skip Outro" };
    }
    return null;
  }, [skipTimes, currentTime]);

  // Auto Skip Intro/Outro (settings): the moment playback enters an OP/ED
  // segment, seek straight past it — once per segment (re-entering after a
  // manual rewind skips it again, which is the expected auto-skip behavior).
  useEffect(() => {
    if (autoSkip && active) {
      remote.seek(active.interval.end);
      setDismissedFor(active.type);
      setHidden(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSkip, active]);

  // Reset dismissal once playback leaves the segment, so the popup can
  // show again next time (e.g. rewatching, or the outro on a later ep).
  useEffect(() => {
    if (!active) {
      setDismissedFor(null);
      setHidden(false);
    }
  }, [active]);

  // Auto-dismiss a few seconds after appearing, per segment.
  useEffect(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (active && dismissedFor !== active.type) {
      setHidden(false);
      hideTimerRef.current = setTimeout(() => setHidden(true), 6000);
    }
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [active, dismissedFor]);

  if (!active || dismissedFor === active.type || hidden) return null;

  return (
    <div className="absolute right-3 bottom-20 sm:right-6 sm:bottom-24 z-40 pointer-events-none">
      <motion.button
        key={active.type}
        initial={{ opacity: 0, y: 8, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 8, scale: 0.96 }}
        transition={{ duration: 0.18 }}
        onClick={() => {
          remote.seek(active.interval.end);
          setDismissedFor(active.type);
        }}
        className="pointer-events-auto flex items-center gap-2 px-4 py-2.5 bg-black/80 backdrop-blur-sm border border-white/20 text-white text-sm font-bold tracking-wide hover:bg-primary hover:border-primary hover:text-primary-foreground transition-colors rounded-sm shadow-2xl"
      >
        {active.label}
        <ChevronsRight className="w-4 h-4" />
      </motion.button>
    </div>
  );
}
