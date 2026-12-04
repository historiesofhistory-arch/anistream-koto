import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { apiUrl } from "./api";
import { withClientHeader } from "./custom-fetch";
import { preloadDetailsRoute, preloadWatchRoute } from "./route-warmup";

/* ────────────────────────────────────────────────────────────────────────────
   nav-soul — reanime.to navigation feel + a TRUE progress bar.

   WHAT THE USER SPECIFIED (2026-10-11, verbatim intent):
   • The top bar is a PROGRESS INDICATOR, not a looping animation:
     "when I tap, the bar starts; it shows the loading; when the bar is
     completely full the page is loaded — that's the indicator. It must
     NEVER run continuously / loop; it only appears on a page transition
     or a reload, and disappears the moment the page is ready."
   • Implementation = the NProgress/YouTube model:
       tap → bar appears at 8% → creeps MONOTONICALLY toward ~85% while
       the new page's data loads → page ready → sweeps to 100% → fades
       → removed from the DOM. Idle = no bar at all.
   • Color follows the SELECTED theme accent — hsl(var(--primary)) with
     the data-accent overrides, reanime-exact gradient + glow.

   PAGE LOAD MODEL (unchanged from a998102, still contract):
   1. Capture-phase document click listener intercepts internal left
      clicks on <a href^="/">  → preventDefault → prefetch the target
      route's react-query data with the EXACT queryKeys the target page
      uses → THEN setLocation. The old page stays fully rendered and
      interactive during the wait (never navigate-then-skeleton).
   2. Route chunks are pre-resolved during the same hold (route-warmup)
      → the swap mounts the new page in ONE synchronous paint.
   3. navTo(): non-<a> surfaces (browse grid, schedule cards, search
      palette, history, settings back, watch season modal) go through
      the SAME path.
   4. MIN_HOLD_MS=320: even a fully-cached nav holds ≥320 ms so the tap
      feedback (poster play overlay, active scale) is ALWAYS visible.

   BAR SESSION MODEL (new — the fix for "running continuously"):
   • A session opens ONLY on: a soul navigation (tap/navTo), a location
     change we didn't initiate (back/forward), or a hard load/reload
     whose first page fires queries. Background refetches, focus
     refetches, AniList sync, probes — NEVER open a session. The bar
     cannot appear while you're just sitting on a page.
   • Session closes (sweep-to-100% + fade) when the new page's data has
     settled: fetching==0 held for SETTLE_GRACE_MS after the swap, or
     SWAP_CAP_MS after the swap when the prefetch succeeded (the swap
     itself delivered the page WITH data — background extras must not
     hold the bar hostage), or HARD_CAP_MS as a never-hangs safety.
   ──────────────────────────────────────────────────────────────────────────── */

/** Max time the old page holds while we prefetch the new one. */
const NAV_TIMEOUT_MS = 6500;
/** Minimum hold — tap feedback (poster play overlay, active scale) and the
 * bar's opening sweep must be perceivable even on fully-cached navigations. */
const MIN_HOLD_MS = 320;
/** Grace after fetches settle before the bar finishes — sequential queries
 * (mount → next query) would otherwise flicker the bar done early. */
const SETTLE_GRACE_MS = 180;
/** After a successful-prefetch swap the page is UP with data; background
 * queries must not hold the bar longer than this. */
const SWAP_CAP_MS = 700;
/** Absolute safety: the bar ALWAYS completes within this, whatever hangs. */
const HARD_CAP_MS = 8000;
/** Bar is mounted for this long after the initial mount of the app before
 * background-only fetches stop counting as "the page is loading". */
const COLD_WINDOW_MS = 1500;
/** Trickle cadence — each tick eases progress toward 85%, asymptotically. */
const TRICKLE_MS = 160;
/** Sweep/fade timings of the completion animation. */
const SWEEP_MS = 260;
const FADE_MS = 200;

// ── VITE_NAV_PRELOAD — navigation model toggle (user spec, 2026-10-21) ─────
// true (default / unset) = the current GitHub "soul" model: tap → bar +
//   prefetch hold → single-paint swap once the new page's data is ready.
// false = the classic instant model (pre-nav-soul feel): tap → the page
//   opens IMMEDIATELY and loads its data inside itself. The prefetch still
//   fires in the background with the exact queryKeys the target page uses,
//   so data lands just as fast — it simply never holds the tap, and the
//   bar is never shown. Both models share ALL other behavior (card tap
//   visuals, episode switching, routing); nothing was removed to add this.
//
// RUNTIME OVERRIDE (2026-10-21, the "env var did nothing on Render" fix):
// a Docker build never sees dashboard env vars, so the build-time value
// alone can't switch modes on Render. The api-server injects
// window.__NAV_PRELOAD__=false into index.html at SERVE time when the
// runtime env var (NAV_PRELOAD / VITE_NAV_PRELOAD) is falsy — that flag
// wins over whatever was baked at build time. Set the env var in the
// dashboard, redeploy, done.
const RUNTIME_INSTANT =
  typeof window !== "undefined" &&
  (window as unknown as { __NAV_PRELOAD__?: unknown }).__NAV_PRELOAD__ === false;
const NAV_PRELOAD =
  !RUNTIME_INSTANT &&
  !["false", "0", "off", "no"].includes(
    String((import.meta.env.VITE_NAV_PRELOAD as string | undefined) ?? "").toLowerCase(),
  );

// ── user timezone (mirror of schedule.tsx — keeps the queryKey identical)
const USER_TZ =
  (typeof Intl !== "undefined" &&
    Intl.DateTimeFormat?.()?.resolvedOptions?.()?.timeZone) ||
  "Asia/Kolkata";

// ── browse default filters (mirror of browse.tsx DEFAULT — same queryKey)
const BROWSE_DEFAULT = {
  search: "", genre: "", year: "", season: "",
  format: "", status: "", sort: "POPULARITY_DESC", page: 1,
} as const;

function browseUrl(f: typeof BROWSE_DEFAULT): string {
  const p = new URLSearchParams();
  if (f.search) p.set("search", f.search);
  if (f.genre) p.set("genre", f.genre);
  if (f.year) p.set("year", f.year);
  if (f.season) p.set("season", f.season);
  if (f.format) p.set("format", f.format);
  if (f.status) p.set("status", f.status);
  if (f.sort) p.set("sort", f.sort);
  p.set("page", String(f.page));
  return apiUrl(`/api/browse?${p.toString()}`);
}

// ── bar render state ────────────────────────────────────────────────────────
// phase "run": inline transition ties motion to the trickle cadence — the bar
//   creeps forward continuously, NEVER loops, NEVER resets.
// phase "sweep": completes to scaleX(1) — this IS "the page is loaded".
// phase "fade": opacity → 0, then the element is removed entirely.
// phase "reset": transition:none for one frame (restart from a finishing bar).
type BarState = { p: number; phase: "run" | "sweep" | "fade" | "reset" };

// ── navTo: the soul navigation for NON-<a> surfaces ─────────────────────────
// Module-level singleton wired up by <NavSoul/> when it mounts. Surfaces that
// navigate with onClick call navTo() instead of raw setLocation() so EVERY
// navigation gets the same hold-then-swap + progress-bar treatment.
let soulNavImpl: ((href: string) => void) | null = null;
export function navTo(href: string): void {
  if (soulNavImpl) soulNavImpl(href);
  else window.location.assign(href);
}

/** Find the closest enclosing <a> from an event target (shadow-safe walk). */
function closestAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  let el = target instanceof Element ? target : null;
  while (el && el !== document.body) {
    if (el.tagName === "A") return el as HTMLAnchorElement;
    el = el.parentElement;
  }
  return null;
}

function sameRoute(a: string, b: string): boolean {
  const strip = (p: string) => p.split("#")[0].split("?")[0].replace(/\/+$/, "") || "/";
  return strip(a) === strip(b);
}

/** /watch/:id(/:ep)? — same anime id on both sides means the location
 *  change is an IN-PAGE episode switch (episode list click, prev/next,
 *  auto-select redirect), not a navigation (user spec 2026-10-11: episode /
 *  audio / server switching is instant and must NOT show the progress bar;
 *  only SEASON switches navigate — those target a DIFFERENT anime id and
 *  take the full soul path with the bar). */
function watchParamSwitch(a: string, b: string): boolean {
  const m = (p: string) =>
    /^\/watch\/(\d+)(?:\/[^\/?#]*)?/.exec(p.split("#")[0].split("?")[0]);
  const ma = m(a);
  const mb = m(b);
  return !!ma && !!mb && ma[1] === mb[1];
}

// ─────────────────────────────────────────────────────────────────────────────

export function NavSoul() {
  const [location, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const fetching = useIsFetching();
  const [bar, setBar] = useState<BarState | null>(null);

  // ── the bar SESSION (one navigation = one bar lifetime) ───────────────────
  const S = useRef({
    open: false,        // a navigation session is in progress
    finishing: false,   // sweep/fade in flight — don't double-finish
    swapped: false,     // the target page has mounted
    prefetchOk: false,  // prefetch completed before the swap (data delivered)
    coldUntil: typeof Date !== "undefined" ? Date.now() + COLD_WINDOW_MS : 0,
    trickle: null as ReturnType<typeof setInterval> | null,
    burst: null as ReturnType<typeof setTimeout> | null,
    settle: null as ReturnType<typeof setTimeout> | null,
    swapCap: null as ReturnType<typeof setTimeout> | null,
    hardCap: null as ReturnType<typeof setTimeout> | null,
    sweep: null as ReturnType<typeof setTimeout> | null,
    fade: null as ReturnType<typeof setTimeout> | null,
  }).current;

  const clearTimers = useCallback(() => {
    for (const k of ["trickle", "burst", "settle", "swapCap", "hardCap", "sweep", "fade"] as const) {
      if (S[k]) {
        if (k === "trickle") clearInterval(S[k]!);
        else clearTimeout(S[k]!);
        S[k] = null;
      }
    }
  }, []);

  // ── finish: sweep to 100% → fade → remove the bar from the DOM ───────────
  const finish = useCallback(() => {
    if (!S.open || S.finishing) return;
    S.finishing = true;
    clearTimers();
    setBar((b) => (b ? { p: 1, phase: "sweep" } : b));
    S.sweep = setTimeout(() => {
      setBar((b) => (b ? { ...b, phase: "fade" } : b));
      S.fade = setTimeout(() => {
        S.open = false; S.finishing = false; S.swapped = false; S.prefetchOk = false;
        setBar(null);
      }, FADE_MS);
    }, SWEEP_MS);
  }, [clearTimers]);

  // ── start: bar appears at 8% and creeps toward 85% ────────────────────────
  // alreadyMounted=true for HARD-LOAD/RELOAD sessions (cold window): the
  // first page is ALREADY on screen, so the session may finish the moment
  // its queries settle — there is no future location change to mark the
  // swap. (Bug this guards: start() resets swapped=false; a cold session
  // with swapped=false can NEVER satisfy the settle condition and the bar
  // trickles until the 8s hard cap — "running continuously", the exact
  // regression the user reported.)
  const start = useCallback((alreadyMounted = false) => {
    if (!NAV_PRELOAD) return; // instant mode: no bar sessions, ever
    if (S.open && !S.finishing) return; // already running
    const restarting = S.finishing;     // tapped again mid-completion
    clearTimers();
    S.open = true; S.finishing = false;
    S.swapped = alreadyMounted; S.prefetchOk = false;
    S.hardCap = setTimeout(() => finish(), HARD_CAP_MS);
    // NProgress-style opening burst: 8% → ~30% within the first instant —
    // a bar parked at 8% for the first ~300 ms reads as frozen, and the
    // user must SEE motion the moment they tap.
    S.burst = setTimeout(() => {
      setBar((b) => (b && b.phase === "run" ? { ...b, p: Math.max(b.p, 0.3) } : b));
    }, 60);
    S.trickle = setInterval(() => {
      setBar((b) =>
        b && b.phase === "run"
          ? { ...b, p: Math.min(0.85, b.p + (0.86 - b.p) * 0.16) }
          : b,
      );
    }, TRICKLE_MS);
    if (restarting) {
      // Jump back to the start with NO transition (NProgress restart).
      setBar({ p: 0.08, phase: "reset" });
      requestAnimationFrame(() =>
        setBar((b) => (b && b.phase === "reset" ? { ...b, phase: "run" } : b)),
      );
    } else {
      setBar({ p: 0.08, phase: "run" });
    }
  }, [clearTimers, finish]);
  // ── the prefetch registry (queryKeys EXACTLY match the target pages) ──────
  const prefetchFor = useCallback(async (path: string): Promise<void> => {
    const seg = path.split("/").filter(Boolean);
    const root = seg[0];
    const id = Number(seg[1]);
    const jobs: Promise<unknown>[] = [];

    if (!root) {
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["home-j4a"],
        queryFn: () =>
          fetch(apiUrl("/api/home"), { headers: withClientHeader() }).then((r) => {
            if (!r.ok) throw new Error(`home feed ${r.status}`);
            return r.json();
          }),
        staleTime: 8 * 60_000,
      }));
    } else if (root === "browse") {
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["browse", BROWSE_DEFAULT],
        queryFn: () => fetch(browseUrl(BROWSE_DEFAULT), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: 3 * 60_000,
      }));
    } else if (root === "schedule") {
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["anime-schedule"],
        queryFn: () =>
          fetch(apiUrl(`/api/anime/schedule?tz=${encodeURIComponent(USER_TZ)}`), {
            headers: withClientHeader(),
          }).then((r) => r.json()),
        staleTime: 5 * 60_000,
      }));
    } else if (root === "anime" && Number.isFinite(id) && id > 0) {
      // AWAIT the shared lazy loader (route-warmup): when this resolves, the
      // tracked thenable is fulfilled and the upcoming route render mounts
      // Details in ONE synchronous paint — no RouteFallback blink.
      jobs.push(preloadDetailsRoute());
      // ── CRITICAL (awaited — these gate the swap) ─────────────────────
      // details = the hero/first paint; episodes = the Episodes tab + the
      // Watch Now hand-off. Both are single upstream round-trips.
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["anime-details", id],
        queryFn: () => fetch(apiUrl(`/api/anime/${id}/details`), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: 5 * 60_000,
      }));
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["anime-episodes", id],
        queryFn: () => fetch(apiUrl(`/api/anime/${id}/episodes`), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: 5 * 60_000,
      }));
      // ── BACKGROUND (NOT awaited) ───────────────────────────────────
      // season-chain only feeds the Relations tab. Cold, it walks the
      // AniList prequel/sequel chain hop-by-hop (1 sequential query per
      // season — easily the slowest of the three) and used to hold the
      // whole swap hostage even though the hero needs none of it. Fire it
      // now so it streams into the cache during/after the swap; the
      // Relations tab shows its own inline loading until it lands.
      void queryClient.prefetchQuery({
        queryKey: ["season-chain", id],
        queryFn: () => fetch(apiUrl(`/api/anime/${id}/season-chain`), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: 20 * 60_000,
      }).catch(() => {});
    } else if (root === "watch" && Number.isFinite(id) && id > 0) {
      jobs.push(preloadWatchRoute());
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["anime-details", id],
        queryFn: () => fetch(apiUrl(`/api/anime/${id}/details`), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: 5 * 60_000,
      }));
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["anime-episodes", id],
        queryFn: () => fetch(apiUrl(`/api/anime/${id}/episodes`), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: 5 * 60_000,
      }));
      jobs.push(queryClient.prefetchQuery({
        queryKey: ["anime-logo", id],
        queryFn: () => fetch(apiUrl(`/api/anime/${id}/logo`), { headers: withClientHeader() }).then((r) => r.json()),
        staleTime: Infinity,
      }));
    }
    // history / settings / search / auth → purely local pages, instant swap.

    await Promise.allSettled(jobs);
  }, [queryClient]);

  // ── the soul navigation: hold old page → prefetch → swap ─────────────────
  const navigate = useCallback(async (href: string) => {
    if (sameRoute(href, location)) return;
    // INSTANT MODE (VITE_NAV_PRELOAD=false): swap to the target page right
    // away — it shows its own loading state while its data streams in.
    // The prefetch still warms the exact same queryKeys in the background
    // (react-query dedupes, so no double fetch), it just never holds the
    // navigation and never opens the bar. This is the pre-nav-soul
    // behavior, env-gated — nothing was removed.
    if (!NAV_PRELOAD) {
      void prefetchFor(href).catch(() => {});
      setLocation(href);
      return;
    }
    start(); // the bar is born at the TAP — progress = this navigation.
    const t0 = performance.now();
    let ok = false;
    await Promise.race([
      prefetchFor(href).then(() => { ok = true; }, () => { ok = false; }),
      new Promise((r) => setTimeout(r, NAV_TIMEOUT_MS)),
    ]);
    // Minimum hold: with cached data the prefetch resolves in ~0 ms and the
    // swap used to be instant — the tap feedback was invisible and the bar
    // never swept. Hold ≥ MIN_HOLD_MS so every navigation reads the same.
    const held = performance.now() - t0;
    if (held < MIN_HOLD_MS) {
      await new Promise((r) => setTimeout(r, MIN_HOLD_MS - held));
    }
    S.prefetchOk = ok;
    try {
      setLocation(href);
    } catch {
      window.location.href = href; // absolute fallback, should never happen
      return;
    }
    S.swapped = true;
  }, [location, setLocation, prefetchFor, start]);

  const navRef = useRef(navigate);
  navRef.current = navigate;

  // ── wire navTo() for non-<a> surfaces + unmount safety ────────────────────
  useEffect(() => {
    soulNavImpl = (href: string) => { navRef.current(href); };
    return () => { soulNavImpl = null; clearTimers(); };
  }, [clearTimers]);

  // ── capture-phase click interception (installed once) ────────────────────
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = closestAnchor(e.target);
      if (!a) return;
      const raw = a.getAttribute("href");
      if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return;
      if ((a.target && a.target !== "_self") || a.hasAttribute("download")) return;
      e.preventDefault();
      e.stopPropagation();
      navRef.current(raw);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  // ── bar liveness: session-scoped, driven by in-flight queries ─────────────
  // While a session is open, fetches>0 simply means "still loading — keep
  // trickling". Fetches settling (0 held ≥ SETTLE_GRACE_MS) finishes the bar
  // once the target page has mounted. OUTSIDE a session, fetches NEVER summon
  // the bar (background refetches / sync / probes are not page loading) —
  // except during the cold window right after a hard load/reload.
  useEffect(() => {
    if (fetching > 0) {
      if (S.settle) { clearTimeout(S.settle); S.settle = null; }
      // Cold window = hard load / reload: the page is already mounted — a
      // session started here may finish as soon as the queries settle.
      if (!S.open && Date.now() < S.coldUntil) start(true);
    } else if (S.open) {
      if (S.settle) { clearTimeout(S.settle); S.settle = null; }
      S.settle = setTimeout(() => {
        if (S.open && S.swapped) finish();
      }, SETTLE_GRACE_MS);
    }
    return () => { if (S.settle) { clearTimeout(S.settle); S.settle = null; } };
  }, [fetching, start, finish]);

  // ── location changes: our swaps AND back/forward all converge here ────────
  const firstRun = useRef(true);
  const prevLoc = useRef(location);
  useEffect(() => {
    const prev = prevLoc.current;
    prevLoc.current = location;
    if (firstRun.current) {
      firstRun.current = false;
      // Hard load / reload: if the first page fires queries, the bar runs for
      // the data phase and completes when it settles ("bar over = loaded").
      // start(true): this page is already mounted — no swap will follow.
      if (queryClient.isFetching() > 0) start(true);
      return;
    }
    // IN-PAGE episode switch on the watch page (same anime id, new ep in the
    // URL): NOT a navigation — no session, no bar. The stream query flipping
    // is just the player loading the next episode; it must never summon the
    // top bar. (Audio/server switching never changes the location at all, so
    // it is covered by construction.)
    if (watchParamSwitch(prev, location)) {
      // The user is already interacting with the page (picking an episode) —
      // by definition the page is loaded. If the hard-load session is somehow
      // still trickling (slow probes/stream), complete it NOW so the episode
      // switch never reads as "the bar appeared because I tapped an episode".
      if (S.open && !S.finishing) finish();
      return;
    }
    if (!S.open) start(); // back/forward or external setLocation: cold new page
    S.swapped = true;     // the new page just mounted in this very commit
    if (S.settle) { clearTimeout(S.settle); S.settle = null; }
    S.settle = setTimeout(() => {
      if (S.open && queryClient.isFetching() === 0) finish();
    }, SETTLE_GRACE_MS);
    // The swap delivered the page WITH its data (soul prefetch) — background
    // extras (AniList sync, probes, refetches) must not hold the bar hostage:
    // "bar done" must read as "page loaded", not "background went idle".
    if (S.prefetchOk) {
      if (S.swapCap) { clearTimeout(S.swapCap); S.swapCap = null; }
      S.swapCap = setTimeout(() => finish(), SWAP_CAP_MS);
    }
    return () => { if (S.swapCap) { clearTimeout(S.swapCap); S.swapCap = null; } };
  }, [location, queryClient, start, finish]);

  if (!bar) return null;
  // PORTAL to document.body — REQUIRED: the bar lives inside <main> in the
  // Layout tree, and <main> carries `relative z-0` (a stacking context). A
  // z-10001 fixed element inside it still paints BELOW the fixed header
  // (z-50). Portaled to body it clears every stacking context and pins to
  // the true viewport top edge, exactly like reanime's bar above their logo.
  const transition =
    bar.phase === "run"
      ? `transform ${TRICKLE_MS}ms linear, opacity 120ms linear`
      : bar.phase === "sweep"
      ? `transform ${SWEEP_MS}ms cubic-bezier(0.2, 0.8, 0.3, 1), opacity 120ms linear`
      : bar.phase === "fade"
      ? `transform ${SWEEP_MS}ms ease-out, opacity ${FADE_MS}ms ease-out`
      : "none"; // reset: land the restart position with no motion
  return createPortal(
    <div
      className="nav-soul-bar"
      style={{
        transform: `scaleX(${bar.p})`,
        opacity: bar.phase === "fade" ? 0 : 1,
        transition,
      }}
    />,
    document.body,
  );
}
