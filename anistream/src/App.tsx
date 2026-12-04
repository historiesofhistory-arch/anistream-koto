import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Route, Switch, Router as WouterRouter, useLocation } from 'wouter';
import { useLayoutEffect, Suspense } from 'react';
import { Home } from './pages/home';
import { Search } from './pages/search';
import { Schedule } from './pages/schedule';
import { Browse } from './pages/browse';
import { HistoryPage } from './pages/history';
import { SettingsPage } from './pages/settings';
import { Layout } from './components/layout';
import { AniListCallback } from './components/anilist/anilist-callback';
import { NavSoul } from './lib/nav-soul';
import { DetailsRoute, WatchRoute } from './lib/route-warmup';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';

/* PERF: route-level code splitting. The Watch page pulls in vidstack +
   hls.js (the heaviest deps in the app) and Details pulls the episode
   grid — both load on demand now, so the initial bundle stays small and
   the home page renders fast.
   ZERO-BLINK CONTRACT (route-warmup.ts): these lazy instances are SHARED
   with nav-soul's preloader. During a soul navigation the loader's tracked
   thenable flips to fulfilled BEFORE the route renders, so React mounts
   the page in one synchronous paint — the Suspense fallback below only
   ever appears on genuinely cold direct-URL loads. */
const Watch = WatchRoute;
const Details = DetailsRoute;

function RouteFallback() {
  return (
    <div className="min-h-[60vh] w-full flex items-center justify-center">
      <div className="w-8 h-8 rounded-full border-2 border-foreground/10 border-t-foreground animate-spin" />
    </div>
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 5 * 60 * 1000, retry: 1, refetchOnWindowFocus: false },
  },
});

function routeKey(path: string): string {
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'watch') return `/watch/${parts[1] ?? ''}`;
  if (parts[0] === 'anime') return `/anime/${parts[1] ?? ''}`;
  if (!parts[0]) return '/';
  return `/${parts[0]}`;
}

// NavSoul (lib/nav-soul.tsx) replaced the old 500ms NavProgress flash:
// reanime.to-style top bar (theme-accent gradient, scaleX keyframes) that
// runs while route data is in flight, PLUS prefetch navigation — internal
// link clicks hold the OLD page until the new page's queries are cached,
// so the swap lands with data and no skeleton flashes.

// ── Router ───────────────────────────────────────────────────────────────────
// ARCHITECTURE: instant swap, no exit animation.
//
// WHY NO framer-motion page transitions anymore:
//   AnimatePresence mode="wait" unmounts the old page BEFORE the new one
//   mounts. Even with a 0ms exit, that creates a real gap frame where <main>
//   is empty → document height collapses → the viewport scroll clamps/locks →
//   then the new page mounted and slid in from the right (x:100% spring),
//   resetting scroll again. Users saw: "page scrolls down, suddenly locks,
//   then glitches back to normal" and "bottom nav disappears on page switch".
//
// NOW:
//   1. Route changes → React swaps old/new page in ONE commit (no gap frame,
//      no height collapse, header + bottom nav never even blink)
//   2. useLayoutEffect runs BEFORE the browser paints the new page:
//      - blurs any focused input (prevents mobile scroll-into-view)
//      - scrolls to top with scroll-behavior forced to "auto" (html has CSS
//        smooth scrolling disabled now, but we force it anyway for safety)
//   3. Page-shift entrance (user spec: "add good effects and animations
//      of page shiftings — don't touch the nav"): the keyed route wrapper
//      carries `.route-enter` — a VERTICAL-ONLY 12px rise + fade (380ms).
//      The old horizontal slide (translate3d(64px)) made the viewport
//      lurch sideways and read as the nav "shifting right" — banned.
//      The nav itself is provably unaffected: it renders OUTSIDE this
//      subtree (sibling of <main>) and is a plain transform-free
//      `fixed bottom-0` element (animex.one exact). `key` still forces a
//      clean remount per route; the animation uses NO fill-mode so no
//      transform lingers on the container afterward (a held identity
//      matrix would demote pages' fixed overlays — see index.css).
function Router() {
  const [location] = useLocation();
  const key = routeKey(location);

  useLayoutEffect(() => {
    // Blur active input on route change — prevents mobile browsers from
    // scrolling the focused element back into view during navigation.
    const active = document.activeElement;
    if (active && active instanceof HTMLElement && active.tagName === 'INPUT') {
      active.blur();
    }
    // Hard reset scroll to top, synchronously, BEFORE first paint of the new
    // page. Forcing scroll-behavior to "auto" guarantees no smooth-scroll
    // animation races (the source of the old "scrolls down then locks" glitch).
    const html = document.documentElement;
    const prevBehavior = html.style.scrollBehavior;
    html.style.scrollBehavior = 'auto';
    window.scrollTo(0, 0);
    html.style.scrollBehavior = prevBehavior;
  }, [key]);

  return (
    <Layout>
      <NavSoul />
      <div key={key} className="route-enter">
        <Switch location={location}>
          <Route path="/" component={Home} />
          <Route path="/anime/:animeId">
            {() => (
              <Suspense fallback={<RouteFallback />}>
                <Details />
              </Suspense>
            )}
          </Route>
          <Route path="/watch/:animeId/:episodeId?">
            {() => (
              <Suspense fallback={<RouteFallback />}>
                <Watch />
              </Suspense>
            )}
          </Route>
          <Route path="/browse" component={Browse} />
          <Route path="/history" component={HistoryPage} />
          <Route path="/search" component={Search} />
          <Route path="/schedule" component={Schedule} />
          <Route path="/settings" component={SettingsPage} />
          <Route path="/auth/anilist/callback" component={AniListCallback} />
          <Route>
            <div className="flex flex-col h-[60vh] items-center justify-center space-y-4 text-center px-4">
              <div className="text-8xl font-display font-black text-foreground/15">404</div>
              <h1 className="text-2xl font-display font-bold">Page not found</h1>
              <p className="text-muted-foreground text-sm">The page you're looking for doesn't exist.</p>
            </div>
          </Route>
        </Switch>
      </div>
    </Layout>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL?.replace(/\/$/, '') || ''}>
          <Router />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
