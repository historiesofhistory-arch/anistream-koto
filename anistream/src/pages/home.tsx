import { Link, useLocation } from "wouter";
import useEmblaCarousel from "embla-carousel-react";
import { Play, Info, Flame, Star, Captions, Calendar, Compass, Trophy, ChevronRight, History, X, Heart, Sparkles, BookmarkPlus, CircleAlert } from "lucide-react";
import { AnimeCard, AnimeCardSkeleton } from "../components/anime-card";
import { RowSlider } from "../components/row-slider";
import { useQuery } from "@tanstack/react-query";
import { cn } from "../lib/utils";
import { cardPoster } from "../lib/utils";
import { apiUrl } from "../lib/api";
import { withClientHeader } from "../lib/custom-fetch";
import { useContinueWatching, removeFromContinueWatching } from "../lib/continue-watching";
import { navTo } from "../lib/nav-soul";
import { useFavorites } from "../lib/favorites";
import { useAniList, useAniListCollection } from "../lib/anilist";
import { useSettings } from "../lib/settings";
import { useCallback, useEffect, useMemo, useState } from "react";

/* ────────────────────────────────────────────────────────────────────────────
   Home — just4anime.online homepage, EXACT structure (their DOM/classes),
   our red theme + fonts, our API data.

   Page order (j4a):
   1. Trending hero carousel — full-width cover-art slides (aspect ramps
      100vw→28vw), 3 gradient overlays, #Nst Trending badge, per-anime
      colored title, score/type/eps badges, genre pills, synopsis (md+),
      Watch Now + Details CTAs. Embla + 6s autoplay (pauses on hover/drag).
   2. Explore — compass icon + h2, underline tabs (Newest / Top Airing /
      Top Rated / Upcoming w/ red pulse dot), card row carousel.
   3. Most — trophy icon + h2, underline tabs (Popular / Favorite),
      scroll-snap card row with episode-count badges.

   NO forum / community / comments sections (per spec).
   ──────────────────────────────────────────────────────────────────────────── */

interface CardItem {
  id: number; title: string; posterUrl: string;
  type?: string | null; year?: number | null; color?: string | null;
  score?: number | null; episodes?: number | null; status?: string | null;
}
interface HeroItem {
  id: number; title: string; type?: string | null; year?: number | null;
  status?: string | null; rating?: number | null; description?: string | null;
  posterUrl: string; bannerUrl?: string | null; color?: string | null;
  episodes?: number | null; genres?: string[] | null;
}
interface HomeSection { title: string; items: CardItem[]; }

function useHome() {
  return useQuery<{ hero: HeroItem[]; sections: HomeSection[] }>({
    queryKey: ["home-j4a"],
    // r.ok guard: a 5xx/error response must THROW so react-query flips to
    // isError — otherwise `.json()` of an error body leaves data undefined
    // forever and the page showed ETERNAL skeletons (the mobile "ghost
    // skeleton that never loads" report).
    queryFn: () =>
      fetch(apiUrl("/api/home"), { headers: withClientHeader() }).then((r) => {
        if (!r.ok) throw new Error(`home feed ${r.status}`);
        return r.json();
      }),
    staleTime: 8 * 60 * 1000,
    retry: 1,
  });
}

const STATUS_LABELS: Record<string, string> = {
  RELEASING: "Ongoing", FINISHED: "Completed", NOT_YET_RELEASED: "Upcoming",
  CANCELLED: "Cancelled", HIATUS: "Hiatus",
};
function statusLabel(s?: string | null) {
  if (!s) return null;
  return STATUS_LABELS[s.toUpperCase()] ?? s;
}
function typeShort(t?: string | null) {
  if (!t) return null;
  const u = t.toUpperCase();
  if (u === "TV" || u === "ANIME") return "TV";
  if (u === "MOVIE") return "Movie";
  if (u === "OVA") return "OVA";
  if (u === "ONA") return "ONA";
  return t;
}
function ordinal(n: number) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/* ══════════════════════════════════════════════════════════════════════════
   HERO — j4a's trending carousel (embla, autoplay, per-slide overlays)
   ══════════════════════════════════════════════════════════════════════════ */

function HeroSlide({ item, rank }: { item: HeroItem; rank: number }) {
  /* animex.one hero title recipe: the anime's own AniList color washed
     into a 45deg gradient toward white (background-clip: text). Fallback
     for colorless entries = the user's selected accent. */
  const accent = item.color || "hsl(var(--primary))";
  const st = statusLabel(item.status);
  const fmt = typeShort(item.type);
  const genres = (item.genres ?? []).slice(0, 4);
  const eps = item.episodes ?? null;

  return (
    <div
      className="hero-slide xs:pb-[85vw] relative pb-[100vw] sm:pb-[55vw] md:pb-[45vw] lg:pb-[38vw] xl:pb-[32vw] 2xl:pb-[28vw]"
      role="group"
      aria-roledescription="slide"
      aria-label={`${ordinal(rank)} trending anime`}
    >
      {/* Background artwork — j4a uses the AniList cover: object-top on
          mobile (faces stay in frame), 20% on desktop */}
      <div className="absolute inset-0 h-full w-full" aria-hidden>
        <div className="relative h-full w-full md:hidden">
          <img
            alt="" loading={rank <= 2 ? "eager" : "lazy"} decoding="async"
            src={item.posterUrl}
            ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
            onLoad={(e) => e.currentTarget.classList.add("img-loaded")}
            className="img-fade h-full w-full object-cover object-[center_top]"
          />
        </div>
        <div className="relative hidden h-full w-full md:block">
          <img
            alt="" loading={rank <= 2 ? "eager" : "lazy"} decoding="async"
            src={item.posterUrl}
            ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
            onLoad={(e) => e.currentTarget.classList.add("img-loaded")}
            className="img-fade h-full w-full object-cover object-[center_20%]"
          />
        </div>
        {/* Overlays (j4a exact stack) */}
        <div className="from-background via-background/70 absolute inset-0 z-10 bg-gradient-to-r to-transparent" style={{ opacity: 0.95 }} />
        <div className="from-background via-background/50 absolute inset-0 z-10 bg-gradient-to-t to-transparent" />
        <div
          className="absolute inset-0 z-10 hidden md:block"
          style={{ background: "radial-gradient(ellipse at center, transparent 40%, hsl(var(--background) / 0.4) 100%)" }}
        />
      </div>

      {/* Content (j4a: items-end, max-w-2xl/3xl) — will-change keeps the
          text/gradient stack on its own GPU layer so scrolling over the
          full-viewport hero never repaints it on the main thread */}
      <div className="absolute inset-0 z-20 flex items-end will-change-transform">
        <div className="w-full px-4 pb-4 sm:px-6 lg:px-8">
          <div className="max-w-2xl lg:max-w-3xl">
            {/* #Nst Trending badge — neutral B&W (animex keeps chrome monochrome) */}
            <div className="mb-2 sm:mb-3">
              <span
                className="bg-background/80 border-border/50 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold shadow-lg md:backdrop-blur-md"
                role="status"
              >
                <Flame className="text-foreground h-3.5 w-3.5" aria-hidden />
                <span className="text-foreground">
                  #{ordinal(rank)} Trending
                </span>
              </span>
            </div>

            {/* Title — animex exact: per-anime color → white gradient text */}
            <h2
              className="hero-title-grad mb-2 line-clamp-2 text-2xl leading-tight font-bold tracking-tight drop-shadow-lg sm:mb-3 sm:text-3xl md:text-4xl lg:text-5xl font-display"
              style={{ ["--anime-color" as string]: accent }}
            >
              {item.title}
            </h2>

            {/* Badge row (j4a exact shapes) */}
            <div className="mb-2 flex flex-wrap items-center gap-1.5 sm:mb-3 sm:gap-2">
              {item.rating != null && (
                <div className="bg-foreground/10 border-foreground/15 inline-flex items-center gap-1 rounded-md border px-2 py-1">
                  <Star className="text-foreground/80 h-3 w-3 sm:h-3.5 sm:w-3.5" aria-hidden />
                  <span className="text-xs font-semibold text-foreground">
                    {(item.rating * 10).toFixed(0)}%
                  </span>
                </div>
              )}
              {fmt && (
                <div className="bg-background/60 border-border/30 inline-flex items-center rounded-md border px-2 py-1 text-xs font-medium">
                  {fmt}
                </div>
              )}
              {st && (
                <div className="bg-foreground/10 border-foreground/15 inline-flex items-center rounded-md border px-2 py-1 text-xs font-medium text-foreground">
                  {st}
                </div>
              )}
              {eps != null && eps > 0 && (
                <div className="bg-background/60 border-border/30 inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium">
                  <Captions className="text-foreground/30 h-3 w-3 sm:h-3.5 sm:w-3.5" aria-hidden />
                  {eps} EP
                </div>
              )}
              {item.year != null && (
                <div className="bg-background/60 border-border/30 xs:inline-flex hidden items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium">
                  <Calendar className="text-foreground/30 h-3 w-3 sm:h-3.5 sm:w-3.5" aria-hidden />
                  {item.year}
                </div>
              )}
            </div>

            {/* Genre pills */}
            {genres.length > 0 && (
              <div className="mb-3 flex flex-wrap gap-1.5 sm:mb-4 sm:gap-2">
                {genres.map((g) => (
                  <span key={g} className="bg-foreground/10 inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium">
                    {g}
                  </span>
                ))}
              </div>
            )}

            {/* Synopsis (md+, j4a clamps) */}
            {item.description && (
              <p className="text-foreground/80 mb-4 hidden max-w-xl text-sm leading-relaxed drop-shadow-sm sm:mb-5 sm:line-clamp-2 md:block md:text-base lg:line-clamp-3">
                {item.description}
              </p>
            )}

            {/* CTAs (j4a exact: rounded-xl primary + glass outline) */}
            <div className="flex flex-row gap-2 sm:gap-3">
              <Link
                href={`/watch/${item.id}`}
                aria-label={`Watch ${item.title} now`}
                className="group relative inline-flex h-10 items-center justify-center gap-2 overflow-hidden rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-lg transition-all duration-300 ease-out hover:scale-[1.02] hover:shadow-xl active:scale-[0.98] sm:h-11 sm:px-6 sm:text-base"
              >
                <Play className="h-4 w-4 fill-current transition-transform group-hover:scale-110" aria-hidden />
                <span>Watch Now</span>
              </Link>
              <Link
                href={`/anime/${item.id}`}
                aria-label={`View details for ${item.title}`}
                /* SMOOTHNESS: solid bg replaces backdrop-blur — the Details
                   button sits over the Ken Burns hero whose backdrop moves
                   every frame, so a blur here re-sampled ALL frames (continuous
                   GPU burn on the first screen). bg-background/90 + shadow
                   looks identical over the dark vignette, costs nothing. */
                className="group relative inline-flex h-10 items-center justify-center gap-2 overflow-hidden rounded-xl bg-background/90 px-4 py-2.5 text-sm font-semibold text-foreground shadow-lg transition-all duration-300 ease-out hover:bg-secondary hover:shadow-xl active:scale-[0.98] sm:h-11 sm:px-5 sm:text-base"
              >
                <Info className="h-4 w-4 transition-transform group-hover:rotate-12" aria-hidden />
                <span className="xs:inline hidden">Details</span>
                <ChevronRight className="xs:hidden h-4 w-4 transition-transform group-hover:translate-x-0.5" aria-hidden />
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function HeroSkeleton() {
  return (
    <div className="xs:pb-[85vw] relative pb-[100vw] sm:pb-[55vw] md:pb-[45vw] lg:pb-[38vw] xl:pb-[32vw] 2xl:pb-[28vw]">
      <div className="absolute inset-0 h-full w-full">
        <div className="animate-pulse bg-accent/30 absolute inset-0 h-full w-full" />
        <div className="from-background via-background/70 absolute inset-0 z-10 bg-gradient-to-r to-transparent" style={{ opacity: 0.95 }} />
        <div className="from-background via-background/50 absolute inset-0 z-10 bg-gradient-to-t to-transparent" />
      </div>
      <div className="absolute inset-0 z-20 flex items-end">
        <div className="w-full px-4 pb-4 sm:px-6 lg:px-8">
          <div className="max-w-2xl lg:max-w-3xl space-y-3">
            <div className="animate-pulse bg-accent/40 h-6 w-36 rounded-full" />
            <div className="animate-pulse bg-accent/40 h-10 w-3/4 rounded-md md:h-14" />
            <div className="flex gap-2">
              <div className="animate-pulse bg-accent/40 h-6 w-16 rounded-md" />
              <div className="animate-pulse bg-accent/40 h-6 w-12 rounded-md" />
              <div className="animate-pulse bg-accent/40 h-6 w-20 rounded-md" />
            </div>
            <div className="hidden gap-2 md:flex">
              <div className="animate-pulse bg-accent/40 h-4 w-full max-w-xl rounded" />
            </div>
            <div className="flex gap-2">
              <div className="animate-pulse bg-accent/40 h-10 w-36 rounded-xl" />
              <div className="animate-pulse bg-accent/40 h-10 w-24 rounded-xl" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function HeroCarousel({ items, loading = false }: { items: HeroItem[]; loading?: boolean }) {
  const [emblaRef, emblaApi] = useEmblaCarousel({ loop: items.length > 1, duration: 28 });
  const [current, setCurrent] = useState(0);
  const [paused, setPaused] = useState(false);

  const onSelect = useCallback(() => {
    if (emblaApi) setCurrent(emblaApi.selectedScrollSnap());
  }, [emblaApi]);

  useEffect(() => {
    if (!emblaApi) return;
    onSelect();
    emblaApi.on("select", onSelect);
    emblaApi.on("reInit", onSelect);
    return () => {
      emblaApi.off("select", onSelect);
      emblaApi.off("reInit", onSelect);
    };
  }, [emblaApi, onSelect]);

  // Autoplay — 6s, paused on hover / touch / hidden tab (j4a rhythm)
  useEffect(() => {
    if (paused || !emblaApi || items.length < 2) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") emblaApi.scrollNext();
    }, 6000);
    return () => clearInterval(t);
  }, [emblaApi, paused, items.length]);

  // Skeleton ONLY while the query is genuinely loading. A resolved-empty
  // hero renders nothing — never an eternal skeleton (the mobile "ghost
  // skeleton" report). Errors are handled by the Home error card, which
  // un-mounts the carousel entirely.
  if (loading) return <HeroSkeleton />;
  if (!items.length) return null;

  return (
    <section className="relative w-full overflow-hidden select-none" aria-roledescription="carousel" aria-label="Trending anime carousel">
      <div
        className="overflow-hidden"
        ref={emblaRef}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onTouchStart={() => setPaused(true)}
        onTouchEnd={() => setPaused(false)}
      >
        <div className="flex">
          {items.map((item, i) => (
            <div key={item.id} className="min-w-0 shrink-0 grow-0 basis-full">
              <HeroSlide item={item} rank={i + 1} />
            </div>
          ))}
        </div>
      </div>

      {/* Slide dots (j4a keeps an sr-only live region; visible dots sit
          bottom-right over the artwork) */}
      <div className="absolute right-4 bottom-4 z-30 flex items-center gap-1.5 sm:right-6 lg:right-8">
        {items.map((item, i) => (
          <button
            key={item.id}
            type="button"
            aria-label={`Go to slide ${i + 1}`}
            onClick={() => emblaApi?.scrollTo(i)}
            className={cn(
              "h-1.5 rounded-full transition-all duration-300",
              i === current ? "bg-foreground w-6" : "bg-foreground/25 hover:bg-foreground/50 w-1.5"
            )}
          />
        ))}
      </div>

      {/* Screen-reader live region (j4a exact) */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        Showing slide {current + 1} of {items.length}: {items[current]?.title}
      </div>
    </section>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   SECTION SHELL — j4a's h2 + underline tabs
   ══════════════════════════════════════════════════════════════════════════ */

function SectionTabs({
  tabs, active, onChange,
}: {
  tabs: { key: string; label: string; redDot?: boolean }[];
  active: string;
  onChange: (k: string) => void;
}) {
  return (
    <div className="mb-4 px-2 md:px-8">
      <div className="relative flex items-center">
        <div className="scrollbar-hide relative min-w-0 flex-1 overflow-x-auto overflow-y-hidden rounded-none bg-transparent p-0">
          {/* No full-width underline (user: "that white line — no need
              it"). Active state is a soft fill chip instead. */}
          <div className="flex min-w-full gap-1.5 md:min-w-0 md:gap-2">
            {tabs.map((t) => {
              const on = t.key === active;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => onChange(t.key)}
                  className={cn(
                    "relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors md:flex-none",
                    on ? "bg-foreground/10 text-foreground"
                       : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                  )}
                >
                  {t.redDot && (
                    <span className="flex items-center gap-2">
                      <span className="red-dot-pulse bg-foreground/50 h-2 w-2 rounded-full" />
                      {t.label}
                    </span>
                  )}
                  {!t.redDot && t.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function SectionHeader({ icon: Icon, title }: { icon: React.ElementType; title: string }) {
  return (
    <h2 className="text-foreground/85 flex items-center gap-2 px-2 text-lg font-semibold md:px-8 md:text-xl">
      <Icon className="h-5 w-5 text-primary" aria-hidden />
      {title}
    </h2>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   CONTINUE WATCHING — j4a-style row (localStorage history, same server:
   links go to OUR /watch/{animeId}/{episodeId} routes)
   ══════════════════════════════════════════════════════════════════════════ */

// Honest audio-language display for history cards. "sub"/"dub" are the
// generic codes; anything else (hin/tam/tel/…) is a REAL track name.
function cwLangChip(lang: string): string {
  if (lang === "sub") return "SUB";
  if (lang === "dub") return "DUB";
  return lang.toUpperCase(); // hin → HIN, tam → TAM, …
}
function cwLangLabel(lang: string): string {
  if (lang === "sub") return "Sub";
  if (lang === "dub") return "Dub";
  const names: Record<string, string> = {
    hin: "Hindi", tam: "Tamil", tel: "Telugu", ben: "Bengali",
    mal: "Malayalam", mar: "Marathi", kan: "Kannada", kor: "Korean",
  };
  return names[lang] ?? lang.charAt(0).toUpperCase() + lang.slice(1);
}

function ContinueWatchingRow() {
  const entries = useContinueWatching();
  const [, setLocation] = useLocation();
  const [removed, setRemoved] = useState<number | null>(null);
  // Storage itself caps at 10 (lib MAX_ENTRIES — oldest slide out on the 11th,
  // exactly like the old 50 cap behaved, just tighter). The row shows what's
  // stored; "See all" always links to /history (bigger cards + Clear All).
  // Removal stays possible right here via the corner ✕; the chip + See All
  // link sit in the header row so the row itself never reflows on remove.
  const all = entries.filter(e => e.animeId !== removed);
  const visible = all;

  if (!all.length) return null;
  return (
    <section className="mt-8 w-full space-y-4 px-2 md:px-4">
      <div className="flex items-center justify-between px-2 md:px-8">
        <h2 className="text-foreground/85 flex items-center gap-2 text-lg font-semibold md:text-xl">
          <History className="h-5 w-5 text-primary" aria-hidden />
          Continue Watching
          <span className="text-muted-foreground text-xs font-medium">{all.length}</span>
        </h2>
        <button
          onClick={() => navTo("/history")}
          className="tap-scale flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-bold text-primary/80 transition-colors hover:bg-primary/10 hover:text-primary"
        >
          See all
          <ChevronRight className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
      <div className="relative w-full px-0 md:px-8">
        <div className="scrollbar-hide flex gap-3 overflow-x-auto px-2 pb-2 md:gap-4 md:px-3">
          {visible.map(e => (
            <div key={e.animeId} className="group relative w-[228px] shrink-0 sm:w-[264px] md:w-[300px]">
              <a
                href={`/watch/${e.animeId}/${e.episodeId}?lang=${encodeURIComponent(e.lang)}&provider=${encodeURIComponent(e.provider)}`}
                onClick={(ev) => { ev.preventDefault(); setLocation(`/watch/${e.animeId}/${e.episodeId}?lang=${encodeURIComponent(e.lang)}&provider=${encodeURIComponent(e.provider)}`); }}
                className="cardRowLink relative block rounded-xl transition-transform duration-150 ease-out active:scale-[0.97]"
                title={`${e.title} — episode ${e.episodeNumber}`}
              >
                {/* 16:9 tube thumbnail (Havan/YouTube style) — borderless */}
                <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-surface-elevated">
                  <img
                    src={e.episodeThumb || cardPoster(e.posterUrl)}
                    alt={`${e.title} episode ${e.episodeNumber} still`}
                    loading="lazy"
                    decoding="async"
                    ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
                    onLoad={(ev) => ev.currentTarget.classList.add("img-loaded")}
                    className="cardRowImage img-fade h-full w-full object-cover"
                    style={{ objectPosition: e.episodeThumb ? "center" : "center 22%" }}
                  />
                  {/* subtle hover dim + solid play (pro grade — no backdrop-blur:
                      chips over a horizontally-scrolled row re-blur every frame) */}
                  <div className="absolute inset-0 bg-black/0 transition-colors duration-200 group-hover:bg-black/25" />
                  <div className="absolute inset-0 flex items-center justify-center">
                    <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/70 text-white opacity-80 shadow-lg transition-all duration-200 group-hover:scale-110 group-hover:opacity-100 md:opacity-0 md:group-hover:opacity-100">
                      <Play className="h-[18px] w-[18px] fill-white text-white" aria-hidden />
                    </span>
                  </div>
                  {/* episode chip — theme-aware poster chip */}
                  <div className="poster-chip absolute top-1.5 left-1.5 rounded px-1.5 py-0.5 text-[9px] font-black tracking-wider uppercase">
                    EP {e.episodeNumber}
                  </div>
                  {/* audio lang chip — real language code (HIN/TAM…), not just SUB/DUB */}
                  <div className="poster-chip absolute top-1.5 right-1.5 rounded px-1 py-0.5 text-[8px] font-bold tracking-wider uppercase opacity-90">
                    {cwLangChip(e.lang)}
                  </div>
                  {/* playback progress bar — accent-colored (follows settings) */}
                  {typeof e.progress === "number" && e.progress > 0.01 && (
                    <div className="absolute inset-x-0 bottom-0 h-[3px] bg-foreground/15">
                      <div
                        className="bg-primary h-full"
                        style={{ width: `${Math.round(e.progress * 100)}%` }}
                      />
                    </div>
                  )}
                </div>
                {/* Meta below thumbnail (YouTube row structure) */}
                <p className="cardRowTitle mt-2 line-clamp-1 text-sm font-semibold text-foreground">
                  {e.title}
                </p>
                <p className="mt-0.5 text-[11px] font-medium text-muted-foreground">
                  Episode {e.episodeNumber} · {cwLangLabel(e.lang)} · Resume
                </p>
              </a>
              {/* Remove button — ALWAYS visible (touch devices have no hover;
                  user spec: a ✕ in the corner of every card). Sits just OUTSIDE
                  the thumbnail's top-right corner (YouTube-style) so it never
                  covers the audio-lang chip. */}
              <button
                onClick={(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  removeFromContinueWatching(e.animeId);
                  setRemoved(e.animeId);
                }}
                aria-label={`Remove ${e.title} from continue watching`}
                className="absolute -top-2 -right-2 z-20 flex h-7 w-7 items-center justify-center rounded-full bg-background text-foreground/70 shadow-lg ring-1 ring-foreground/20 transition-all hover:bg-destructive hover:text-destructive-foreground hover:ring-destructive/40 active:scale-90"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ── My Favorites row (j4a "My Favorites") ──────────────────────────────────
   Local favorites saved from the details page's ⋯ → Add to Favorites menu.
   Sparkles icon + heart count badge + "Your favorite anime collection"
   subtitle (j4a exact copy). Hides itself when the list is empty. */
function FavoritesRow() {
  const favorites = useFavorites();

  if (!favorites.length) return null;

  return (
    <section className="mt-8 w-full space-y-4 px-2 md:px-4">
      <div className="flex items-center justify-between px-2 md:px-8">
        <h2 className="text-foreground/85 flex items-center gap-2 text-lg font-semibold md:text-xl">
          <Sparkles className="h-5 w-5 text-primary" aria-hidden />
          My Favorites
          <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold text-primary">
            <Heart className="h-3 w-3 fill-primary" aria-hidden />
            {favorites.length}
          </span>
        </h2>
        <span className="text-muted-foreground hidden text-xs font-medium sm:inline">Your favorite anime collection</span>
      </div>
      <div className="relative w-full px-0 md:px-8">
        <div className="scrollbar-hide flex gap-2 overflow-x-auto px-2 pb-2 md:gap-3 md:px-3">
          {favorites.map((f, i) => (
            <div key={f.animeId} className="w-[115px] shrink-0 md:w-[165px]">
              <AnimeCard
                item={{
                  id: f.animeId,
                  title: f.title,
                  posterUrl: f.posterUrl,
                  color: f.color ?? null,
                }}
                index={i}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ── My AniList row ────────────────────────────────────────────────────────
   The signed-in user's AniList Watching + Rewatching entries, most recently
   updated first — live from the AniList GraphQL API (no local copy). Only
   renders while connected, so signed-out visitors see zero layout change.

   NO SKELETON — ever. History: this row used to render a skeleton while
   the collection query loaded (later gated behind a 600ms delay). On
   mobile networks the query regularly ran past that gate, the skeleton
   appeared, and then the list resolved EMPTY (or errored) — the row
   vanished and users saw exactly the reported "ghost skeleton section
   that shows then disappears, never loads". A skeleton for a row that
   may legitimately turn out empty is a lie. Now: render NOTHING while
   loading; when items arrive the row rises in softly (animate-rise).
   Empty/error stays invisible — zero flash, zero ghost, guaranteed. */
function AniListRow() {
  const { connected, user } = useAniList();
  const { data: items } = useAniListCollection();

  if (!connected) return null;
  if (!items?.length) return null;

  return (
    <section className="animate-rise mt-8 w-full space-y-4 px-2 md:px-4">
      <div className="flex items-center justify-between px-2 md:px-8">
        <h2 className="text-foreground/85 flex items-center gap-2 text-lg font-semibold md:text-xl">
          <BookmarkPlus className="h-5 w-5 text-primary" aria-hidden />
          My AniList
          <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold text-primary">
            {items.length}
          </span>
        </h2>
        <span className="hidden text-xs font-medium text-muted-foreground sm:inline">
          {user?.name ? `${user.name} — currently watching` : "Synced from your AniList"}
        </span>
      </div>
      <div className="relative w-full px-0 md:px-8">
        <div className="scrollbar-hide flex gap-2 overflow-x-auto px-2 pb-2 md:gap-3 md:px-3">
          {items.map((it, i) => (
            <div key={it.entryId} className="w-[115px] shrink-0 md:w-[165px]">
              <AnimeCard
                item={{
                  id: it.media.id,
                  title: it.media.title,
                  posterUrl: it.media.posterUrl,
                  color: it.media.color,
                  episodes: it.media.episodes,
                  score: it.media.averageScore != null ? +(it.media.averageScore / 10).toFixed(1) : undefined,
                  status: it.media.status,
                }}
                index={i}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   PAGE
   ══════════════════════════════════════════════════════════════════════════ */

export function Home() {
  const { data, isLoading, isError, refetch } = useHome();
  const hero = data?.hero ?? [];
  const { settings } = useSettings();
  const sections = useMemo(() => {
    const map = new Map<string, CardItem[]>();
    (data?.sections ?? []).forEach((s) => map.set(s.title, s.items));
    return map;
  }, [data]);

  // Explore tabs (j4a: Newest / Top Airing / Top Rated / Upcoming)
  const [exploreTab, setExploreTab] = useState("airing");
  const exploreTabs = [
    { key: "airing",   label: "Newest" },
    { key: "trending", label: "Top Airing" },
    { key: "rated",    label: "Top Rated" },
    { key: "upcoming", label: "Upcoming", redDot: true },
  ];
  const exploreMap: Record<string, string> = {
    airing: "Currently Airing",
    trending: "Trending Now",
    rated: "Top Rated All Time",
    upcoming: "Coming Soon",
  };
  const exploreItems = sections.get(exploreMap[exploreTab]) ?? [];

  // Most tabs (j4a: Popular / Favorite)
  const [mostTab, setMostTab] = useState("popular");
  const mostTabs = [
    { key: "popular",  label: "Popular" },
    { key: "favorite", label: "Favorite" },
  ];
  const mostMap: Record<string, string> = {
    popular: "Most Popular",
    favorite: "Most Favorited",
  };
  const mostItems = sections.get(mostMap[mostTab]) ?? [];

  return (
    <div className="w-full">

      {/* 0 ─ Feed error card (replaces ETERNAL skeletons on failure).
          History: when /api/home failed on a flaky mobile connection,
          every skeleton just kept pulsing forever — the "ghost skeleton
          that never loads" report. Now the failure is stated plainly and
          retryable; local rows (Continue Watching / Favorites) stay. */}
      {isError && (
        <div className="animate-rise mx-4 mt-6 rounded-xl border border-foreground/10 bg-foreground/[0.03] p-6 text-center md:mx-8 md:p-8">
          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-foreground/5">
            <CircleAlert className="h-5 w-5 text-foreground/60" aria-hidden />
          </div>
          <p className="text-sm font-semibold">Couldn't load the feed</p>
          <p className="text-muted-foreground mt-1 text-xs">
            Check your connection and try again.
          </p>
          <button
            type="button"
            onClick={() => refetch()}
            className="tap-scale bg-foreground/[0.06] hover:bg-foreground/[0.1] mt-4 rounded-lg px-4 py-2 text-xs font-bold ring-1 ring-foreground/10 transition-all"
          >
            Retry
          </button>
        </div>
      )}

      {/* 1 ─ Trending hero carousel (skeleton ONLY while genuinely
          loading — never on error, never forever) */}
      {!isError && <HeroCarousel items={hero} loading={isLoading} />}

      {/* 1.5 ─ Continue Watching (localStorage history, j4a row) —
          hidden when "Show Continue Watching" is off (settings page) */}
      {settings.showContinueWatching && <ContinueWatchingRow />}

      {/* 1.6 ─ My Favorites (localStorage favorites, j4a row) */}
      <FavoritesRow />

      {/* 1.7 ─ My AniList (live Watching list, only when connected) */}
      <AniListRow />

      {/* 2 ─ Explore (j4a shell) — cv-auto: below-fold row skipped by the
          browser until near-viewport (scroll perf). Hidden on error —
          the error card says what happened; no ghost skeletons. */}
      {!isError && (
        <section className="cv-auto mt-8 w-full space-y-4 px-2 md:px-4">
          <SectionHeader icon={Compass} title="Explore" />
          <SectionTabs tabs={exploreTabs} active={exploreTab} onChange={setExploreTab} />
          <div className="tab-swap relative w-full px-0 md:px-8" key={exploreTab}>
            {isLoading ? (
              <div className="scrollbar-hide flex gap-2 overflow-hidden px-2 pb-2 md:gap-3 md:px-3">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="w-[115px] shrink-0 md:w-[165px]">
                    <AnimeCardSkeleton />
                  </div>
                ))}
              </div>
            ) : (
              <RowSlider items={exploreItems} ariaLabel={`${exploreTab} anime`} />
            )}
          </div>
        </section>
      )}

      {/* 3 ─ Most (j4a shell) — cv-auto: below-fold row. Hidden on error. */}
      {!isError && (
        <section className="cv-auto mt-8 w-full space-y-4 px-2 md:px-4">
          <SectionHeader icon={Trophy} title="Most" />
          <SectionTabs tabs={mostTabs} active={mostTab} onChange={setMostTab} />
          <div className="tab-swap relative w-full px-0 md:px-8" key={mostTab}>
            {isLoading ? (
              <div className="scrollbar-hide flex gap-2 overflow-hidden px-2 pb-2 md:gap-3 md:px-3">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="w-[115px] shrink-0 md:w-[165px]">
                    <AnimeCardSkeleton />
                  </div>
                ))}
              </div>
            ) : (
              <RowSlider items={mostItems} ariaLabel={`${mostTab} anime`} showEpisodes />
            )}
          </div>
        </section>
      )}

      {/* Simple footer — borderless; "ani" carries the accent color */}
      <footer className="mt-12 px-4 py-8 md:px-8">
        <div className="mx-auto flex max-w-7xl flex-col items-center gap-3 text-center">
          <Link href="/" className="flex items-center gap-0.5">
            <span className="font-display text-primary text-lg font-black lowercase">ani</span>
            <span className="font-display text-foreground/70 text-base font-bold lowercase">stream</span>
          </Link>
          <p className="text-muted-foreground text-xs">
            Watch anime online free — powered by AniList data.
          </p>
          <nav className="text-muted-foreground mt-1 flex items-center gap-4 text-xs">
            <Link href="/" className="hover:text-foreground transition-colors lowercase">Home</Link>
            <Link href="/browse" className="hover:text-foreground transition-colors lowercase">Browse</Link>
            <Link href="/schedule" className="hover:text-foreground transition-colors lowercase">Schedule</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
