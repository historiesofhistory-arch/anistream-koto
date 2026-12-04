import { Link, useLocation } from 'wouter';
import { CalendarDays, Compass, Home, Settings2 } from 'lucide-react';
import { cn } from '../lib/utils';

/* ────────────────────────────────────────────────────────────────────────────
   MobileNav — floating bottom pill, EXACT animex.one architecture.

   GROUND TRUTH (fetched from animex.one production, mobile UA):
     <div class="pointer-events-none fixed right-0 bottom-0 left-0 z-50
                  flex flex-col items-center pb-3 md:hidden
                  supports-…safe-area…:pb-[calc(env(safe-area-inset-bottom)+.5rem)]">
       <nav class="pointer-events-auto relative rounded-full border …
                   bg-background/70 p-1 shadow-sm backdrop-blur-xl">

   That's it. Plain `position: fixed; bottom: 0`. No transform, no
   will-change, no svh/dvh units, no VisualViewport JS, no portal, no
   scroll listeners. The browser's compositor natively glues a
   bottom-anchored fixed element to the visible bottom edge — including
   through URL-bar collapse/expand — the same way native app tab bars
   behave. It can never lag a frame, because nothing on the main thread
   is involved.

   HISTORY — every "smarter" approach we tried was a REGRESSION (do not
   resurrect any of these on the wrapper):
     1. `bottom: 0` + transition on `.mobile-nav`   → animated lag during
        URL-bar dynamics (nav-anim used to live on the wrapper).
     2. `top: 100svh; translateY(-100%)` "freeze"  → svh is constant but
        the layout viewport GROWS when the URL bar hides → the pill
        DETACHES ~56px and rides with the scroll, then snaps back when
        the bar re-shows. Read on-device as "moves with scroll". This was
        the exact regression the user reported twice.
     3. JS VisualViewport pixel-tracking              → main-thread writes
        can lag behind compositor scrolling during flings → same visible
        symptom, plus extra moving parts.
   The wrapper must stay a plain, transform-free, will-change-free
   bottom-anchored fixed element. The ONLY thing allowed to move is the
   INNER <nav> (comments sheet slide, body.comments-sheet-open).

   Bottom padding (0.75rem float gap + iPhone safe-area) is owned by the
   .mobile-nav rule in index.css — do not add pb-* utilities here.
   ──────────────────────────────────────────────────────────────────────────── */

export const NAV_LINKS = [
  { href: '/',         label: 'Home',     icon: Home },
  { href: '/browse',   label: 'Browse',   icon: Compass },
  { href: '/schedule', label: 'Schedule', icon: CalendarDays },
  { href: '/settings', label: 'Settings', icon: Settings2 },
];

export function MobileNav() {
  const [location] = useLocation();

  const isActive = (href: string) =>
    href === '/' ? location === '/' : location.startsWith(href);

  return (
    <div className="mobile-nav pointer-events-none fixed inset-x-0 bottom-0 z-[70] flex flex-col items-center md:hidden">
      <nav
        className="pointer-events-auto relative rounded-full border border-foreground/10 bg-background/85 p-1 shadow-[0_8px_32px_rgba(0,0,0,0.55)] backdrop-blur-xl"
        aria-label="Mobile navigation"
      >
        <div className="relative flex items-center gap-1">
          {NAV_LINKS.map(({ href, label, icon: Icon }) => {
            const active = isActive(href);
            return (
              <Link
                key={href}
                href={href}
                aria-label={label}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'group relative flex items-center justify-center rounded-full px-3.5 py-2.5 transition-colors',
                  active ? 'text-foreground' : 'text-foreground/60 hover:text-foreground',
                )}
              >
                {active && (
                  <>
                    {/* animex exact: tint pill + blurred halo (adaptive) */}
                    <div className="absolute inset-0 rounded-full bg-foreground/15 transition-all duration-300 ease-out" />
                    <div className="absolute inset-[-4px] rounded-full bg-foreground/25 blur-2xl transition-all duration-300 ease-out" />
                  </>
                )}
                <Icon
                  className="relative z-10 h-5 w-5"
                  strokeWidth={active ? 2.5 : 1.5}
                  aria-hidden
                />
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
