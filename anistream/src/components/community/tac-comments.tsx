import { useEffect, useRef, useState } from "react";
import { Loader2, MessageSquareOff } from "lucide-react";

/* ────────────────────────────────────────────────────────────────────────────
   TacComments — theanimecommunity.com embedded comment section.

   The shared community widget (same one just4anime uses):
     • Script: https://theanimecommunity.com/embed.js (loaded once)
     • Mount:  <div id="anime-community-comment-section">
     • Config: window.theAnimeCommunityConfig — keyed by MAL_ID and/or
               AniList ID + episode number (TAC docs: “Minimally, the
               MyAnimeList/AniList ID and episode series must be included”).
               We send BOTH ids — KotoPlay's own record carries mal_id
               (the MyAnimeList id) and ani_id (the AniList id), so the
               widget can key its thread on whichever its backend prefers.
               Includes a colorScheme mapped from our own CSS tokens so the
               widget follows the site theme + accent.
     • Reload: window.theAnimeCommunity.reload() after config changes.
     • Sign-in lives INSIDE the widget (embed-handoff auth) — no local
       auth UI needed.
     • The iframe auto-resizes via postMessage; clicking a timestamp in a
       comment posts TAC-TIMESTAMP-CLICK → we seek the local player.

   Docs: https://docs.theanimecommunity.com
   ──────────────────────────────────────────────────────────────────────────── */

const SCRIPT_ID = "anime-community-script";
const SCRIPT_SRC = "https://theanimecommunity.com/embed.js";
const DIV_ID = "anime-community-comment-section";

type TacConfig = Record<string, unknown> & {
  MAL_ID?: string;
  AniList_ID?: string;
  episodeChapterNumber?: string;
  mediaType?: string;
};

declare global {
  interface Window {
    theAnimeCommunityConfig?: TacConfig;
    theAnimeCommunity?: { reload: () => void };
    __ANIME_COMMUNITY_WIDGET_LOADED__?: boolean;
  }
}

// Our design tokens are raw HSL triplets ("0 62% 50%") — wrap them so the
// widget receives valid CSS colors that track the live theme + accent.
function token(name: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return raw ? `hsl(${raw})` : "transparent";
}

export function TacComments({
  animeId,
  malId,
  episode,
  onSeek,
}: {
  animeId: number;
  /** MyAnimeList id from the KotoPlay record — the widget keys its comment
   *  threads on MAL_ID and/or AniList_ID (TAC docs), so we send both. */
  malId?: number | null;
  episode: number;
  /** Seconds — fired when a comment timestamp is tapped (vidstack player only). */
  onSeek?: (seconds: number) => void;
}) {
  const seekRef = useRef(onSeek);
  seekRef.current = onSeek;

  // Widget boot state: the embed iframe mounts at height 0 and grows via
  // postMessage resize once the community app initializes. We watch the host
  // div's height to swap the loading hint for real content (and flip to an
  // "unavailable" note if nothing arrives within 12 s — e.g. blockers).
  const hostRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (el.getBoundingClientRect().height > 60) setReady(true);
    });
    ro.observe(el);
    const giveUp = setTimeout(() => {
      if (el.getBoundingClientRect().height <= 60) setFailed(true);
    }, 12_000);
    return () => {
      ro.disconnect();
      clearTimeout(giveUp);
    };
  }, []);

  // Timestamp clicks from the widget → seek the player.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== "https://theanimecommunity.com") return;
      const data = e.data as { type?: string; time?: number } | null;
      if (data?.type === "TAC-TIMESTAMP-CLICK" && typeof data.time === "number") {
        seekRef.current?.(data.time);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Configure + (re)load the widget whenever the episode or look changes.
  // `lookKey` = resolved theme + accent, so theme flips re-skin the widget.
  // Read during render (cheap dataset access) so it can drive the deps.
  const lookKey = `${document.documentElement.dataset.theme ?? "dark"}|${document.documentElement.dataset.accent ?? "red"}`;

  useEffect(() => {
    const malIdStr = malId != null && Number(malId) > 0 ? String(malId) : undefined;
    window.theAnimeCommunityConfig = {
      // TAC keys threads on MAL_ID and/or AniList_ID — send BOTH when we
      // have them (KotoPlay's record carries mal_id alongside ani_id).
      MAL_ID: malIdStr,
      AniList_ID: String(animeId),
      episodeChapterNumber: String(episode),
      mediaType: "anime",
      removeBorder: "true",
      removePadding: "true",
      colorScheme: {
        primaryColor: token("--primary"),
        backgroundColor: token("--background"),
        strongTextColor: token("--foreground"),
        primaryTextColor: token("--foreground"),
        secondaryTextColor: token("--muted-foreground"),
        dropDownTextColor: token("--foreground"),
        iconColor: token("--foreground"),
        accentColor: token("--primary"),
      },
    };

    const ensureScript = () => {
      // Config must be set before the script's initial auto-init runs.
      const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
      if (existing) {
        // Script already loaded once (different episode / drawer reopened):
        // re-init against the freshly mounted #DIV_ID node.
        if (window.theAnimeCommunity) window.theAnimeCommunity.reload();
        return;
      }
      const s = document.createElement("script");
      s.src = SCRIPT_SRC;
      s.id = SCRIPT_ID;
      s.async = true;
      document.head.appendChild(s);
    };

    // The mount div must exist before init — it's rendered by this component,
    // so by this effect it does. One rAF lets the browser commit the node.
    const raf = requestAnimationFrame(ensureScript);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animeId, malId, episode, lookKey]);

  return (
    <div className="relative w-full">
      {/* Loading / unavailable hint — sits above the iframe while the widget
          boots (it starts at height 0 and grows via resize messages). Once
          real content arrives the hint is removed. */}
      {!ready && !failed && (
        <div className="flex flex-col items-center gap-3 py-10 text-foreground/40">
          <Loader2 className="h-6 w-6 animate-spin" />
          <p className="text-[11px] font-bold uppercase tracking-widest">Loading comments…</p>
        </div>
      )}
      {failed && (
        <div className="flex flex-col items-center gap-3 py-10 text-foreground/40">
          <MessageSquareOff className="h-6 w-6" />
          <p className="text-xs font-semibold text-foreground/55">Comments unavailable right now</p>
          <p className="max-w-xs text-center text-[11px] leading-relaxed text-muted-foreground">
            The community widget (theanimecommunity.com) couldn't load — a blocker
            or network issue may be in the way. Playback is unaffected.
          </p>
        </div>
      )}
      <div id={DIV_ID} ref={hostRef} className="w-full" />
    </div>
  );
}
