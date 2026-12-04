import { Link, useLocation } from "wouter";
import { Search } from "lucide-react";
import { useState } from "react";
import { cn } from "../lib/utils";
import { SearchCommand } from "./search-command";
import { AniListPinDialog } from "./anilist/pin-dialog";
import { useAniList } from "../lib/anilist";
import { MobileNav, NAV_LINKS } from "./mobile-nav";

/* ────────────────────────────────────────────────────────────────────────────
   Layout — persistent chrome (header + mobile pill nav).

   Header:
   • fixed inset-x-0 top-0, h-14 md:h-15 lg:h-16
   • bg-background/78 + backdrop-blur-xl (neutral hairline)
   • Split-word logo, lowercase, font-black/display — "ani" carries the
     user's ACCENT color (follows the settings page selection), "stream"
     stays neutral foreground so it reads on dark AND light themes
   • Desktop nav = pill links (Home / Browse / Schedule / Settings);
     active = soft tint pill (no glow)
   • Right: search trigger (Ctrl/Cmd+K)
   Mobile bottom nav = animex.one floating pill clone: ICONS ONLY
   (Home / Browse / Schedule / Settings gear), centered rounded-full
   translucent pill, active = tint pill + blurred halo. z-[70] keeps it
   above every page overlay — it is part of the persistent chrome and
   NEVER unmounts during page switches.
   Full preferences live on the /settings page (gear tab above).
   ──────────────────────────────────────────────────────────────────────────── */

/* NAV_LINKS (single source of truth) lives in components/mobile-nav.tsx —
   the desktop pill row and the mobile bottom pill stay in sync. */

export function Layout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const [searchOpen, setSearchOpen] = useState(false);
  // AniList connection chip (header right) — avatar links to Sync settings.
  const anilist = useAniList();

  const isActive = (href: string) =>
    href === "/" ? location === "/" : location.startsWith(href);

  return (
    <div className="min-h-[100dvh] bg-background text-foreground flex flex-col font-sans dark">

      {/* ── Header (persistent chrome) ── */}
      <header
        className="bg-background/78 supports-backdrop-filter:bg-background/60 border-border/40 border-b backdrop-blur-xl fixed inset-x-0 top-0 z-50 h-14 md:h-15 lg:h-16 shadow-[0_18px_60px_-42px_rgba(0,0,0,0.55)]"
        role="banner"
      >
        <div className="flex h-full w-full items-center justify-between gap-3 px-4 md:px-6 lg:px-8">

          {/* Logo — split-word, lowercase; "ani" = accent color */}
          <Link
            href="/"
            aria-label="AniStream - Home"
            className="flex shrink-0 items-center gap-0.5 transition-opacity hover:opacity-80 active:scale-[0.98]"
          >
            <span className="font-display text-primary text-xl font-black lowercase md:text-2xl">
              ani
            </span>
            <span className="font-display text-foreground/75 text-lg font-bold lowercase md:text-xl">
              stream
            </span>
          </Link>

          {/* Desktop nav — pill links (j4a exact classes) */}
          <nav className="hidden md:block" aria-label="Main navigation">
            <ul className="flex items-center gap-1">
              {NAV_LINKS.map(({ href, label, icon: Icon }) => {
                const active = isActive(href);
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "group relative flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-sm font-medium transition-all duration-200",
                        active
                          ? "border-transparent bg-foreground/10 text-foreground"
                          : "text-muted-foreground border-transparent hover:bg-foreground/5 hover:text-foreground"
                      )}
                    >
                      <Icon className="h-4 w-4" aria-hidden />
                      <span className="lowercase">{label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>

          {/* Right cluster — search trigger (full preferences live on
              the /settings page — gear tab in the nav above) + AniList
              avatar chip when connected (links to Sync & Integration) */}
          <div className="flex items-center gap-1.5 md:gap-2">
            {/* xl: inline search bar; below xl: icon button */}
            <button
              type="button"
              aria-label="Search anime"
              onClick={() => setSearchOpen(true)}
              className="bg-muted/60 flex h-8 w-8 items-center justify-center gap-2 rounded-xl text-muted-foreground transition-all hover:bg-secondary hover:text-foreground xl:h-10 xl:w-60 xl:justify-start xl:px-3 xl:text-sm xl:text-muted-foreground"
            >
              <Search className="h-4 w-4 shrink-0" />
              <span className="hidden xl:inline">Search anime...</span>
              <span className="bg-muted ml-auto hidden items-center rounded px-1.5 py-0.5 text-[10px] font-medium xl:flex">
                ⌘K
              </span>
            </button>
            {anilist.connected && (
              <Link
                href="/settings"
                aria-label={`AniList: signed in as ${anilist.user?.name ?? "user"} — sync settings`}
                title={`${anilist.user?.name ?? "AniList"} · AniList connected — tap for sync settings`}
                className="tap-scale relative flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/15 ring-primary/50 ring-2 transition-transform hover:scale-105"
              >
                {anilist.user?.avatar ? (
                  <img src={anilist.user.avatar} alt="" className="h-full w-full object-cover" />
                ) : (
                  <span className="text-primary text-[10px] font-black uppercase">
                    {(anilist.user?.name ?? "AL").slice(0, 2)}
                  </span>
                )}
                <span className="absolute right-0 bottom-0 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-background" />
              </Link>
            )}
          </div>
        </div>
      </header>

      {/* ── Centered search palette (j4a's cmdk dialog) ── */}
      <SearchCommand open={searchOpen} setOpen={setSearchOpen} />

      {/* ── Page content (top padding clears the fixed header) ── */}
      <main className="flex-1 flex flex-col relative z-0 pt-14 md:pt-15 lg:pt-16">
        {children}
      </main>

      {/* ── Mobile floating pill nav (animex.one exact clone) ──
          See components/mobile-nav.tsx for the full architecture: plain
          `position: fixed; bottom: 0` on a transform-free wrapper — the
          browser compositor natively glues it to the visible bottom edge
          through URL-bar dynamics, exactly like animex.one and native app
          tab bars. Zero JS, zero lag, never detaches. (Do NOT add
          transforms / will-change / svh anchors / JS tracking to the
          wrapper — all were tried, all were regressions.)
          It lives in Layout, outside the routed <div>, so it never
          unmounts across route swaps (which are instant — App.tsx).
          Strictly always visible on mobile — EXCEPT while the watch-page
          comments sheet is open (body.comments-sheet-open slides the
          INNER nav out; it pops back the moment the sheet closes).
          Bottom padding (float gap + iPhone safe-area) is owned by
          .mobile-nav in index.css — do not add pb-* utilities there. */}
      <MobileNav />

      {/* Modest clearance so the floating pill never fully covers the last
          row of content — it still visually floats (translucent + blurred) */}
      <div className="h-14 md:hidden" aria-hidden />

      {/* AniList PIN sign-in dialog (opens via any connectAniList() call) */}
      <AniListPinDialog />
    </div>
  );
}
