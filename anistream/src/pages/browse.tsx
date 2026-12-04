import { useState, useEffect, useRef, useCallback } from "react";
import { Search, SlidersHorizontal, X, ChevronDown, Star, Tv2, Film, RotateCcw, Play } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { cn, cardPoster } from "../lib/utils";
import { apiUrl } from "../lib/api";
import { withClientHeader } from "../lib/custom-fetch";

// ──────────────────────────────────────────────────────────────────────────────
// Browse — j4a-style top: ONE clean search bar + a "Filters" button that
// expands a collapsible panel of full-width selects (Genres / Year / Season /
// Format / Status / Sort). Bottom (result grid) unchanged from ours.
//
// Replaces the old always-visible "genre pill row + filter chip row" (the
// user's "chartered buttons") with just4anime.online/browse's calmer layout:
//   [ Search anime… ───────────────────── ] [ ⚙ Filters (2) ]
//   ┌ collapsible panel (animated height) ─────────────────┐
//   │ [Genres] [Year] [Season] [Format] [Status] [Sort]     │
//   │ …active chips + Clear all                             │
//   └───────────────────────────────────────────────────────┘
//   Showing 18+ results
//   [ poster grid ]
//
// PERF NOTE — no framer-motion in the grid anymore. The old
// staggerContainer/AnimatePresence remount ran 18 JS-driven springs on the
// main thread every filter change (the browse "glitch"); cards now mount
// with the pure-CSS `card-in` stagger (compositor-only, zero main-thread
// cost) exactly like the home rows.
// ──────────────────────────────────────────────────────────────────────────────

// ── Types ──────────────────────────────────────────────────────────────────────
interface BrowseItem {
  id: number; title: string; posterUrl: string;
  type?: string | null; year?: number | null; rating?: number | null;
}
interface BrowseResult { items: BrowseItem[]; hasNextPage: boolean; total?: number; }

// ── Filter config ──────────────────────────────────────────────────────────────
const GENRES = ["Action","Adventure","Comedy","Drama","Ecchi","Fantasy","Horror","Mahou Shoujo","Mecha","Music","Mystery","Psychological","Romance","Sci-Fi","Slice of Life","Sports","Supernatural","Thriller"];
const YEARS = Array.from({ length: 35 }, (_, i) => String(new Date().getFullYear() - i));
const SEASONS = ["WINTER","SPRING","SUMMER","FALL"];
const FORMATS = [
  { value: "TV", label: "TV" }, { value: "MOVIE", label: "Movie" },
  { value: "OVA", label: "OVA" }, { value: "ONA", label: "ONA" },
  { value: "SPECIAL", label: "Special" },
];
const STATUSES = [
  { value: "RELEASING", label: "Airing" },
  { value: "FINISHED", label: "Finished" },
  { value: "NOT_YET_RELEASED", label: "Upcoming" },
];
const SORTS = [
  { value: "POPULARITY_DESC", label: "Popularity" },
  { value: "SCORE_DESC", label: "Top Rated" },
  { value: "TRENDING_DESC", label: "Trending" },
  { value: "UPDATED_AT_DESC", label: "Latest" },
  { value: "START_DATE_DESC", label: "Newest" },
];

interface Filters {
  search: string; genre: string; year: string;
  season: string; format: string; status: string; sort: string; page: number;
}
const DEFAULT: Filters = { search: "", genre: "", year: "", season: "", format: "", status: "", sort: "POPULARITY_DESC", page: 1 };

// ── Fetch ──────────────────────────────────────────────────────────────────────
function buildUrl(f: Filters) {
  const p = new URLSearchParams();
  if (f.search)  p.set("search", f.search);
  if (f.genre)   p.set("genre", f.genre);
  if (f.year)    p.set("year", f.year);
  if (f.season)  p.set("season", f.season);
  if (f.format)  p.set("format", f.format);
  if (f.status)  p.set("status", f.status);
  if (f.sort)    p.set("sort", f.sort);
  p.set("page", String(f.page));
  return apiUrl(`/api/browse?${p}`);
}

// ── Filter control — NATIVE <select> (user spec 2026-10-10) ──────────────────
// The old custom popover (button + absolute dropdown) was physically CLIPPED:
// the collapsible panel needs overflow-hidden for the 0fr→1fr animation, and
// that same overflow chopped off every dropdown that extended past the panel's
// bottom edge — on phones most of the list was simply invisible ("not loading
// that buttons", "can't select the things").
//
// A native <select> fixes this at the root: tapping it opens the BROWSER's own
// picker (Chrome's bottom-sheet popup on Android, native dropdown on desktop),
// which nothing can clip, with OS-grade scrolling + type-ahead for free. The
// trigger is still fully themed (appearance-none + our border/active styles).
// The first <option> doubles as the clear action ("All Genres" → value="").
function FilterSelect({
  label, value, options, onChange, allLabel = "All", icon: Icon, isActive,
}: {
  label: string; value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
  /** text shown for the clear/empty option — e.g. "All Genres" */
  allLabel?: string;
  icon?: React.ComponentType<{ className?: string }>;
  /** visual active state — Sort stays neutral at its default value */
  isActive?: boolean;
}) {
  const active = isActive != null ? isActive : !!value;

  return (
    <div className="relative w-full">
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={cn(
          "flex h-10 w-full cursor-pointer appearance-none items-center truncate whitespace-nowrap rounded-lg border px-3 pr-8 text-xs font-semibold outline-none transition-all md:h-10 md:text-sm",
          Icon && "pl-9",
          active
            ? "border-primary/45 bg-primary/10 text-primary"
            : "border-foreground/[0.12] bg-foreground/[0.04] text-foreground/60 hover:border-foreground/25 hover:text-foreground",
        )}
      >
        <option value="">{allLabel}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      {/* left icon (purely decorative, never intercepts the tap) */}
      {Icon && (
        <Icon className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 shrink-0" aria-hidden />
      )}
      {active ? (
        // Clear button — a real button ON TOP of the select's right edge.
        // Hit-testing lands on it (it's the topmost element there), so tapping
        // ✕ clears instantly without opening the native picker.
        <button
          type="button"
          aria-label={`Clear ${label}`}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); onChange(""); }}
          className="absolute right-1.5 top-1/2 z-10 flex h-8 w-7 -translate-y-1/2 items-center justify-center rounded-md text-primary/80 transition-colors hover:text-primary active:scale-90"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      ) : (
        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 shrink-0 text-muted-foreground" aria-hidden />
      )}
    </div>
  );
}

// ── Browse Item Card ──────────────────────────────────────────────────────────
// NOTE: this is a real <a href> (not a button + setLocation) on purpose — the
// nav-soul capture-phase interceptor picks it up, holds the old page while
// the details data + route chunk prefetch, and the poster play overlay stays
// readable for the whole hold (user spec: tap feedback every single time).
function BrowseCard({ item, index }: { item: BrowseItem; index: number }) {
  return (
    <div
      className="card-in"
      style={{ animationDelay: `${Math.min(index, 10) * 30}ms` }}
    >
      <a
        href={`/anime/${item.id}`}
        aria-label={`${item.title} — view details`}
        className="tap-scale group text-left w-full flex flex-col gap-1.5 select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-foreground/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded-xl"
      >
        <div className="w-full aspect-[2/3] overflow-hidden rounded-xl border border-foreground/10 bg-secondary relative">
          <img
            src={cardPoster(item.posterUrl)}
            alt={item.title}
            loading="lazy"
            decoding="async"
            ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
            onLoad={(e) => e.currentTarget.classList.add("img-loaded")}
            className="img-fade w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
          {/* Rating badge — theme-aware (.poster-chip: white pill in light
              mode, near-black in dark; star + score inherit its text color) */}
          {item.rating != null && (
            <div className="poster-chip absolute top-1.5 right-1.5 flex items-center gap-0.5 px-1.5 py-0.5 rounded-lg">
              <Star className="w-2.5 h-2.5 fill-current" />
              <span className="text-[9px] font-bold">{item.rating.toFixed(1)}</span>
            </div>
          )}
          {/* Hover play circle — homepage AnimeCard EXACT (user spec
              2026-10-11: "the YouTube-like logo you used on the homepage,
              exactly that in the browse page too"): same 48px/56px circle,
              same lucide Play mark + ml-0.5 optical centering, same
              primary tint + scale-110 pop — and NO dark scrim over the
              poster (the homepage shows the bare poster + circle, so this
              does too). group-active keeps the circle visible through the
              nav-soul hold after a mobile tap. */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 ease-out group-hover:opacity-100 group-focus-within:opacity-100 group-active:opacity-100">
            <div className="bg-primary/90 flex h-12 w-12 items-center justify-center rounded-full shadow-lg transition-transform duration-150 group-hover:scale-110 md:h-14 md:w-14">
              <Play className="text-primary-foreground ml-0.5 h-5 w-5 fill-current md:h-6 md:w-6" />
            </div>
          </div>
        </div>
        <div>
          <p className="text-[11px] font-semibold text-foreground/85 group-hover:text-foreground transition-colors leading-snug line-clamp-2">
            {item.title}
          </p>
          <div className="flex items-center gap-1.5 mt-0.5">
            {item.type && (
              <span className="flex items-center gap-0.5 text-[10px] text-foreground/45">
                {item.type === "MOVIE" ? <Film className="w-2.5 h-2.5" /> : <Tv2 className="w-2.5 h-2.5" />}
                {item.type === "TV" ? "TV" : item.type === "MOVIE" ? "Movie" : item.type}
              </span>
            )}
            {item.year && <span className="text-[10px] text-foreground/40">{item.year}</span>}
          </div>
        </div>
      </a>
    </div>
  );
}

// ── Skeleton ──────────────────────────────────────────────────────────────────
function GridSkeleton({ count = 18 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="flex flex-col gap-1.5">
          <div className="w-full aspect-[2/3] shimmer rounded-xl" />
          <div className="h-3 shimmer rounded-full w-3/4" />
          <div className="h-2.5 shimmer rounded-full w-1/3" />
        </div>
      ))}
    </>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────
export function Browse() {
  const [filters, setFilters] = useState<Filters>(DEFAULT);
  const [inputVal, setInputVal] = useState("");
  const [allItems, setAllItems] = useState<BrowseItem[]>([]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const set = useCallback(<K extends keyof Filters>(k: K, v: Filters[K]) => {
    setFilters(f => ({ ...f, [k]: v, page: 1 }));
    setAllItems([]);
  }, []);

  // Debounce search
  function handleSearchInput(v: string) {
    setInputVal(v);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setFilters(f => ({ ...f, search: v, page: 1 }));
      setAllItems([]);
    }, 420);
  }

  function clearSearch() {
    setInputVal("");
    set("search", "");
  }

  const { data, isFetching, isError, refetch } = useQuery<BrowseResult>({
    queryKey: ["browse", filters],
    queryFn: () => fetch(buildUrl(filters), { headers: withClientHeader() }).then(r => r.json()),
    staleTime: 3 * 60 * 1000,
    placeholderData: (prev) => prev,
  });

  // Accumulate pages
  useEffect(() => {
    if (!data?.items) return;
    if (filters.page === 1) {
      setAllItems(data.items);
    } else {
      setAllItems(prev => {
        const ids = new Set(prev.map(x => x.id));
        return [...prev, ...data.items.filter(x => !ids.has(x.id))];
      });
    }
  }, [data, filters.page]);

  function loadMore() {
    setFilters(f => ({ ...f, page: f.page + 1 }));
  }

  const activeCount = [
    filters.genre, filters.year, filters.season, filters.format, filters.status,
  ].filter(Boolean).length;
  const hasActiveFilter = activeCount > 0 || !!filters.search;
  const showingLoading = isFetching && filters.page === 1;

  // Chip data for the active-filter summary row inside the panel
  const activeChips: { label: string; clear: () => void }[] = [];
  if (filters.genre) activeChips.push({ label: filters.genre, clear: () => set("genre", "") });
  if (filters.year) activeChips.push({ label: filters.year, clear: () => set("year", "") });
  if (filters.season) activeChips.push({ label: filters.season.charAt(0) + filters.season.slice(1).toLowerCase(), clear: () => set("season", "") });
  if (filters.format) activeChips.push({ label: FORMATS.find(f => f.value === filters.format)?.label ?? filters.format, clear: () => set("format", "") });
  if (filters.status) activeChips.push({ label: STATUSES.find(s => s.value === filters.status)?.label ?? filters.status, clear: () => set("status", "") });
  if (filters.search) activeChips.push({ label: `“${filters.search}”`, clear: clearSearch });

  return (
    <div className="max-w-screen-xl mx-auto w-full px-4 sm:px-5 py-5 space-y-4">

      {/* ── Search + Filters trigger (j4a row) ── */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-foreground/45" aria-hidden />
          <input
            type="text"
            value={inputVal}
            onChange={e => handleSearchInput(e.target.value)}
            placeholder="Search anime..."
            className="h-11 w-full min-w-0 rounded-xl border border-foreground/[0.14] bg-foreground/[0.05] pl-10 pr-10 text-sm text-foreground/90
              placeholder:text-foreground/40 outline-none transition-all focus:border-primary/50 focus:bg-foreground/[0.07] focus:ring-[3px] focus:ring-primary/15 md:h-11 md:text-base"
          />
          {inputVal && (
            <button onClick={clearSearch}
              aria-label="Clear search"
              className="tap-scale absolute right-3 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center
                rounded-full bg-foreground/10 hover:bg-foreground/20 text-foreground/50 hover:text-foreground transition-all"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <button
          onClick={() => setFiltersOpen(v => !v)}
          aria-expanded={filtersOpen}
          className={cn(
            "tap-scale relative flex h-11 w-11 shrink-0 items-center justify-center gap-2 rounded-xl border text-xs font-semibold transition-all md:h-11 md:w-auto md:px-4",
            filtersOpen || activeCount > 0
              ? "border-primary/45 bg-primary/10 text-primary"
              : "border-foreground/[0.14] bg-foreground/[0.04] text-foreground/60 hover:border-foreground/25 hover:text-foreground",
          )}
        >
          <SlidersHorizontal className="h-4 w-4 shrink-0" aria-hidden />
          <span className="hidden md:inline">Filters</span>
          {activeCount > 0 && (
            <span className="absolute -right-1.5 -top-1.5 flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-black text-primary-foreground shadow-md md:static md:h-auto md:min-w-0 md:rounded-full md:px-1.5 md:py-0.5 md:text-[10px]">
              {activeCount}
            </span>
          )}
        </button>
      </div>

      {/* ── Collapsible filters panel (j4a exact pattern) ── */}
      <div
        className="grid transition-[grid-template-rows] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
        style={{ gridTemplateRows: filtersOpen ? "1fr" : "0fr" }}
      >
        <div className="overflow-hidden">
          <div className="mt-1 space-y-3 rounded-xl border border-foreground/[0.08] bg-foreground/[0.03] p-3">
            {/* Selects — 2 cols mobile (Genres spans both), 3 md, 6 lg.
                All NATIVE <select>s — the browser's own picker popup opens on
                tap (Chrome bottom-sheet on Android), impossible to clip. */}
            <div className="grid grid-cols-2 gap-2 md:grid-cols-3 md:gap-3 lg:grid-cols-6">
              <div className="col-span-2 md:col-span-1">
                <FilterSelect
                  label="Genres" value={filters.genre}
                  options={GENRES.map(g => ({ value: g, label: g }))}
                  onChange={v => set("genre", v)}
                  allLabel="All Genres"
                />
              </div>
              <FilterSelect
                label="Year" value={filters.year}
                options={YEARS.map(y => ({ value: y, label: y }))}
                onChange={v => set("year", v)}
                allLabel="All Years"
              />
              <FilterSelect
                label="Season" value={filters.season}
                options={SEASONS.map(s => ({ value: s, label: s.charAt(0) + s.slice(1).toLowerCase() }))}
                onChange={v => set("season", v)}
                allLabel="All Seasons"
              />
              <FilterSelect
                label="Format" value={filters.format}
                options={FORMATS}
                onChange={v => set("format", v)}
                allLabel="All Formats"
              />
              <FilterSelect
                label="Status" value={filters.status}
                options={STATUSES}
                onChange={v => set("status", v)}
                allLabel="All Status"
              />
              <FilterSelect
                label="Sort" value={filters.sort}
                options={SORTS}
                allLabel="Default"
                isActive={filters.sort !== "POPULARITY_DESC"}
                onChange={v => set("sort", v || "POPULARITY_DESC")}
              />
            </div>

            {/* Active chips + Clear all */}
            {hasActiveFilter && (
              <div className="flex flex-wrap items-center gap-1.5 border-t border-foreground/[0.06] pt-2.5">
                {activeChips.map((c, i) => (
                  <button
                    key={i}
                    onClick={c.clear}
                    className="tap-scale flex items-center gap-1 rounded-full bg-primary/12 px-2.5 py-1 text-[10px] font-bold text-primary ring-1 ring-primary/25 transition-colors hover:bg-primary/20"
                  >
                    {c.label}
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                ))}
                <button
                  onClick={() => { setFilters(DEFAULT); setInputVal(""); setAllItems([]); }}
                  className="tap-scale ml-auto flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-bold text-foreground/50 ring-1 ring-foreground/[0.12] transition-colors hover:text-destructive hover:ring-destructive/30"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden />
                  Clear all
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Result count ── */}
      {!showingLoading && allItems.length > 0 && (
        <p className="text-muted-foreground text-xs font-medium md:text-sm">
          Showing {allItems.length}{data?.hasNextPage ? "+" : ""} results
        </p>
      )}

      {/* ── Grid (CSS stagger — no framer-motion, see header note) ── */}
      <div
        key={`${filters.search}-${filters.genre}-${filters.year}-${filters.season}-${filters.format}-${filters.status}-${filters.sort}-${filters.page === 1 ? 'p1' : 'p2'}`}
        className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3"
      >
        {isError && filters.page === 1 ? (
          <div className="col-span-full flex flex-col items-center justify-center py-20 gap-3 text-center animate-rise">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-6 w-6" aria-hidden>
                <circle cx="12" cy="12" r="10" /><path d="m15 9-6 6M9 9l6 6" />
              </svg>
            </div>
            <p className="text-sm font-semibold text-foreground">Couldn't load the catalog</p>
            <p className="text-xs text-muted-foreground/70 max-w-xs">
              The catalog service didn't answer. It's usually back in a moment.
            </p>
            <button
              onClick={() => refetch()}
              className="tap-scale rounded-lg bg-primary px-5 py-2.5 text-sm font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110"
            >
              Try again
            </button>
          </div>
        ) : showingLoading
          ? <GridSkeleton count={18} />
          : allItems.map((item, i) => <BrowseCard key={item.id} item={item} index={i} />)
        }
        {isFetching && filters.page > 1 && <GridSkeleton count={6} />}
      </div>

      {/* ── Empty ── */}
      {!isFetching && allItems.length === 0 && (
        <div className="animate-rise py-20 flex flex-col items-center gap-3 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-foreground/[0.05]">
            <Search className="h-6 w-6 text-foreground/35" aria-hidden />
          </div>
          <p className="text-foreground/50 text-sm font-medium">No anime found</p>
          <p className="text-foreground/30 text-xs">Try adjusting your filters</p>
        </div>
      )}

      {/* ── Load more ── */}
      {!isFetching && data?.hasNextPage && allItems.length > 0 && (
        <div className="flex justify-center pt-2 pb-6">
          <button
            onClick={loadMore}
            className="tap-scale px-8 py-3 rounded-xl bg-foreground/[0.06] hover:bg-foreground/[0.10] border border-foreground/15
              text-sm font-semibold text-foreground/65 hover:text-foreground transition-all"
          >
            Load More
          </button>
        </div>
      )}
    </div>
  );
}
