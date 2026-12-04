import { Play, History, X, Trash2, ChevronLeft } from "lucide-react";
import { Link } from "wouter";
import { cardPoster } from "../lib/utils";
import { navTo } from "../lib/nav-soul";
import {
  useContinueWatching,
  removeFromContinueWatching,
  clearContinueWatching,
  type ContinueWatchingEntry,
} from "../lib/continue-watching";

/* ────────────────────────────────────────────────────────────────────────────
   /history — the full Continue Watching page (the "See All" target).

   Storage caps at 10 entries (watching an 11th slides the oldest out);
   this page shows everything the browser has stored, with j4a-style tube
   thumbnails (16:9 episode stills), progress bars, per-card remove, and a
   Clear All action. Card links carry ?lang=&provider= so tapping one
   resumes the EXACT audio + server the user left off on.

   Fully local (localStorage) — no queries, instant render.
   ──────────────────────────────────────────────────────────────────────────── */

// Honest audio-language display (mirrors home.tsx helpers).
function cwLangChip(lang: string): string {
  if (lang === "sub") return "SUB";
  if (lang === "dub") return "DUB";
  return lang.toUpperCase();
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

function timeAgo(ts: number): string {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  const w = Math.floor(d / 7);
  if (w < 5) return `${w}w ago`;
  const mo = Math.floor(d / 30);
  return `${mo}mo ago`;
}

function HistoryCard({ e, onGo }: { e: ContinueWatchingEntry; onGo: () => void }) {
  return (
    <div className="group relative w-full">
      <button
        onClick={onGo}
        className="cardRowLink relative block w-full rounded-xl transition-transform duration-150 ease-out active:scale-[0.97]"
        title={`${e.title} — episode ${e.episodeNumber}`}
      >
        <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-surface-elevated">
          <img
            src={e.episodeThumb || cardPoster(e.posterUrl)}
            alt={`${e.title} episode ${e.episodeNumber} still`}
            loading="lazy"
            decoding="async"
            ref={(el) => { if (el && el.complete) el.classList.add("img-loaded"); }}
            onLoad={(ev) => ev.currentTarget.classList.add("img-loaded")}
            className="img-fade h-full w-full object-cover"
            style={{ objectPosition: e.episodeThumb ? "center" : "center 22%" }}
          />
          {/* hover dim + play */}
          <div className="absolute inset-0 bg-black/0 transition-colors duration-200 group-hover:bg-black/25" />
          <div className="absolute inset-0 flex items-center justify-center">
            <span className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/55 text-white opacity-80 shadow-lg transition-all duration-200 group-hover:scale-110 group-hover:opacity-100">
              <Play className="h-[18px] w-[18px] fill-white text-white" aria-hidden />
            </span>
          </div>
          {/* episode chip — theme-aware poster chip */}
          <div className="poster-chip absolute top-1.5 left-1.5 rounded px-1.5 py-0.5 text-[9px] font-black tracking-wider uppercase">
            EP {e.episodeNumber}
          </div>
          {/* audio lang chip */}
          <div className="poster-chip absolute top-1.5 right-1.5 rounded px-1 py-0.5 text-[8px] font-bold tracking-wider uppercase opacity-90">
            {cwLangChip(e.lang)}
          </div>
          {/* progress bar */}
          {typeof e.progress === "number" && e.progress > 0.01 && (
            <div className="absolute inset-x-0 bottom-0 h-[3px] bg-foreground/15">
              <div
                className="bg-primary h-full"
                style={{ width: `${Math.round(e.progress * 100)}%` }}
              />
            </div>
          )}
        </div>
        {/* meta */}
        <p className="cardRowTitle mt-2 line-clamp-1 text-left text-sm font-semibold text-foreground">
          {e.title}
        </p>
        <p className="mt-0.5 text-left text-[11px] font-medium text-muted-foreground">
          Episode {e.episodeNumber} · {cwLangLabel(e.lang)} · {timeAgo(e.watchedAt)}
        </p>
      </button>
      {/* Remove — always visible on touch (no hover to reveal it) */}
      <button
        onClick={(ev) => {
          ev.preventDefault();
          removeFromContinueWatching(e.animeId);
        }}
        aria-label={`Remove ${e.title} from history`}
        className="absolute -top-1.5 -right-1.5 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-background/90 text-white/60 shadow-lg ring-1 ring-white/15 transition-all hover:text-white focus-visible:opacity-100"
      >
        <X className="h-3.5 w-3.5" aria-hidden />
      </button>
    </div>
  );
}

export function HistoryPage() {
  const entries = useContinueWatching();

  return (
    <div className="mx-auto w-full max-w-screen-xl px-4 py-5 sm:px-5">
      {/* Header */}
      <div className="mb-5 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Link
            href="/"
            aria-label="Back to home"
            className="tap-scale flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.06] text-foreground/70 transition-colors hover:bg-foreground/[0.12] hover:text-foreground"
          >
            <ChevronLeft className="h-5 w-5" aria-hidden />
          </Link>
          <h1 className="section-heading flex min-w-0 items-center gap-2 text-lg font-bold md:text-xl">
            <History className="h-5 w-5 text-primary" aria-hidden />
            Continue Watching
          </h1>
          {entries.length > 0 && (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold text-primary">
              {entries.length}
            </span>
          )}
        </div>
        {entries.length > 0 && (
          <button
            onClick={() => {
              clearContinueWatching();
            }}
            className="tap-scale flex shrink-0 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-3 py-2 text-xs font-semibold text-foreground/60 ring-1 ring-foreground/[0.08] transition-all hover:bg-destructive/10 hover:text-destructive hover:ring-destructive/30"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden sm:inline">Clear All</span>
          </button>
        )}
      </div>

      {/* Grid */}
      {entries.length > 0 ? (
        <div className="grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {entries.map((e, i) => (
            <div key={e.animeId} className="card-in" style={{ animationDelay: `${Math.min(i, 10) * 30}ms` }}>
              <HistoryCard
                e={e}
                onGo={() => navTo(`/watch/${e.animeId}/${e.episodeId}?lang=${encodeURIComponent(e.lang)}&provider=${encodeURIComponent(e.provider)}`)}
              />
            </div>
          ))}
        </div>
      ) : (
        <div className="animate-rise flex flex-col items-center gap-3 py-24 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-foreground/[0.05]">
            <History className="h-6 w-6 text-foreground/40" aria-hidden />
          </div>
          <p className="text-sm font-semibold text-foreground/70">Nothing here yet</p>
          <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
            Episodes you watch show up here so you can pick up right where you left off.
          </p>
          <Link
            href="/browse"
            className="tap-scale mt-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110"
          >
            Browse anime
          </Link>
        </div>
      )}
    </div>
  );
}
