import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, ExternalLink, ClipboardPaste, KeyRound, CircleAlert, Check } from "lucide-react";
import { toast } from "../../hooks/use-toast";
import { ANILIST_PIN_EVENT, submitAniListPin, popAniListReturnTo, useInvalidateAniList } from "../../lib/anilist";

/* ────────────────────────────────────────────────────────────────────────────
   AniList PIN dialog — the manual authorization flow for hosts where the
   OAuth redirect callback can't reach the server (this sandbox's edge
   gateway rejects plain browser navigations, so AniList's 302 back to us
   dies at the edge — forever).

   Flow:
   1. User taps any "Continue with AniList" button → connectAniList()
      dispatches ANILIST_PIN_EVENT → this dialog opens.
   2. "Open AniList" → new tab (same-tab fallback) to our relay
      /api/auth/anilist/pin-start → anilist.co authorize page
      (registered Redirect URI must be https://anilist.co/api/v2/oauth/pin).
   3. User taps Authorize on AniList → AniList shows a PIN code.
   4. User pastes the PIN here → POST /api/auth/anilist/pin → token stored.

   Mounted once in layout.tsx — every connectAniList() call site gets this
   flow for free, zero call-site changes.
   ──────────────────────────────────────────────────────────────────────────── */

type Phase = "form" | "submitting" | "error";

function AniListMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden>
      <path fill="currentColor" d="M21.6 0v3.2h-3.2v3.2h-3.2V0h3.2v3.2h3.2V0h-3.2zM25.8 6.4h3.2v3.2h3.2v3.2h-6.4V9.6h3.2V6.4h-3.2zM0 12.8h3.2V16h3.2v3.2H0V16h3.2v-3.2H0zM6.4 9.6h3.2v3.2H6.4V9.6z" />
    </svg>
  );
}

export function AniListPinDialog() {
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState("");
  const [phase, setPhase] = useState<Phase>("form");
  const [errorMsg, setErrorMsg] = useState("");
  const [openedTab, setOpenedTab] = useState(false);
  // Android: navigator.clipboard.readText() rejects with NotAllowedError
  // (no clipboard-read permission for web pages there). The old code caught
  // that SILENTLY — the paste button did literally nothing, which read as
  // "button not responsive on Android". Now the failure is surfaced: a hint
  // appears + the input gets focus so a long-press → Paste works instantly.
  const [clipboardHint, setClipboardHint] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const invalidate = useInvalidateAniList();

  // Open whenever any connectAniList() fires.
  useEffect(() => {
    const onOpen = () => {
      setPin("");
      setPhase("form");
      setErrorMsg("");
      setOpenedTab(false);
      setOpen(true);
      // Focus the input a beat later (after the portal mounts).
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener(ANILIST_PIN_EVENT, onOpen);
    return () => window.removeEventListener(ANILIST_PIN_EVENT, onOpen);
  }, []);

  // Esc closes.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const openAniList = () => {
    setOpenedTab(true);
    // window.open first (keeps the site on screen); if popups are blocked
    // (sandboxed iframe), the anchor fallback in the JSX handles it.
    const w = window.open("/api/auth/anilist/pin-start", "_blank", "noopener");
    if (!w) {
      // Popup blocked → same-tab navigation is the only option left.
      window.location.href = "/api/auth/anilist/pin-start";
    }
  };

  const submit = async () => {
    const trimmed = pin.trim();
    if (!trimmed) {
      setPhase("error");
      setErrorMsg("Paste the PIN AniList showed you after authorizing.");
      return;
    }
    setPhase("submitting");
    setErrorMsg("");
    try {
      const user = await submitAniListPin(trimmed);
      invalidate();
      toast({
        title: `Connected as ${user?.name ?? "AniList user"}`,
        description: "Your lists and watch progress now sync to AniList.",
      });
      setOpen(false);
    } catch (e) {
      setPhase("error");
      setErrorMsg(e instanceof Error ? e.message : "Something went wrong. Try again.");
    }
  };

  // Clipboard paste — Android-proof. readText() there throws NotAllowedError
  // (browsers only grant clipboard-read to installed PWAs / extensions), so a
  // silent catch made the button a dead tap. Every failure path now (1) shows
  // the manual-paste hint, (2) focuses the field so long-press → Paste is one
  // gesture away, and (3) clears itself after a few seconds.
  const pasteFromClipboard = async () => {
    let text: string | null = null;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = null;
    }
    if (text && text.trim()) {
      setPin(text.trim());
      setClipboardHint(false);
      if (phase === "error") setPhase("form");
    } else {
      setClipboardHint(true);
      // Focus + select so the very next long-press lands in the field.
      try { inputRef.current?.focus(); inputRef.current?.select(); } catch { /* ignore */ }
      window.setTimeout(() => setClipboardHint(false), 6000);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[95] flex items-end justify-center sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Connect AniList"
    >
      {/* Backdrop */}
      <button
        aria-label="Close"
        onClick={() => phase !== "submitting" && setOpen(false)}
        className="absolute inset-0 cursor-default bg-black/70 backdrop-blur-sm"
      />

      {/* Card */}
      <div className="page-enter relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-popover text-popover-foreground shadow-2xl ring-1 ring-foreground/[0.08] sm:max-w-md sm:rounded-2xl">
        {/* Header */}
        <div className="flex items-start gap-3 border-b border-border/60 px-4 py-3.5 sm:px-5">
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-sm font-black tracking-tight text-foreground sm:text-base">
              <AniListMark className="h-4 w-4 shrink-0 text-primary" />
              Connect AniList
            </h2>
            <p className="mt-1 text-[11px] font-semibold text-muted-foreground">
              Sign in with a one-time PIN from anilist.co
            </p>
          </div>
          <button
            onClick={() => phase !== "submitting" && setOpen(false)}
            aria-label="Close"
            className="tap-scale -m-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.07] text-foreground/70 transition-colors hover:bg-foreground/[0.14] hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        {/* Body */}
        <div className="flex flex-col gap-4 overflow-y-auto px-4 py-4 sm:px-5">
          {/* Step 1 — open AniList */}
          <div className="rounded-xl bg-foreground/[0.04] p-3.5 ring-1 ring-foreground/[0.08]">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-black text-primary-foreground">1</span>
              Authorize on AniList
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              Opens AniList in a new tab. Log in, tap <span className="font-bold text-foreground">Authorize</span>, and AniList
              will show you a PIN code — copy it.
            </p>
            <button
              onClick={openAniList}
              className="tap-scale mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-xs font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              {openedTab ? "Reopen AniList" : "Open AniList"}
            </button>
            {/* Anchor fallback for popup-blocked contexts (sandboxed iframes). */}
            <a
              href="/api/auth/anilist/pin-start"
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 block text-center text-[11px] font-semibold text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Popups blocked? Use this link
            </a>
          </div>

          {/* Step 2 — paste PIN */}
          <div className="rounded-xl bg-foreground/[0.04] p-3.5 ring-1 ring-foreground/[0.08]">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-black text-primary-foreground">2</span>
              Paste the PIN here
            </div>
            <div className="mt-2.5 flex items-center gap-2">
              <div className="relative flex-1">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input
                  ref={inputRef}
                  type="text"
                  value={pin}
                  onChange={(e) => { setPin(e.target.value); if (phase === "error") setPhase("form"); }}
                  onKeyDown={(e) => e.key === "Enter" && phase !== "submitting" && submit()}
                  placeholder="Paste PIN…"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={phase === "submitting"}
                  className="w-full rounded-lg bg-background/60 py-2.5 pl-9 pr-3 text-xs font-semibold text-foreground ring-1 ring-foreground/[0.12] outline-none transition-all placeholder:text-muted-foreground/60 focus:ring-2 focus:ring-primary disabled:opacity-50"
                />
              </div>
              <button
                type="button"
                aria-label="Paste from clipboard"
                onClick={pasteFromClipboard}
                disabled={phase === "submitting"}
                className="tap-scale flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-lg bg-foreground/[0.07] text-foreground/70 transition-colors hover:bg-foreground/[0.14] hover:text-foreground disabled:opacity-50"
              >
                <ClipboardPaste className="h-4 w-4" aria-hidden />
              </button>
            </div>

            {clipboardHint && (
              <p
                role="status"
                className="mt-2 flex items-start gap-1.5 text-[11px] font-semibold leading-relaxed text-foreground/70"
              >
                <CircleAlert className="text-primary mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                Couldn&rsquo;t read your clipboard (Android blocks it) — long-press the PIN field and tap&nbsp;Paste.
              </p>
            )}

            {phase === "error" && (
              <p className="mt-2 flex items-start gap-1.5 text-[11px] font-semibold leading-relaxed text-red-500">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                {errorMsg}
              </p>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-3.5 sm:px-5">
          <p className="hidden text-[11px] leading-relaxed text-muted-foreground sm:block">
            PINs are one-time — if it fails, authorize again for a fresh one.
          </p>
          <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
            <button
              onClick={() => phase !== "submitting" && setOpen(false)}
              disabled={phase === "submitting"}
              className="tap-scale rounded-lg bg-foreground/[0.07] px-4 py-2.5 text-xs font-bold text-foreground/80 transition-colors hover:bg-foreground/[0.14] hover:text-foreground disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              onClick={submit}
              disabled={phase === "submitting" || !pin.trim()}
              className="tap-scale flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2.5 text-xs font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {phase === "submitting" ? (
                <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-primary-foreground/30 border-t-primary-foreground" aria-hidden />
              ) : (
                <Check className="h-3.5 w-3.5" aria-hidden />
              )}
              {phase === "submitting" ? "Connecting…" : "Connect"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
