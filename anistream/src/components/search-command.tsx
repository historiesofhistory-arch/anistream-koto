import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQuery, keepPreviousData } from "@tanstack/react-query";
import { Search, TrendingUp, ArrowUp, ArrowDown, CornerDownLeft } from "lucide-react";
import { cn, cardPoster } from "../lib/utils";
import { apiUrl } from "../lib/api";
import { withClientHeader } from "../lib/custom-fetch";
import { navTo } from "../lib/nav-soul";

/* ────────────────────────────────────────────────────────────────────────────
   SearchCommand — just4anime.online's search, exact.

   A CENTERED command palette (Radix Dialog at top-50%/left-50%, sm:max-w-lg,
   zoom-in-95 open animation) — NOT a full-screen page.

   • Header icon button (or Ctrl/Cmd+K anywhere) opens it.
   • Typing debounces 300ms → /api/anime/search.
   • Each result: poster (70×90 / 75×100) + status badge + trending score %
     + bold title + 2-line synopsis — j4a's exact item layout, with
     staggered fade-in.
   • ↑/↓ navigate, Enter → /anime/{id} (j4a behavior), ESC closes.
   • Fixed bottom keyboard-hints bar inside the dialog (j4a exact).
   ──────────────────────────────────────────────────────────────────────────── */

interface SearchResult {
  id: number;
  title: string;
  posterUrl: string;
  type?: string | null;
  year?: number | null;
  color?: string | null;
  score?: number | null;
  status?: string | null;
  description?: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  FINISHED: "Completed",
  RELEASING: "Airing",
  NOT_YET_RELEASED: "Upcoming",
  CANCELLED: "Cancelled",
  HIATUS: "Hiatus",
};

function statusLabel(s?: string | null) {
  if (!s) return null;
  return STATUS_LABELS[s.toUpperCase()] ?? s;
}

export function useSearchQuery(q: string, enabled: boolean) {
  const [debounced, setDebounced] = useState(q);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  return useQuery<{ results: SearchResult[] }>({
    queryKey: ["search-palette", debounced],
    queryFn: () =>
      fetch(apiUrl(`/api/anime/search?q=${encodeURIComponent(debounced)}`), {
        headers: withClientHeader(),
      }).then((r) => r.json()),
    enabled: enabled && debounced.trim().length > 0,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

export function SearchCommand({
  open,
  setOpen,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
}) {
  const [, setLocation] = useLocation();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const { data, isFetching } = useSearchQuery(query, open);
  const results = data?.results ?? [];

  // Reset the input whenever the dialog is opened fresh.
  useEffect(() => {
    if (open) {
      setQuery("");
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  // Global Ctrl/Cmd+K hotkey (j4a behavior).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  const go = (id: number) => {
    setOpen(false);
    // navTo (not raw setLocation): search results get the same
    // hold-then-swap soul navigation as every other card surface.
    navTo(`/anime/${id}`);
  };

  // ↑/↓ roving focus across result buttons (j4a/cmdk behavior).
  const listRef = useRef<HTMLDivElement>(null);
  const moveFocus = (dir: 1 | -1) => {
    const items = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]') ?? []
    );
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = idx < 0 ? (dir === 1 ? 0 : items.length - 1) : (idx + dir + items.length) % items.length;
    items[next]?.focus();
    items[next]?.scrollIntoView({ block: "nearest" });
  };

  return (
    <>
      {/* Backdrop */}
      <div
        className={cn(
          "fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm transition-opacity duration-200",
          open ? "opacity-100" : "pointer-events-none opacity-0"
        )}
        onClick={() => setOpen(false)}
        aria-hidden
      />

      {/* Centered palette (j4a: fixed top-50% left-50% sm:max-w-lg zoom-in) */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search anime"
        className={cn(
          "fixed top-1/2 left-1/2 z-[101] grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-0 rounded-lg border border-border/50 bg-background shadow-2xl duration-200 sm:max-w-lg overflow-hidden p-0 outline-none",
          open ? "animate-in fade-in-0 zoom-in-95" : "pointer-events-none opacity-0 scale-95"
        )}
        style={{ display: open ? "grid" : "none" }}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
      >
        {/* Input row */}
        <div className="flex h-9 items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 opacity-50" />
          <input
            ref={inputRef}
            data-slot="command-input"
            className="placeholder:text-muted-foreground flex h-10 w-full rounded-md bg-transparent py-3 outline-none disabled:cursor-not-allowed disabled:opacity-50 text-base"
            placeholder="Search for anime..."
            cmdk-input=""
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                // Enter → ALWAYS the full search page (user request): never
                // auto-opens the first result. If the user has moved focus
                // onto a specific result with ↑/↓, that result opens instead.
                const focused = document.activeElement as HTMLElement | null;
                const focusedId = focused?.getAttribute("data-id");
                if (focusedId) {
                  e.preventDefault();
                  go(Number(focusedId));
                } else if (query.trim()) {
                  e.preventDefault();
                  setOpen(false);
                  setLocation(`/search?q=${encodeURIComponent(query.trim())}`);
                }
              }
              if (e.key === "ArrowDown") { e.preventDefault(); moveFocus(1); }
              if (e.key === "ArrowUp") { e.preventDefault(); moveFocus(-1); }
            }}
          />
        </div>

        {/* Results list (j4a: max-h-[500px] pb-16 for hints bar) */}
        <div
          ref={listRef}
          className="scrollbar-hide max-h-[500px] min-h-[120px] overflow-y-auto overscroll-contain pb-16 scroll-py-1"
          role="listbox"
          aria-label="Suggestions"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); moveFocus(1); }
            if (e.key === "ArrowUp") { e.preventDefault(); moveFocus(-1); }
          }}
        >
          {query.trim() === "" ? (
            <div className="py-10 text-center">
              <Search className="text-muted-foreground mx-auto mb-3 h-10 w-10" strokeWidth={1.5} />
              <p className="text-base font-bold">Search anime</p>
              <p className="text-muted-foreground mt-2 text-sm">
                Type to find anime by title — Enter opens the search page
              </p>
            </div>
          ) : isFetching && results.length === 0 ? (
            <div className="space-y-2 p-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex items-start gap-3 p-1.5">
                  <div className="h-[90px] w-[70px] shrink-0 animate-pulse rounded-lg bg-muted" />
                  <div className="flex-1 space-y-2 py-1">
                    <div className="h-4 w-24 animate-pulse rounded-full bg-muted" />
                    <div className="h-3.5 w-full animate-pulse rounded-md bg-muted" />
                    <div className="h-2.5 w-3/4 animate-pulse rounded-md bg-muted" />
                  </div>
                </div>
              ))}
            </div>
          ) : results.length === 0 ? (
            <div className="py-10 text-center">
              <Search className="text-muted-foreground mx-auto mb-3 h-10 w-10" strokeWidth={1.5} />
              <p className="text-base font-bold">No anime found</p>
              <p className="text-muted-foreground mt-2 text-sm">Try adjusting your search terms</p>
            </div>
          ) : (
            <div className="p-1.5">
              {results.map((r, i) => {
                const accent = r.color || "hsl(var(--primary))";
                const st = statusLabel(r.status);
                return (
                  <button
                    key={r.id}
                    type="button"
                    role="option"
                    data-id={r.id}
                    aria-selected={i === 0}
                    onClick={() => go(r.id)}
                    className="cmdk-item-in data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground relative flex w-full items-start gap-3 rounded-sm text-sm outline-none select-none hover:bg-accent/50 cursor-pointer p-1.5 transition-colors duration-150 sm:gap-4"
                    style={{ animationDelay: `${Math.min(i * 45, 400)}ms` }}
                  >
                    <div className="border-border/50 bg-muted relative shrink-0 overflow-hidden rounded-lg border shadow-md">
                      <img
                        alt={r.title}
                        loading="lazy"
                        decoding="async"
                        ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
                        onLoad={(e) => e.currentTarget.classList.add("img-loaded")}
                        className="img-fade h-[90px] w-[70px] object-cover transition-transform duration-200 hover:scale-105 sm:h-[100px] sm:w-[75px]"
                        src={cardPoster(r.posterUrl)}
                      />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {st && (
                          <span className="rounded-full px-2.5 py-0.5 text-xs font-semibold tracking-wide uppercase bg-primary/15 text-primary">
                            {st}
                          </span>
                        )}
                        <span className="text-muted-foreground hidden h-3 w-3 sm:block">•</span>
                        {r.score != null && (
                          <div className="text-muted-foreground flex items-center gap-1">
                            <TrendingUp className="h-3.5 w-3.5" />
                            <span className="text-xs font-semibold" style={{ color: accent }}>
                              {r.score}%
                            </span>
                          </div>
                        )}
                      </div>
                      <h3 className="text-foreground line-clamp-2 text-sm leading-snug font-bold text-left">
                        {r.title}
                      </h3>
                      {r.description && (
                        <p className="text-muted-foreground line-clamp-2 text-xs leading-relaxed text-left">
                          {r.description}
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Bottom keyboard hints bar (j4a exact; dialog transform makes
            position:fixed resolve against the dialog box) */}
        <div className="bg-background/95 absolute inset-x-0 bottom-0 border-t p-3 text-muted-foreground backdrop-blur-sm flex flex-wrap items-center justify-center gap-4 sm:justify-start">
          <div className="flex items-center gap-1">
            <div className="bg-muted/50 flex h-5 w-5 items-center justify-center rounded border text-xs">
              <ArrowUp className="h-2.5 w-2.5" />
            </div>
            <div className="bg-muted/50 flex h-5 w-5 items-center justify-center rounded border text-xs">
              <ArrowDown className="h-2.5 w-2.5" />
            </div>
            <span className="text-muted-foreground text-xs">navigate</span>
          </div>
          <div className="flex items-center gap-1">
            <div className="bg-muted/50 flex h-5 w-5 items-center justify-center rounded border text-xs">
              <CornerDownLeft className="h-2.5 w-2.5" />
            </div>
            <span className="text-muted-foreground text-xs">search page</span>
          </div>
          <div className="flex items-center gap-1">
            <div className="bg-muted/50 flex h-5 w-5 items-center justify-center rounded border text-xs">ESC</div>
            <span className="text-muted-foreground text-xs">close</span>
          </div>
        </div>
      </div>
    </>
  );
}
