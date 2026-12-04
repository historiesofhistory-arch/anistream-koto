import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { toast } from "../../hooks/use-toast";
import {
  getAniListToken, popAniListReturnTo, readTokenFromFragment, fetchAndStoreViewer,
} from "../../lib/anilist";

/* ────────────────────────────────────────────────────────────────────────────
   /auth/anilist/callback — OAuth landing route.

   The api-server relay ends the authorization-code flow by 302-ing here with
   the access token in the URL FRAGMENT:
     #access_token=…&expires_in=31536000&token_type=Bearer
   or an error code:
     #error=access_denied|exchange_failed|not_configured|network_error

   This component parses the fragment once, stores the token, fetches the
   Viewer profile (name/avatar), cleans the URL, toasts the result, and
   bounces back to wherever the user started (sessionStorage) — defaulting
   to /settings.
   ──────────────────────────────────────────────────────────────────────────── */

type Phase = "working" | "error";

export function AniListCallback() {
  const [, setLocation] = useLocation();
  const [phase, setPhase] = useState<Phase>("working");
  const [message, setMessage] = useState("Connecting to AniList…");
  const ranRef = useRef(false);

  useEffect(() => {
    if (ranRef.current) return;
    ranRef.current = true;

    (async () => {
      const parsed = readTokenFromFragment();
      // Clean the token out of the address bar immediately (back button /
      // history / copy-paste hygiene).
      history.replaceState(null, "", "/auth/anilist/callback");

      if (!parsed.ok) {
        setPhase("error");
        setMessage(
          parsed.error === "access_denied"
            ? "Authorization was cancelled."
            : parsed.error === "not_configured"
              ? "AniList sign-in isn't configured on this server."
              : parsed.error === "exchange_failed"
                ? "AniList rejected the sign-in code. Try connecting again."
                : "Couldn't reach AniList. Check your connection and retry.",
        );
        toast({ title: "AniList connection failed", description: "No changes were made to your account." });
        return;
      }

      // Token stored — now resolve the profile for a friendly toast.
      try {
        const user = await fetchAndStoreViewer();
        toast({
          title: `Connected as ${user?.name ?? "AniList user"}`,
          description: "Your lists and watch progress now sync to AniList.",
        });
        setLocation(popAniListReturnTo(), { replace: true });
      } catch {
        // Token is stored, but the Viewer call failed (network hiccup / rate
        // limit). Still treat as connected — profile loads on next query.
        setLocation(getAniListToken() ? popAniListReturnTo() : "/settings", { replace: true });
      }
    })();
  }, [setLocation]);

  return (
    <div className="flex min-h-[70vh] w-full flex-col items-center justify-center gap-4 px-4 text-center">
      {phase === "working" ? (
        <>
          <div className="h-9 w-9 animate-spin rounded-full border-2 border-foreground/10 border-t-primary" />
          <p className="text-sm font-medium text-foreground">{message}</p>
          <p className="text-xs text-muted-foreground">Finishing your AniList sign-in…</p>
        </>
      ) : (
        <>
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-6 w-6" aria-hidden>
              <circle cx="12" cy="12" r="10" /><path d="m15 9-6 6M9 9l6 6" />
            </svg>
          </div>
          <p className="text-sm font-semibold text-foreground">{message}</p>
          <button
            onClick={() => setLocation("/settings", { replace: true })}
            className="tap-scale mt-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110"
          >
            Back to Settings
          </button>
        </>
      )}
    </div>
  );
}
