import { useParams, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { useState, useEffect, useMemo, useRef } from "react";
import {
  Play, ChevronDown, Star, Tv2, Clapperboard, Clock, TrendingUp, Calendar,
  Users, Layers, Compass, ThumbsUp, ExternalLink, ArrowUpNarrowWide,
  Heart, BookmarkPlus,
} from "lucide-react";
import { cn } from "../lib/utils";
import { apiUrl } from "../lib/api";
import { withClientHeader } from "../lib/custom-fetch";
import { AnimeCardData } from "../components/anime-card";
import { RowSlider } from "../components/row-slider";
import { useSettings } from "../lib/settings";
import { useIsFavorite, toggleFavorite } from "../lib/favorites";
import { useAniList, useAniListEntry, statusLabel as anilistStatusLabel } from "../lib/anilist";
import { AddToListModal } from "../components/anilist/add-to-list-modal";
import { toast } from "../hooks/use-toast";

/* ────────────────────────────────────────────────────────────────────────────
   Details — EXACT just4anime.online /anime/{id} clone (their DOM structure &
   classes, e.g. https://just4anime.online/anime/101922), our red theme +
   our API data. Extracted from their rendered page + tab panels.

   Page order (j4a):
   1. Hero — banner bg (4 overlay layers), poster (w-32 md:w-44 lg:w-52,
      ring-2 ring-background/20 rounded-lg shadow-2xl), gradient title in
      the anime's own AniList color, stat pills (score/TV/eps/duration/
      popularity), status+season+studio badges, CTA row (Watch Now with
      shine-sweep hover, MAL link, AniList link, ellipsis menu).
   2. Tabs (line variant): Overview | Episodes | Relations | Trailer |
      Characters | Other Links.
   3. Overview — Description (clamped + Show more + "~N min read"),
      Information stat cards (h-scroll), Studios, Genres, Tags
      (mobile h-scroll / desktop wrap), Recommendations cardRow.
   4. Episodes — scrollable list box (j4a max-h ramp) with thumbnail rows.
   5. Relations — season chain (S1..SN badges) + related entries grid.
   6. Characters — character + voice actor cards.
   7. Trailer — YouTube embed.  8. Other Links — external links.
   ──────────────────────────────────────────────────────────────────────────── */

interface AnimeDetails {
  id: number; title: string; romaji: string | null; titleNative?: string | null; description: string;
  posterUrl: string; bannerUrl: string | null; color?: string | null;
  genres: string[]; type: string | null; year: number | null;
  status: string | null; episodeCount: number | null; duration?: number | null;
  rating: number | null; averageScore?: number | null;
  popularity?: number | null; favourites?: number | null;
  season?: string | null; country?: string | null;
  startDate?: { year?: number; month?: number; day?: number } | null;
  endDate?: { year?: number; month?: number; day?: number } | null;
  malId?: number | null; studio?: string | null; studios?: string[];
  tags?: string[]; trailer?: string | null;
  externalLinks?: { site: string; url: string }[];
  characters?: { id: number; name: string; image: string; role: string; va: { id: number; name: string; image: string } | null }[];
  relations?: Relation[];
  recommendations?: Recommendation[];
  nextAiring?: { episode: number; airsAt: number } | null;
}
interface Relation {
  id: number; title: string; posterUrl: string; color?: string | null;
  relation: string; format: string | null; status: string | null;
  episodes: number | null; year: number | null; score: number | null; type: string | null;
}
interface Recommendation {
  id: number; title: string; posterUrl: string; color?: string | null;
  format: string | null; status: string | null; episodes: number | null;
  year: number | null; score: number | null; genres: string[];
}
interface SeasonChainEntry {
  id: number; title: string; posterUrl: string; type: string | null;
  episodes: number | null; status: string | null; year: number | null;
  isCurrent: boolean; position: number; total: number;
}
interface Episode {
  id: number; number: number; title: string | null; thumbnail: string | null;
  filler: boolean; airDate: string | null; aired: boolean;
}

// ── Brand icons ────────────────────────────────────────────────────────────
// NOTE: the two paths were previously SWAPPED (MalIcon carried the AniList
// "AL" mark and vice versa) — that's why the two hero buttons looked
// "opposite" to their links. Fixed: each renders its own brand mark now.
const MalIcon = ({ className }: { className?: string }) => (
  <svg stroke="currentColor" fill="currentColor" strokeWidth="0" viewBox="0 0 24 24" className={className} aria-hidden>
    <path d="M8.273 7.247v8.423l-2.103-.003v-5.216l-2.03 2.404-1.989-2.458-.02 5.285H.001L0 7.247h2.203l1.865 2.545 2.015-2.546 2.19.001zm8.628 2.069.025 6.335h-2.365l-.008-2.871h-2.8c.07.499.21 1.266.417 1.779.155.381.298.751.583 1.128l-1.705 1.125c-.349-.636-.622-1.337-.878-2.082a9.296 9.296 0 0 1-.507-2.179c-.085-.75-.097-1.471.107-2.212a3.908 3.908 0 0 1 1.161-1.866c.313-.293.749-.5 1.1-.687.351-.187.743-.264 1.107-.359a7.405 7.405 0 0 1 1.191-.183c.398-.034 1.107-.066 2.39-.028l.545 1.749H14.51c-.593.008-.878.001-1.341.209a2.236 2.236 0 0 0-1.278 1.92l2.663.033.038-1.81h2.309zm3.992-2.099v6.627l3.107.032-.43 1.775h-4.807V7.187l2.13.03z" />
  </svg>
);
const AniListIcon = ({ className }: { className?: string }) => (
  <svg stroke="currentColor" fill="currentColor" strokeWidth="0" viewBox="0 0 24 24" className={className} aria-hidden>
    <path d="M24 17.53v2.421c0 .71-.391 1.101-1.1 1.101h-5l-.057-.165L11.84 3.736c.106-.502.46-.788 1.053-.788h2.422c.71 0 1.1.391 1.1 1.1v12.38H22.9c.71 0 1.1.392 1.1 1.101zM11.034 2.947l6.337 18.104h-4.918l-1.052-3.131H6.019l-1.077 3.131H0L6.361 2.948h4.673zm-.66 10.96-1.69-5.014-1.541 5.015h3.23z" />
  </svg>
);

// ── Hooks ─────────────────────────────────────────────────────────────────────
function useAnimeDetails(id: number) {
  return useQuery<AnimeDetails>({
    queryKey: ["anime-details", id],
    queryFn: () => fetch(apiUrl(`/api/anime/${id}/details`), { headers: withClientHeader() }).then(r => r.json()),
    enabled: !!id, staleTime: 15 * 60 * 1000, gcTime: 30 * 60 * 1000,
  });
}
function useSeasonChain(id: number) {
  return useQuery<{ seasons: SeasonChainEntry[] }>({
    queryKey: ["season-chain", id],
    queryFn: () => fetch(apiUrl(`/api/anime/${id}/season-chain`), { headers: withClientHeader() }).then(r => r.json()),
    enabled: !!id, staleTime: 20 * 60 * 1000, gcTime: 60 * 60 * 1000,
  });
}
function useEpisodes(id: number) {
  return useQuery<{ episodes: Episode[] }>({
    queryKey: ["anime-episodes", id],
    queryFn: () => fetch(apiUrl(`/api/anime/${id}/episodes`), { headers: withClientHeader() }).then(r => r.json()),
    enabled: !!id, staleTime: 15 * 60 * 1000,
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const fmtDate = (d?: { year?: number; month?: number; day?: number } | null) =>
  d?.year ? `${d.month ?? "?"}/${d.day ?? "?"}/${d.year}` : "TBA";

const statusLabel = (s: string | null) => {
  if (!s) return "";
  const u = s.toUpperCase();
  if (u === "RELEASING") return "Ongoing";
  if (u === "FINISHED") return "Completed";
  if (u === "NOT_YET_RELEASED") return "Upcoming";
  if (u === "CANCELLED") return "Cancelled";
  if (u === "HIATUS") return "Hiatus";
  return s.charAt(0) + s.slice(1).toLowerCase();
};

/** j4a relation badge colors (Sequel/Prequel green, Character rose, …) */
const RELATION_STYLE: Record<string, { label: string; cls: string }> = {
  SEQUEL:      { label: "Sequel",      cls: "bg-foreground/15" },
  PREQUEL:     { label: "Prequel",     cls: "bg-foreground/15" },
  SIDE_STORY:  { label: "Side Story",  cls: "bg-foreground/15" },
  CHARACTER:   { label: "Character",   cls: "bg-foreground/15" },
  SOURCE:      { label: "Source",      cls: "bg-foreground/15" },
  SUMMARY:     { label: "Summary",     cls: "bg-foreground/15" },
  SPIN_OFF:    { label: "Spin Off",    cls: "bg-foreground/15" },
  ALTERNATIVE: { label: "Alternative", cls: "bg-foreground/15" },
  ADAPTATION:  { label: "Adaptation",  cls: "bg-foreground/15" },
  OTHER:       { label: "Other",       cls: "bg-foreground/15" },
};

// ── Skeleton (j4a's animate-pulse shell) ─────────────────────────────────────
function DetailsSkeleton() {
  return (
    <div className="flex w-full flex-1 flex-col">
      <div className="bg-background w-full">
        <div className="relative min-h-[420px] w-full md:min-h-[330px] lg:min-h-[330px]">
          <div className="absolute inset-0 overflow-hidden">
            <div className="bg-muted h-full w-full animate-pulse" />
          </div>
          <div className="relative z-10 mx-auto flex h-full w-full max-w-[1600px] flex-col justify-end px-4 pt-20 pb-6 sm:px-6 md:pb-8 lg:px-8 xl:px-10">
            <div className="flex flex-col gap-4 md:flex-row md:items-end md:gap-6">
              <div className="mx-auto w-32 shrink-0 md:mx-0 md:w-44 lg:w-52">
                <div className="bg-muted aspect-[2/3] w-full animate-pulse rounded-lg ring-2 ring-background/20" />
              </div>
              <div className="flex flex-1 flex-col items-center gap-3 text-center md:items-start md:text-left">
                <div className="bg-muted/60 mx-auto h-8 w-3/4 animate-pulse rounded-md md:mx-0 md:h-10" />
                <div className="bg-muted/40 mx-auto h-5 w-1/2 animate-pulse rounded-md md:mx-0" />
                <div className="bg-muted/50 h-7 w-64 animate-pulse rounded-full" />
                <div className="bg-primary/30 h-6 w-20 animate-pulse rounded-full" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="mx-auto w-full max-w-[1600px] space-y-4 px-4 py-6 sm:px-6 md:py-8 lg:px-8 xl:px-10">
        <div className="bg-muted/40 h-6 w-40 animate-pulse rounded-md" />
        <div className="space-y-2">
          <div className="bg-muted h-4 w-full animate-pulse rounded-md" />
          <div className="bg-muted h-4 w-[96%] animate-pulse rounded-md" />
          <div className="bg-muted h-4 w-[88%] animate-pulse rounded-md" />
        </div>
      </div>
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────
export function Details() {
  const params = useParams<{ animeId: string }>();
  const id = Number(params.animeId);
  const [, setLocation] = useLocation();
  const { data: anime, isLoading, isError, refetch } = useAnimeDetails(id);
  const { data: chainData } = useSeasonChain(id);
  const { data: epsData } = useEpisodes(id);
  const { settings } = useSettings();
  const [tab, setTab] = useState("overview");
  const [descOpen, setDescOpen] = useState(false);
  const [epAsc, setEpAsc] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [addListOpen, setAddListOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // Favorites live in localStorage — the heart turns red (accent) the moment
  // the anime is saved, both in the menu and on the ⋯ trigger itself.
  const isFav = useIsFavorite(anime?.id ?? null);
  // AniList list entry for the signed-in user → hero badge + modal prefill.
  const { connected: anilistConnected } = useAniList();
  const { data: anilistEntry } = useAniListEntry(anilistConnected && !addListOpen ? (anime?.id ?? null) : null);

  useEffect(() => { setTab("overview"); setDescOpen(false); }, [id]);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  const chain   = chainData?.seasons ?? [];
  const eps     = epsData?.episodes ?? [];
  const epsSorted = useMemo(() => [...eps].sort((a, b) => epAsc ? a.number - b.number : b.number - a.number), [eps, epAsc]);
  const recommendations = useMemo(() =>
    (anime?.recommendations ?? []).map(r => ({
      id: r.id, title: r.title, posterUrl: r.posterUrl, type: r.format, year: r.year,
      color: r.color, score: r.score != null ? +(r.score / 10).toFixed(1) : null,
      episodes: r.episodes, status: r.status,
    }) as AnimeCardData), [anime]);

  // Related = relations minus the season-chain ids (chain gets its own group)
  const chainIds = useMemo(() => new Set(chain.map(c => c.id)), [chain]);
  const related = useMemo(() => (anime?.relations ?? []).filter(r => !chainIds.has(r.id)), [anime, chainIds]);

  // Error card BEFORE the skeleton: a failed details fetch (API down,
  // network hiccup) must show a retry affordance — never an eternal skeleton.
  if (isError) {
    return (
      <div className="flex min-h-[70vh] w-full flex-col items-center justify-center gap-4 px-4 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-6 w-6" aria-hidden>
            <circle cx="12" cy="12" r="10" /><path d="m15 9-6 6M9 9l6 6" />
          </svg>
        </div>
        <div>
          <p className="text-sm font-semibold text-foreground">Couldn't load this anime</p>
          <p className="mt-1 text-xs text-muted-foreground">The catalog service didn't answer. It's usually back in a moment.</p>
        </div>
        <button
          onClick={() => refetch()}
          className="tap-scale rounded-lg bg-primary px-5 py-2.5 text-sm font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110"
        >
          Try again
        </button>
      </div>
    );
  }
  if (isLoading || !anime) return <DetailsSkeleton />;

  const score = anime.averageScore;           // 0-100 like j4a
  /* Preferred title language (settings) — English / Romaji / Japanese,
     with graceful fallback down the chain so the heading never blanks. */
  const title = (() => {
    if (settings.titleLanguage === "romaji") return anime.romaji || anime.title || `Anime #${anime.id}`;
    if (settings.titleLanguage === "japanese") return anime.titleNative || anime.romaji || anime.title || `Anime #${anime.id}`;
    return anime.title || anime.romaji || `Anime #${anime.id}`;
  })();
  /* animex recipe: title in the anime's own AniList color washed into a
     45deg gradient toward white. Fallback (no color) = plain foreground. */
  const brand = anime.color || "hsl(var(--primary))";
  const wordCount = anime.description?.trim().split(/\s+/).length ?? 0;
  const readMin = Math.max(1, Math.round(wordCount / 200));
  const TABS = [
    { key: "overview",   label: "Overview" },
    { key: "episodes",   label: "Episodes" },
    { key: "relations",  label: "Relations" },
    ...(anime.trailer ? [{ key: "trailer", label: "Trailer" }] : []),
    ...(anime.characters?.length ? [{ key: "characters", label: "Characters" }] : []),
    ...(anime.externalLinks?.length ? [{ key: "links", label: "Other Links" }] : []),
  ];

  return (
    <div className="flex w-full flex-1 flex-col pb-16 md:pb-0">
      {/* sr-only SEO header (j4a exact) */}
      <h1 className="sr-only">Watch {title} Online - Stream Episodes with English Subtitles</h1>

      {/* ══ 1. HERO (j4a exact) ═══════════════════════════════════════════ */}
      <div className="bg-background w-full">
        <div className="relative min-h-[420px] w-full md:min-h-[330px] lg:min-h-[330px]">
          <div className="absolute inset-0 overflow-hidden">
            {anime.bannerUrl ? (
              <img src={anime.bannerUrl} alt="" className="h-full w-full object-cover object-center" fetchPriority="high" />
            ) : (
              <img src={anime.posterUrl} alt="" className="h-full w-full scale-110 object-cover object-center blur-xl opacity-60" fetchPriority="high" />
            )}
            <div className="from-background absolute inset-0 bg-gradient-to-t via-transparent to-transparent" />
            <div className="from-background/80 absolute inset-0 bg-gradient-to-r to-transparent" />
            <div className="absolute inset-0 bg-black/20" />
          </div>
          <div className="from-background via-background absolute inset-x-0 bottom-0 h-[420px] bg-gradient-to-t to-transparent md:h-[330px] lg:h-[330px]" />
          {/* Content — z lifted to 30 while the ⋯ menu is open so the dropdown
              clears the tabs section below (which sits at z-20); otherwise the
              menu opens BEHIND the tabs and its items can't be clicked. */}
          <div className={cn(
            "relative mx-auto flex h-full w-full max-w-[1600px] flex-col justify-end px-4 pt-20 pb-6 sm:px-6 md:pb-8 lg:px-8 xl:px-10",
            menuOpen ? "z-30" : "z-10",
          )}>
            <div className="flex flex-col gap-4 md:flex-row md:items-end md:gap-6">
              {/* Poster */}
              <div className="mx-auto w-32 shrink-0 md:mx-0 md:w-44 lg:w-52">
                <div className="ring-background/20 relative overflow-hidden rounded-lg shadow-2xl ring-2">
                  <div className="relative aspect-[2/3] w-full overflow-hidden">
                    <img src={anime.posterUrl} alt={title} className="object-cover absolute inset-0 h-full w-full" />
                  </div>
                </div>
              </div>
              {/* Info */}
              <div className="flex flex-1 flex-col items-center gap-3 text-center md:items-start md:pb-2 md:text-left">
                <h1
                  style={{ ["--anime-color" as string]: brand }}
                  className="hero-title-grad text-xl leading-tight font-bold tracking-tight md:text-2xl lg:text-3xl"
                >
                  {title}
                </h1>
                {/* Stat pills (j4a exact) — AniList list status first when
                    the signed-in user has this anime in their list */}
                <div className="flex flex-wrap justify-center gap-2 md:justify-start">
                  {anilistEntry && (
                    <div className="flex items-center gap-1.5 rounded-full bg-primary/15 px-2.5 py-1 text-xs font-bold text-primary ring-1 ring-primary/30 backdrop-blur-sm">
                      <BookmarkPlus className="h-3 w-3" aria-hidden />
                      <span>
                        {anilistStatusLabel(anilistEntry.status)}
                        {anilistEntry.progress ? ` · EP ${anilistEntry.progress}${anime.episodeCount ? `/${anime.episodeCount}` : ""}` : ""}
                        {anilistEntry.score10 ? ` · ${anilistEntry.score10}/10` : ""}
                      </span>
                    </div>
                  )}
                  {score != null && (
                    <div className="bg-muted/50 text-foreground flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium backdrop-blur-sm">
                      <Star className="h-3 w-3 opacity-70 fill-current" aria-hidden />
                      <span>{score}%</span>
                    </div>
                  )}
                  {anime.type && (
                    <div className="bg-muted/50 flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium backdrop-blur-sm">
                      <Tv2 className="h-3 w-3 opacity-70" aria-hidden />
                      <span>{anime.type}</span>
                    </div>
                  )}
                  <div className="bg-muted/50 flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium backdrop-blur-sm">
                    <Clapperboard className="h-3 w-3 opacity-70" aria-hidden />
                    <span>{anime.episodeCount ?? "?"} eps</span>
                  </div>
                  {anime.duration != null && (
                    <div className="bg-muted/50 flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium backdrop-blur-sm">
                      <Clock className="h-3 w-3 opacity-70" aria-hidden />
                      <span>{anime.duration}m</span>
                    </div>
                  )}
                  {anime.popularity != null && (
                    <div className="bg-muted/50 hidden items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium backdrop-blur-sm sm:flex">
                      <TrendingUp className="h-3 w-3 opacity-70" aria-hidden />
                      <span>{anime.popularity.toLocaleString()}</span>
                    </div>
                  )}
                </div>
                {/* Badges (j4a exact) */}
                <div className="flex flex-wrap justify-center gap-2 md:justify-start">
                  <span className="bg-secondary text-secondary-foreground inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap">
                    {statusLabel(anime.status)}
                  </span>
                  <span className="bg-secondary text-secondary-foreground inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap">
                    <Calendar className="mr-1 h-3 w-3" aria-hidden />
                    {anime.season ?? "—"} {anime.year ?? ""}
                  </span>
                  {anime.studio && (
                    <span className="bg-secondary text-secondary-foreground inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap">
                      <Users className="mr-1 h-3 w-3" aria-hidden />
                      {anime.studio}
                    </span>
                  )}
                </div>
                {/* CTA row — HIDDEN for upcoming anime (nothing to watch yet,
                    no episode streams exist until release) */}
                {anime.status?.toUpperCase() !== "NOT_YET_RELEASED" && (
                <div className="mt-2 flex w-full max-w-sm flex-wrap items-center justify-center gap-2 md:max-w-none md:justify-start">
                  <a
                    href={`/watch/${anime.id}/1`}
                    onClick={(e) => { e.preventDefault(); setLocation(`/watch/${anime.id}/1`); }}
                    aria-label={`Watch ${title}`}
                    className="group relative inline-flex h-10 min-w-[140px] flex-1 transform-gpu items-center justify-center gap-2 overflow-hidden rounded-lg bg-primary px-6 py-2.5 text-sm font-semibold text-primary-foreground shadow-lg transition-all duration-300 ease-out select-none will-change-transform hover:bg-primary/90 hover:shadow-xl focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:outline-none active:scale-95 active:shadow-sm md:flex-none"
                  >
                    <span className="absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/20 to-transparent transition-transform duration-700 ease-in-out group-hover:translate-x-full" />
                    <Play className="relative z-10 h-4 w-4 transition-transform duration-300 group-hover:scale-110" aria-hidden />
                    <span className="relative z-10">Watch Now</span>
                  </a>
                  <div className="flex items-center gap-2">
                    {/* Grey glass chips so the brand buttons POP from the hero
                        backdrop instead of blending in (user request — same
                        size/shape as before, only the surface changed). */}
                    {anime.malId && (
                      <a href={`https://myanimelist.net/anime/${anime.malId}`} target="_blank" rel="noreferrer"
                        className="flex h-10 w-10 items-center justify-center rounded-md bg-foreground/[0.09] ring-1 ring-foreground/[0.14] backdrop-blur-sm transition-all hover:bg-foreground/[0.16] hover:ring-foreground/25"
                        aria-label="View on MyAnimeList">
                        <MalIcon className="text-foreground/85 h-4 w-4" />
                      </a>
                    )}
                    <a href={`https://anilist.co/anime/${anime.id}`} target="_blank" rel="noreferrer"
                      className="flex h-10 w-10 items-center justify-center rounded-md bg-foreground/[0.09] ring-1 ring-foreground/[0.14] backdrop-blur-sm transition-all hover:bg-foreground/[0.16] hover:ring-foreground/25"
                      aria-label="View on AniList">
                      <AniListIcon className="text-foreground/85 h-4 w-4" />
                    </a>
                    {/* Ellipsis menu (j4a exact): Add to List + Add to Favorites.
                        Favorites save locally (heart turns red, "My Favorites"
                        row appears on the home page); Add to List opens the
                        j4a-style list modal — saves to the user's AniList
                        when connected, or offers the OAuth connect flow. */}
                    <div className="relative" ref={menuRef}>
                      <button
                        onClick={() => setMenuOpen(v => !v)}
                        aria-label="More options"
                        aria-expanded={menuOpen}
                        className={cn(
                          "flex h-10 w-10 items-center justify-center rounded-md bg-foreground/[0.09] ring-1 ring-foreground/[0.14] backdrop-blur-sm transition-all hover:bg-foreground/[0.16] hover:ring-foreground/25",
                          isFav ? "text-primary hover:text-primary" : "text-foreground/85 hover:text-foreground",
                        )}
                      >
                        {isFav ? (
                          <Heart className="h-4 w-4 fill-primary text-primary" aria-hidden />
                        ) : (
                          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4" aria-hidden>
                            <circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" />
                          </svg>
                        )}
                      </button>
                      {menuOpen && (
                        <div className="bg-popover text-popover-foreground absolute top-12 right-0 z-30 mt-1 min-w-[210px] overflow-hidden rounded-md border shadow-lg animate-soft-in">
                          <button
                            onClick={() => {
                              setMenuOpen(false);
                              setAddListOpen(true);
                            }}
                            className="hover:bg-secondary flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm transition-colors"
                          >
                            <BookmarkPlus className="h-4 w-4" aria-hidden />{anilistEntry ? "Edit List Entry" : "Add to List"}
                          </button>
                          <button
                            onClick={() => {
                              const nowFav = toggleFavorite({
                                animeId: anime.id,
                                title,
                                posterUrl: anime.posterUrl,
                                color: anime.color ?? null,
                              });
                              setMenuOpen(false);
                              toast({
                                title: nowFav ? "Added to favorites" : "Removed from favorites",
                                description: nowFav
                                  ? "Saved locally. Sign in to sync across devices."
                                  : "This anime no longer appears in My Favorites.",
                              });
                            }}
                            className="hover:bg-secondary flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm transition-colors"
                          >
                            <Heart
                              className={cn("h-4 w-4", isFav && "fill-primary text-primary")}
                              aria-hidden
                            />
                            {isFav ? "Remove from Favorites" : "Add to Favorites"}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* TABS + PANELS appended below */}
      <DetailsTabsAndPanels
        anime={anime} chain={chain} related={related} eps={epsSorted} recs={recommendations}
        tab={tab} setTab={setTab} tabs={TABS}
        descOpen={descOpen} setDescOpen={setDescOpen} readMin={readMin}
        epAsc={epAsc} setEpAsc={setEpAsc}
      />

      {/* Add to List — j4a-style modal; when signed out it doubles as the
          AniList connect entry point (user can start OAuth from right here). */}
      <AddToListModal
        open={addListOpen}
        onClose={() => setAddListOpen(false)}
        anime={anime ? {
          id: anime.id, title, posterUrl: anime.posterUrl,
          episodeCount: anime.episodeCount, color: anime.color ?? null,
        } : null}
      />
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   TABS + PANELS (j4a exact: line-variant tablist, panels below)
   ══════════════════════════════════════════════════════════════════════════ */

function DetailsTabsAndPanels({
  anime, chain, related, eps, recs, tab, setTab, tabs,
  descOpen, setDescOpen, readMin, epAsc, setEpAsc,
}: {
  anime: AnimeDetails;
  chain: SeasonChainEntry[];
  related: Relation[];
  eps: Episode[];
  recs: AnimeCardData[];
  tab: string; setTab: (t: string) => void;
  tabs: { key: string; label: string }[];
  descOpen: boolean; setDescOpen: (v: boolean) => void;
  readMin: number;
  epAsc: boolean; setEpAsc: (v: boolean) => void;
}) {
  const [, setLocation] = useLocation();

  return (
    <div className="bg-background relative z-20 mx-auto w-full max-w-[1600px] px-4 py-6 sm:px-6 md:py-8 lg:px-8 xl:px-10">
      {/* Tablist (j4a line variant: border-b container, primary underline) */}
      <div className="group/tabs flex w-full flex-col gap-2">
        <div className="relative">
          <div className="relative flex items-center">
            <div className="scrollbar-hide relative min-w-0 flex-1 overflow-x-auto overflow-y-hidden rounded-none bg-transparent p-0">
              <div className="flex min-w-full gap-1.5 md:min-w-0 md:gap-2" role="tablist" aria-label="Anime information">
                {tabs.map((t) => {
                  const on = t.key === tab;
                  return (
                    <button
                      key={t.key} type="button" role="tab" aria-selected={on}
                      onClick={() => setTab(t.key)}
                      className={cn(
                        "relative inline-flex shrink-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors md:flex-none",
                        on ? "bg-foreground/10 text-foreground"
                           : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                      )}
                    >
                      {t.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* ── OVERVIEW panel (j4a exact) ── */}
        {tab === "overview" && (
          <div role="tabpanel" className="tab-swap mt-6 flex-1 outline-none">
            <div className="space-y-6">
              {/* Description */}
              <div>
                <h3 className="mb-3 text-lg font-semibold">Description</h3>
                <div className="space-y-3">
                  <div className="relative overflow-hidden">
                    <p className={cn(
                      "text-muted-foreground text-sm leading-relaxed md:text-base",
                      !descOpen && "line-clamp-3",
                    )}>
                      {anime.description || "No description available."}
                    </p>
                    {!descOpen && (
                      <div className="from-background via-background/10 pointer-events-none absolute right-0 bottom-0 left-0 h-6 bg-gradient-to-t to-transparent" />
                    )}
                  </div>
                  <div className="flex items-center justify-between">
                    <button
                      onClick={() => setDescOpen(!descOpen)}
                      aria-expanded={descOpen}
                      className="text-foreground hover:text-foreground/70 flex items-center gap-1.5 text-sm font-medium transition-all duration-200 hover:scale-105"
                    >
                      <span className="font-medium">{descOpen ? "Show less" : "Show more"}</span>
                      <ChevronDown className={cn("h-3 w-3 transition-transform duration-200", descOpen && "rotate-180")} aria-hidden />
                    </button>
                    <div className="text-muted-foreground text-xs">~{readMin} min read</div>
                  </div>
                </div>
              </div>

              {/* Information stat cards (j4a horizontal scroll) */}
              <div className="space-y-4">
                <h3 className="text-lg font-semibold">Information</h3>
                <ul className="scrollbar-hide no-scrollbar flex flex-row gap-1.5 overflow-x-auto pb-2 *:shrink-0">
                  {[
                    ["Episodes", anime.episodeCount ?? "?"],
                    ["Duration", anime.duration != null ? `${anime.duration}m` : "—"],
                    ["Status", statusLabel(anime.status)],
                    ["Start Date", fmtDate(anime.startDate)],
                    ["End Date", fmtDate(anime.endDate)],
                    ["Season", anime.season ?? "—"],
                    ["Country", anime.country ?? "—"],
                  ].map(([label, value]) => (
                    <li key={label as string} className="bg-secondary/50 min-w-[140px] space-y-2 rounded-lg p-3">
                      <div className="text-muted-foreground text-xs font-medium tracking-wide uppercase">{label}</div>
                      <div className="text-foreground text-sm font-semibold">{value}</div>
                    </li>
                  ))}
                </ul>
                {/* Studios */}
                {!!anime.studios?.length && (
                  <div className="space-y-2">
                    <span className="text-muted-foreground text-sm font-medium">Studios</span>
                    <div className="flex flex-wrap gap-2">
                      {anime.studios.map(s => (
                        <span key={s} className="rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-secondary-foreground">{s}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Genres (j4a exact badges) */}
              {!!anime.genres.length && (
                <div className="space-y-3">
                  <h3 className="text-lg font-semibold">Genres</h3>
                  <div className="flex flex-wrap gap-2">
                    {anime.genres.map(g => (
                      <span key={g} className="bg-secondary text-secondary-foreground hover:bg-primary/10 inline-flex w-fit shrink-0 items-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap transition-colors">{g}</span>
                    ))}
                  </div>
                </div>
              )}

              {/* Tags (j4a exact: mobile h-scroll, desktop wrap) */}
              {!!anime.tags?.length && (
                <div>
                  <h3 className="mb-3 text-lg font-semibold">Tags</h3>
                  <div className="w-full">
                    <div className="md:hidden">
                      <ul className="scrollbar-hide flex flex-row gap-2 overflow-x-auto pb-2">
                        {anime.tags.map(t => (
                          <li key={t} className="shrink-0">
                            <span className="bg-muted hover:bg-muted/80 hover:text-foreground block rounded-md px-3 py-1.5 text-sm transition-colors duration-200">{t}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="hidden flex-wrap gap-2 md:flex">
                      {anime.tags.map(t => (
                        <span key={t} className="bg-muted hover:bg-muted/80 hover:text-foreground block rounded-md px-3 py-1.5 text-sm transition-colors duration-200">{t}</span>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Recommendations (j4a: cardRow) — cv-auto below-fold row */}
              {!!recs.length && (
                <div className="cv-auto">
                  <h2 className="mb-2 flex items-center gap-2 text-lg font-semibold lg:text-xl">
                    <ThumbsUp className="text-foreground h-5 w-5" aria-hidden />Recommendations
                  </h2>
                  <RowSlider items={recs} ariaLabel={`${anime.title} recommendations`} showEpisodes />
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── EPISODES panel (j4a scrollable list box) ── */}
        {tab === "episodes" && (
          <div role="tabpanel" className="tab-swap mt-6 flex-1 outline-none">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-semibold">Episodes ({eps.length || (anime.episodeCount ?? 0)})</h3>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setEpAsc(!epAsc)}
                    aria-label="Show newest first"
                    className="bg-background/30 hover:bg-background/50 flex h-9 w-9 items-center justify-center rounded-md backdrop-blur-sm transition-all"
                  >
                    <ArrowUpNarrowWide className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </div>
              <div className="relative">
                <div className="scrollbar-thin scrollbar-thumb-foreground/20 scrollbar-track-transparent hover:scrollbar-thumb-foreground/40 max-h-[26rem] overflow-x-hidden overflow-y-auto overscroll-contain rounded-lg pr-1 pb-6 sm:max-h-[34rem] lg:max-h-[40rem]">
                  <ul className="flex flex-col gap-1.5" aria-live="polite">
                    {eps.map(ep => (
                      <li key={ep.number} data-episode={ep.number}>
                        <a
                          href={`/watch/${anime.id}/${ep.number}`}
                          onClick={(e) => { e.preventDefault(); setLocation(`/watch/${anime.id}/${ep.number}`); }}
                          className="bg-card/40 hover:bg-secondary/60 group relative flex w-full cursor-pointer gap-3 rounded-lg p-2 transition-colors duration-200 sm:gap-4 sm:p-2.5"
                          aria-label={`Watch episode ${ep.number}${ep.title ? `: ${ep.title}` : ""}`}
                        >
                          <div className="bg-muted relative aspect-video w-28 shrink-0 overflow-hidden rounded-md sm:w-40 md:w-48 lg:w-52">
                            {ep.thumbnail ? (
                              <img src={ep.thumbnail} alt="" loading="lazy" className="object-cover transition-transform duration-300 group-hover:scale-105 absolute inset-0 h-full w-full" />
                            ) : null}
                            <div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 transition-opacity group-hover:opacity-100">
                              <Play className="h-8 w-8 fill-white text-white" aria-hidden />
                            </div>
                            <div className="poster-chip absolute bottom-1 right-1 rounded px-1 text-[10px] font-bold">{ep.number}</div>
                          </div>
                          <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
                            <p className="truncate text-sm font-medium">{ep.title || `Episode ${ep.number}`}</p>
                            <div className="text-muted-foreground flex items-center gap-2 text-xs">
                              <span className="font-medium">EP {ep.number}</span>
                              {anime.duration != null && <span>· {anime.duration}m</span>}
                              {ep.filler && (
                                <span className="rounded bg-foreground/10 px-1 py-0.5 text-[9px] font-bold tracking-wide text-foreground/70 uppercase">Filler</span>
                              )}
                              {ep.airDate && <span className="hidden sm:inline">· {ep.airDate}</span>}
                            </div>
                          </div>
                        </a>
                      </li>
                    ))}
                    {!eps.length && (
                      <li className="text-muted-foreground py-8 text-center text-sm">
                        Episode list not available yet — start watching from episode 1.
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ── RELATIONS panel (seasons chain + related) ── */}
        {tab === "relations" && (
          <div role="tabpanel" className="tab-swap mt-6 flex-1 outline-none">
            <div className="space-y-4">
              {/* Seasons chain (every season in one line) */}
              {!!chain.length && (
                <div className="space-y-4">
                  <div className="-mx-4 px-4 md:mx-0 md:px-0">
                    <h3 className="mb-2 flex items-center gap-2 text-base font-semibold">
                      <Layers className="text-foreground h-4 w-4" aria-hidden />Seasons ({chain.length})
                    </h3>
                    <div className="no-scrollbar flex gap-3 overflow-x-auto pb-2 md:grid md:grid-cols-2 md:gap-4 lg:grid-cols-3">
                      {chain.map(s => (
                        <a key={s.id}
                          href={`/anime/${s.id}`}
                          onClick={(e) => { e.preventDefault(); setLocation(`/anime/${s.id}`); }}
                          className={cn(
                            "group flex w-[260px] shrink-0 gap-3 rounded-lg transition-all md:w-auto",
                            s.isCurrent && "ring-2 ring-foreground/50 ring-offset-2 ring-offset-background",
                          )}
                        >
                          <div className="relative h-24 w-16 shrink-0 overflow-hidden rounded-md md:h-28 md:w-20">
                            <img src={s.posterUrl} alt={s.title} loading="lazy" className="object-cover transition-transform duration-200 group-hover:scale-105 absolute inset-0 h-full w-full" />
                            <div className={cn(
                              "absolute inset-x-0 bottom-0 py-0.5 text-center text-[9px] font-bold tracking-wide text-white uppercase",
                              s.isCurrent ? "bg-foreground/90 text-background" : "bg-black/70",
                            )}>
                              {s.isCurrent ? "Current" : `Season ${s.position}`}
                            </div>
                          </div>
                          <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
                            <h4 className="group-hover:text-foreground line-clamp-2 text-sm leading-tight font-semibold transition-colors">{s.title}</h4>
                            <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-medium">{s.type ?? "—"}</span>
                              {s.episodes != null && <span className="flex items-center gap-0.5"><Clapperboard className="h-3 w-3" aria-hidden />{s.episodes}</span>}
                              {s.year != null && <span>{s.year}</span>}
                            </div>
                          </div>
                        </a>
                      ))}
                    </div>
                  </div>
                </div>
              )}
              {/* Related entries (j4a relation cards) */}
              {!!related.length && (
                <div className="space-y-4">
                  <div className="-mx-4 px-4 md:mx-0 md:px-0">
                    <h3 className="mb-2 flex items-center gap-2 text-base font-semibold">
                      <Compass className="text-foreground h-4 w-4" aria-hidden />Related
                    </h3>
                    <div className="no-scrollbar flex gap-3 overflow-x-auto pb-2 md:grid md:grid-cols-2 md:gap-4 lg:grid-cols-3">
                      {related.map(r => {
                        const st = RELATION_STYLE[r.relation] ?? RELATION_STYLE.OTHER;
                        return (
                          <a key={`${r.relation}-${r.id}`}
                            href={r.type === "MANGA" ? `https://anilist.co/manga/${r.id}` : `/anime/${r.id}`}
                            onClick={(e) => {
                              if (r.type === "MANGA") return;
                              e.preventDefault(); setLocation(`/anime/${r.id}`);
                            }}
                            className="group flex w-[260px] shrink-0 gap-3 md:w-auto"
                          >
                            <div className="relative h-24 w-16 shrink-0 overflow-hidden rounded-md md:h-28 md:w-20">
                              <img src={r.posterUrl} alt={r.title} loading="lazy" className="object-cover transition-transform duration-200 group-hover:scale-105 absolute inset-0 h-full w-full" />
                              <div className={cn("absolute inset-x-0 bottom-0 py-0.5 text-center text-[9px] font-bold tracking-wide text-white uppercase", st.cls)}>
                                {st.label}
                              </div>
                            </div>
                            <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
                              <h4 className="group-hover:text-foreground line-clamp-2 text-sm leading-tight font-semibold transition-colors">{r.title}</h4>
                              <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-medium">{r.format ?? r.type ?? "—"}</span>
                                {r.episodes != null && r.type === "ANIME" && (
                                  <span className="flex items-center gap-0.5"><Clapperboard className="h-3 w-3" aria-hidden />{r.episodes}</span>
                                )}
                                {r.score != null && (
                                  <span className="flex items-center gap-0.5 text-foreground/80">
                                    <Star className="h-3 w-3 fill-current" aria-hidden />{(r.score / 10).toFixed(1)}
                                  </span>
                                )}
                              </div>
                            </div>
                          </a>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
              {!chain.length && !related.length && (
                <p className="text-muted-foreground py-8 text-center text-sm">No relations found.</p>
              )}
            </div>
          </div>
        )}

        {/* ── TRAILER panel ── */}
        {tab === "trailer" && anime.trailer && (
          <div role="tabpanel" className="tab-swap mt-6 flex-1 outline-none">
            <div className="mx-auto aspect-video w-full max-w-4xl overflow-hidden rounded-xl bg-secondary">
              <iframe
                src={`https://www.youtube-nocookie.com/embed/${anime.trailer}`}
                title={`${anime.title} trailer`}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
                className="h-full w-full"
              />
            </div>
          </div>
        )}

        {/* ── CHARACTERS panel (j4a: character + VA cards) — cv-auto: huge
            below-fold grid, skipped until near-viewport (scroll perf) ── */}
        {tab === "characters" && !!anime.characters?.length && (
          <div role="tabpanel" className="tab-swap cv-auto mt-6 flex-1 outline-none">
            <div className="space-y-4">
              <h3 className="text-lg font-semibold">Characters &amp; Voice Actors <span className="text-muted-foreground text-sm font-normal">· {anime.characters.length} characters shown</span></h3>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {anime.characters.map(c => (
                  <div key={c.id} className="flex flex-col gap-6 rounded-xl bg-card py-6 text-card-foreground shadow-sm transition-all duration-200 group hover:shadow-md">
                    <div className="grid grid-cols-2">
                      {/* Character */}
                      <div className="flex items-center gap-2.5 p-3">
                        <span className="ring-border group/avatar relative flex size-10 shrink-0 overflow-hidden rounded-full ring-1">
                          <img src={c.image} alt={c.name} loading="lazy" className="aspect-square size-full object-cover" />
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <p className="truncate text-xs leading-tight font-semibold">{c.name}</p>
                          <span className="bg-secondary text-secondary-foreground h-4 inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-1.5 text-[9px] font-normal whitespace-nowrap">
                            {c.role}
                          </span>
                        </div>
                      </div>
                      {/* Voice actor */}
                      <div className="flex items-center gap-2.5 p-3">
                        {c.va ? (
                          <>
                            <span className="ring-border group/avatar relative flex size-10 shrink-0 overflow-hidden rounded-full ring-1">
                              <img src={c.va.image} alt={c.va.name} loading="lazy" className="aspect-square size-full object-cover" />
                            </span>
                            <div className="min-w-0 flex-1 space-y-1">
                              <p className="truncate text-xs leading-tight font-semibold">{c.va.name}</p>
                              <span className="text-muted-foreground text-[9px]">Japanese</span>
                            </div>
                          </>
                        ) : <span className="text-muted-foreground text-xs">—</span>}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ── OTHER LINKS panel ── */}
        {tab === "links" && !!anime.externalLinks?.length && (
          <div role="tabpanel" className="tab-swap mt-6 flex-1 outline-none">
            <div className="space-y-4">
              <h3 className="text-lg font-semibold">Other Links</h3>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-4">
                {anime.externalLinks.map(l => (
                  <a key={l.url} href={l.url} target="_blank" rel="noreferrer"
                    className="bg-secondary/50 hover:bg-secondary flex items-center gap-2 rounded-lg p-3 transition-colors">
                    <ExternalLink className="text-foreground/70 h-4 w-4 shrink-0" aria-hidden />
                    <span className="truncate text-sm font-medium">{l.site}</span>
                  </a>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

