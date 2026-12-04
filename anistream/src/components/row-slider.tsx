import { useRef, useState, useEffect, useCallback } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { AnimeCard, type AnimeCardData } from "./anime-card";
import { cn } from "../lib/utils";

/* ────────────────────────────────────────────────────────────────────────────
   RowSlider — just4anime.online's card row, exact.

   • Mobile (<md): native horizontal scroll-snap row of w-[115px] cards —
     buttery touch scrolling, zero JS. Exactly their "Most" section row.
   • Desktop (md+): same row + hover arrows (size-8 rounded-full glass
     chevrons at poster mid-height, j4a's top-[114px]) + right-edge
     background fade (w-10 from-0%).
   • Arrows appear/disappear based on scroll position (left arrow hidden at
     scroll 0, right hidden at end) — same behavior as their embla buttons.

   Performance note: deliberately NO embla/framer here — native scroll-snap
   is GPU-composited, keeps the page light (the site was laggy before).
   ──────────────────────────────────────────────────────────────────────────── */

export function RowSlider({
  items,
  ariaLabel = "Anime results",
  showEpisodes = false,
}: {
  items: AnimeCardData[];
  ariaLabel?: string;
  showEpisodes?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(true);

  const updateArrows = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 8);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 8);
  }, []);

  useEffect(() => {
    updateArrows();
    const el = scroller.current;
    if (!el) return;
    el.addEventListener("scroll", updateArrows, { passive: true });
    window.addEventListener("resize", updateArrows);
    return () => {
      el.removeEventListener("scroll", updateArrows);
      window.removeEventListener("resize", updateArrows);
    };
  }, [updateArrows, items.length]);

  const scrollBy = (dir: 1 | -1) => {
    const el = scroller.current;
    if (!el) return;
    // Scroll ~80% of the visible width, snapped to card boundaries (165+12)
    const cardW = 165 + 12;
    const n = Math.max(3, Math.floor((el.clientWidth * 0.8) / cardW));
    el.scrollBy({ left: dir * n * cardW, behavior: "smooth" });
  };

  // EMPTY = render nothing. NEVER a skeleton fallback.
  // History: this used to render an eternal pulsing skeleton row whenever
  // items was empty — including when the query had already RESOLVED empty
  // or a section was missing from the API response. On mobile that read
  // exactly as the reported "ghost skeleton that shows and never loads".
  // Loading states are each caller's job (they know their query state);
  // a resolved-empty row must simply not exist.
  if (!items.length) return null;

  return (
    <div className="relative w-full px-0 md:px-8">
      {/* Right-edge background fade (j4a exact) */}
      <div
        className="from-background via-background/70 pointer-events-none absolute top-0 -right-2 -bottom-0.5 z-10 w-12 bg-gradient-to-l from-15% to-transparent md:right-8 md:w-10 md:from-0%"
        aria-hidden
      />
      {/* Left-edge fade (visible only once scrolled) */}
      <div
        className={cn(
          "from-background via-background/70 pointer-events-none absolute top-0 -left-2 -bottom-0.5 z-10 w-8 bg-gradient-to-r from-15% to-transparent transition-opacity duration-200",
          canLeft ? "opacity-100" : "opacity-0"
        )}
        aria-hidden
      />

      {/* Desktop arrows — glass circles at poster mid-height (borderless B&W) */}
      <button
        type="button"
        aria-label="Scroll anime list left"
        onClick={() => scrollBy(-1)}
        className={cn(
          "absolute top-[114px] z-20 hidden size-8 -translate-y-1/2 rounded-full md:flex items-center justify-center",
          "bg-background/90 text-foreground shadow-md backdrop-blur-sm",
          "hover:bg-background hover:text-foreground hover:shadow-lg transition-all duration-200",
          "left-1 md:left-6", canLeft ? "opacity-100" : "pointer-events-none opacity-0"
        )}
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
      <button
        type="button"
        aria-label="Scroll anime list right"
        onClick={() => scrollBy(1)}
        className={cn(
          "absolute top-[114px] z-20 hidden size-8 -translate-y-1/2 rounded-full md:flex items-center justify-center",
          "bg-background/90 text-foreground shadow-md backdrop-blur-sm",
          "hover:bg-background hover:text-foreground hover:shadow-lg transition-all duration-200",
          "right-1 md:right-6", canRight ? "opacity-100" : "pointer-events-none opacity-0"
        )}
      >
        <ChevronRight className="h-4 w-4" />
      </button>

      {/* The row (j4a exact classes) */}
      <div
        ref={scroller}
        className="scrollbar-hide flex snap-x snap-mandatory gap-2 overflow-x-auto overflow-y-hidden px-2 pb-2 md:gap-3 md:px-3 scroll-smooth"
        aria-label={ariaLabel}
      >
        {items.map((item, i) => (
          <div key={`${item.id}-${i}`} className="w-[115px] shrink-0 snap-start md:w-[165px]">
            <AnimeCard item={item} index={i} showEpisodes={showEpisodes} />
          </div>
        ))}
      </div>
    </div>
  );
}
