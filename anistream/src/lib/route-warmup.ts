import { lazy } from "react";

/* ────────────────────────────────────────────────────────────────────────────
   route-warmup — zero-blink lazy routes (the "old page holds until the new
   page is fully ready" reanime soul, at the React rendering level).

   WHY THIS EXISTS (2026-10-11 regression report: "the whole site blinks
   when I switch pages right after refresh"):
   React.lazy's payload only resolves AFTER the factory's promise settles
   in a render that already suspended — i.e. React commits the Suspense
   fallback (RouteFallback spinner) for the new page's first render. With
   wouter (useSyncExternalStore → route changes are always urgent), that
   fallback commit paints: old page → spinner page → new page. That
   intermediate frame IS the blink.

   THE FIX — React.lazy exposes `_init(_payload)` (the exact function its
   render path calls). Calling it EARLY — during nav-soul's prefetch hold —
   runs the factory, attaches the internal .then, and flips the payload to
   Resolved in a microtask. When the route THEN renders, lazyInitializer
   sees the payload is Resolved and returns the component synchronously:
   the whole page mounts in ONE synchronous commit — old page → new page,
   single paint, zero fallback frames.

   Strategy per route:
   • Details (~44KB chunk, modulepreloaded at page load anyway) — download
     starts eagerly at module init.
   • Watch (~870KB — vidstack + hls.js) — download starts ON DEMAND via
     preloadWatchRoute() (or the route's first render), so the home page
     never pulls it.

   DEFENSIVE: if React's internal payload shape ever changes, the _init
   kick silently no-ops — worst case is the old fallback behavior (never a
   crash, never a regression).
   ──────────────────────────────────────────────────────────────────────────── */

type TrackedThenable<T> = {
  status: "pending" | "fulfilled" | "rejected";
  value?: T;
  reason?: unknown;
  then: <TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ) => Promise<TResult1 | TResult2>;
};

/** Promise → thenable that tracks its own status (lets us await the loader
 *  no matter who consumed it first — React's _init calls .then on it). */
function tracked<T>(p: Promise<T>): TrackedThenable<T> {
  const t: TrackedThenable<T> = {
    status: "pending",
    then(onF: any, onR: any) {
      return p.then(
        (v: T) => { t.status = "fulfilled"; t.value = v; return onF ? onF(v) : v; },
        (e: unknown) => { t.status = "rejected"; t.reason = e; return onR ? onR(e) : undefined; },
      ) as any;
    },
  };
  p.then(
    (v: T) => { if (t.status === "pending") { t.status = "fulfilled"; t.value = v; } },
    (e: unknown) => { if (t.status === "pending") { t.status = "rejected"; t.reason = e; } },
  );
  return t;
}

function makeWarmRoute<T>(load: () => Promise<{ default: T }>, eager = false) {
  let thenable: TrackedThenable<{ default: T }> | null = eager ? tracked(load()) : null;
  const getLoader = () => (thenable ??= tracked(load()));

  // lazy() creation is FREE — the download only starts when the factory
  // runs (first render OR our preload kick below).
  const Comp: any = lazy(() => getLoader() as any);

  let payloadKicked = false;

  /** Trigger the lazy payload init NOW (the same call React's render path
   *  makes) and resolve once the module — and therefore the payload — has
   *  settled. After this, the next render of the route is synchronous. */
  const preload = (): Promise<void> => {
    getLoader(); // ensure the download started
    if (!payloadKicked) {
      payloadKicked = true;
      try {
        // React 18/19 lazy internals: run the initializer exactly like a
        // render would. While pending it THROWS the thenable — expected.
        Comp._init(Comp._payload);
      } catch {
        /* pending thenable thrown — the internal .then is now attached and
           the payload flips to Resolved in a microtask */
      }
    }
    return (getLoader() as any).then(
      () => undefined,
      () => undefined,
    ) as Promise<void>;
  };

  if (eager) void preload();

  return { Comp, preload };
}

// ── Details: eager (chunk is modulepreloaded at page load anyway) ───────────
const details = makeWarmRoute(
  () => import("../pages/details").then((m) => ({ default: m.Details as any })),
  true,
);

// ── Watch: on-demand (870KB vidstack+hls chunk — never at page load) ───────
const watch = makeWarmRoute(
  () => import("../pages/watch").then((m) => ({ default: m.Watch as any })),
  false,
);

/** The lazy components App.tsx routes to — SHARED instances, so the payload
 *  warmed by nav-soul's prefetch is the exact one the route renders. */
export const DetailsRoute = details.Comp;
export const WatchRoute = watch.Comp;

/** Awaited inside nav-soul's prefetch hold: resolves when the chunk AND the
 *  lazy payload are settled — the subsequent route render is then a
 *  synchronous single-paint swap. */
export function preloadDetailsRoute(): Promise<void> {
  return details.preload();
}
export function preloadWatchRoute(): Promise<void> {
  return watch.preload();
}
