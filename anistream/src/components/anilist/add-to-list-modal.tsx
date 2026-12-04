import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  Play, X, CalendarDays, Clock, Star, RotateCcw, Heart, BookmarkPlus, Trash2,
  CircleAlert, Check, ChevronDown,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { toast } from "../../hooks/use-toast";
import {
  useAniList, useAniListEntry, saveAniListEntry, deleteAniListEntry,
  connectAniList, useInvalidateAniList, STATUS_OPTIONS, statusLabel,
  type AniListEntry, type AniListCollectionItem, type AniListStatus, type FuzzyDate,
} from "../../lib/anilist";

/* ────────────────────────────────────────────────────────────────────────────
   Add to List modal — j4a (just4anime.online) exact layout, our theme:

   ┌──────────────────────────────────────────────┐
   │ Demon Slayer: Kimetsu no Yaiba        ✕       │  header: title + eps
   │ ▶ 26 episodes                                 │
   ├──────────┬───────────────────────────────────┤
   │ ┌──────┐ │ Status      [ Select a status ▾ ] │
   │ │poster│ │ Progress [ 0 ]/26  Score [ 0 ]/10 │
   │ │      │ │ Rewatches   [ 0 ]                 │
   │ └──────┘ │                                   │
   │ Start    │                                   │
   │ Completed│                                   │
   ├──────────┴───────────────────────────────────┤
   │                     [Cancel] [♥ Add to List] │
   └──────────────────────────────────────────────┘

   Modes:
   • signed-out → connect CTA (starts the AniList OAuth flow from right here)
   • new entry  → "Add to List"
   • existing   → prefilled "Update List Entry" + "Remove from List"
   Service picker (AniList / MyAnimeList) renders once both are connected —
   MyAnimeList arrives when its OAuth app is registered (settings page).
   ──────────────────────────────────────────────────────────────────────────── */

export interface AddToListAnime {
  id: number;
  title: string;
  posterUrl: string;
  episodeCount: number | null;
  color?: string | null;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function fuzzyToDateStr(d: FuzzyDate | null | undefined): string {
  if (!d?.year) return "";
  return `${d.year}-${String(d.month ?? 1).padStart(2, "0")}-${String(d.day ?? 1).padStart(2, "0")}`;
}
function dateStrToFuzzy(s: string): FuzzyDate | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  return { year: +m[1], month: +m[2], day: +m[3] };
}

// Small labeled number input ("/ total" suffix like j4a)
function NumberField({
  icon: Icon, label, value, onChange, min, max, suffix, step = 1, disabled,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number; max?: number; suffix?: number | string; step?: number; disabled?: boolean;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3.5 w-3.5 text-primary" aria-hidden />{label}
      </span>
      <span className="flex items-center gap-1">
        <input
          type="number"
          inputMode="numeric"
          value={Number.isFinite(value) ? value : 0}
          min={min ?? 0}
          max={max}
          step={step}
          disabled={disabled}
          onChange={(e) => {
            const v = e.target.value === "" ? 0 : Number(e.target.value);
            onChange(Number.isFinite(v) ? v : 0);
          }}
          className="h-9 w-full min-w-0 rounded-lg bg-foreground/[0.06] px-3 text-sm font-semibold text-foreground ring-1 ring-foreground/[0.12] transition-colors outline-none focus:bg-foreground/[0.09] focus:ring-primary/60 disabled:opacity-40"
        />
        {suffix != null && <span className="shrink-0 text-xs font-bold text-muted-foreground">/ {suffix}</span>}
      </span>
    </label>
  );
}

// Date picker row (native input — full calendar picker on mobile)
function DateField({
  label, value, onChange, icon: Icon,
}: {
  label: string; value: string; onChange: (v: string) => void;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3.5 w-3.5 text-primary" aria-hidden />{label}
      </span>
      <input
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-9 w-full min-w-0 rounded-lg bg-foreground/[0.06] px-2 text-[11px] font-semibold text-foreground ring-1 ring-foreground/[0.12] transition-colors outline-none focus:bg-foreground/[0.09] focus:ring-primary/60 [color-scheme:dark]"
      />
    </label>
  );
}

export function AddToListModal({ open, onClose, anime }: {
  open: boolean;
  onClose: () => void;
  anime: AddToListAnime | null;
}) {
  const { connected, user } = useAniList();
  const invalidate = useInvalidateAniList();
  const queryClient = useQueryClient();

  // Existing entry (only when signed in)
  const entryQuery = useAniListEntry(open && connected && anime ? anime.id : null);
  const entry = entryQuery.data ?? null;

  // Form state — reset whenever the modal (re)opens / entry loads
  const [status, setStatus] = useState<AniListStatus | "">("");
  const [progress, setProgress] = useState(0);
  const [score, setScore] = useState(0);
  const [repeat, setRepeat] = useState(0);
  const [startedAt, setStartedAt] = useState("");
  const [completedAt, setCompletedAt] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const e = entryQuery.data;
    setStatus(e ? e.status : "");
    setProgress(e?.progress ?? 0);
    setScore(e?.score10 ?? 0);
    setRepeat(e?.repeat ?? 0);
    setStartedAt(fuzzyToDateStr(e?.startedAt));
    setCompletedAt(fuzzyToDateStr(e?.completedAt));
  }, [open, entryQuery.data]);

  // Esc + body scroll lock while open
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", esc);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", esc);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  const total = anime?.episodeCount ?? null;
  const editing = !!entry;

  async function handleSave() {
    if (!anime || !status) return;
    setSaving(true);
    try {
      const saved = await saveAniListEntry({
        mediaId: anime.id,
        status,
        score10: Math.max(0, Math.min(10, score)),
        progress: Math.max(0, Math.min(total ?? 9999, progress)),
        repeat: Math.max(0, repeat),
        startedAt: dateStrToFuzzy(startedAt),
        completedAt: dateStrToFuzzy(completedAt),
      });
      // Optimistic cache write: the mutation response IS the authoritative
      // entry — seed every cached "anilist-entry" read for this media with
      // it so reopening the modal (or the details page) shows the truth
      // instantly, even while AniList's read replicas lag behind the write.
      queryClient.setQueriesData<AniListEntry | null>(
        { predicate: (q) => q.queryKey[0] === "anilist-entry" && q.queryKey[2] === anime.id },
        saved,
      );
      invalidate();
      toast({
        title: editing ? "List entry updated" : "Added to your AniList",
        description: `${anime.title} — ${statusLabel(status)}${progress ? ` · EP ${progress}${total ? `/${total}` : ""}` : ""}`,
      });
      onClose();
    } catch (err) {
      toast({
        title: "Couldn't save to AniList",
        description: err instanceof Error && err.message === "anilist_unauthorized"
          ? "Your connection expired — reconnect from Settings."
          : "Check your connection and try again.",
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    if (!anime || !entry) return;
    setRemoving(true);
    try {
      await deleteAniListEntry(entry.id, anime.id);
      // Optimistic cache write + read-lag suppression (the lib blocks
      // AniList's stale "still Watching" copy for 2 min): the UI reflects
      // the removal IMMEDIATELY and stays that way — no resurrecting row,
      // no "Watching" badge flipping back on.
      queryClient.setQueriesData<AniListEntry | null>(
        { predicate: (q) => q.queryKey[0] === "anilist-entry" && q.queryKey[2] === anime.id },
        null,
      );
      queryClient.setQueriesData<AniListCollectionItem[]>(
        { predicate: (q) => q.queryKey[0] === "anilist-collection" },
        (old) => (old ? old.filter((it) => it.media.id !== anime.id) : old),
      );
      invalidate();
      toast({ title: "Removed from your AniList", description: `${anime.title} was deleted from your list.` });
      onClose();
    } catch {
      toast({ title: "Couldn't remove the entry", description: "Check your connection and try again." });
    } finally {
      setRemoving(false);
    }
  }

  if (!open || !anime) return null;

  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-end justify-center sm:items-center sm:p-6" role="dialog" aria-modal="true" aria-label={`Add ${anime.title} to list`}>
      {/* Backdrop */}
      <button
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-black/70 backdrop-blur-sm"
      />

      {/* Card */}
      <div className="page-enter relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-popover text-popover-foreground shadow-2xl ring-1 ring-foreground/[0.08] sm:max-w-lg sm:rounded-2xl">

        {/* Header (j4a exact) */}
        <div className="flex items-start gap-3 border-b border-border/60 px-4 py-3.5 sm:px-5">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-black tracking-tight text-foreground sm:text-base">{anime.title}</h2>
            <p className="mt-1 flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
              <Play className="h-3 w-3 fill-primary text-primary" aria-hidden />
              {total ? `${total} episode${total === 1 ? "" : "s"}` : "Episodes TBA"}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="tap-scale -m-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.07] text-foreground/70 transition-colors hover:bg-foreground/[0.14] hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        {/* ── Signed-out: connect CTA ─────────────────────────────────────── */}
        {!connected ? (
          <div className="flex flex-col items-center gap-3 px-6 py-8 text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/15 text-primary">
              <BookmarkPlus className="h-7 w-7" aria-hidden />
            </span>
            <div>
              <h3 className="text-sm font-black text-foreground">Connect AniList to build your list</h3>
              <p className="mx-auto mt-1.5 max-w-[34ch] text-xs leading-relaxed text-muted-foreground">
                Sign in with your AniList account to save this anime as Watching, Completed or
                Plan to Watch — and keep progress in sync everywhere.
              </p>
            </div>
            <button
              onClick={() => connectAniList(`/anime/${anime.id}`)}
              className="tap-scale mt-1 flex items-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden>
                <path d="M6.361 2.943h4.673l6.337 18.104h-4.918l-1.052-3.131H6.019l-1.077 3.131H.03l6.331-18.104zm-.411 10.964h3.23l-1.69-5.014-1.54 5.014zM24 17.53v2.421c0 .71-.391 1.101-1.1 1.101h-5l-.057-.165L11.84 3.736c.106-.502.46-.788 1.053-.788h2.422c.71 0 1.1.391 1.1 1.1v12.38H22.9c.71 0 1.1.392 1.1 1.101z" />
              </svg>
              Continue with AniList
            </button>
            <p className="flex items-center gap-1.5 text-[10px] text-muted-foreground/80">
              <CircleAlert className="h-3 w-3" aria-hidden />
              MyAnimeList arrives soon — you'll pick a service here once both are connected.
            </p>
          </div>
        ) : (
          <>
            {/* Service picker (renders the MAL option; selectable once it ships) */}
            <div className="flex items-center gap-2 border-b border-border/50 bg-foreground/[0.02] px-4 py-2 sm:px-5">
              <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Save to</span>
              <div className="flex items-center gap-1.5">
                <span className="flex items-center gap-1.5 rounded-full bg-primary px-2.5 py-1 text-[10px] font-black text-primary-foreground shadow-sm">
                  <Check className="h-3 w-3" aria-hidden />AniList
                </span>
                <span
                  title="Connect MyAnimeList in Settings first"
                  className="flex cursor-not-allowed items-center gap-1.5 rounded-full bg-foreground/[0.06] px-2.5 py-1 text-[10px] font-black text-muted-foreground/60 ring-1 ring-foreground/[0.08]"
                >
                  MyAnimeList
                  <span className="rounded bg-foreground/10 px-1 py-px text-[8px] font-bold uppercase tracking-wide">soon</span>
                </span>
              </div>
              {user && (
                <span className="ml-auto flex items-center gap-1.5 text-[10px] font-semibold text-muted-foreground">
                  <img src={user.avatar ?? ""} alt="" className="h-4 w-4 rounded-full bg-foreground/10 object-cover" />
                  <span className="max-w-[90px] truncate">{user.name}</span>
                </span>
              )}
            </div>

            {/* Body (j4a two-column grid) — 112px poster column on mobile
                so the native date spinners fit their full yyyy-mm-dd value
                (92px truncated the year: "07/10/20") */}
            <div className="grid flex-1 grid-cols-[112px_1fr] gap-3.5 overflow-y-auto px-4 py-4 sm:grid-cols-[128px_1fr] sm:gap-4 sm:px-5">
              {/* Left column — poster + dates */}
              <div className="flex flex-col gap-3">
                <div className="ring-primary/50 relative aspect-[2/3] w-full overflow-hidden rounded-lg ring-1 shadow-lg">
                  <img src={anime.posterUrl} alt={anime.title} className="absolute inset-0 h-full w-full object-cover" />
                </div>
                <DateField label="Start" value={startedAt} onChange={setStartedAt} icon={CalendarDays} />
                <DateField label="Completed" value={completedAt} onChange={setCompletedAt} icon={Check} />
              </div>

              {/* Right column — status + numbers */}
              <div className="flex flex-col gap-3.5">
                <label className="block">
                  <span className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                    <BookmarkPlus className="h-3.5 w-3.5 text-primary" aria-hidden />Status
                  </span>
                  <div className="relative">
                    <select
                      value={status}
                      onChange={(e) => setStatus(e.target.value as AniListStatus)}
                      className="h-9 w-full cursor-pointer appearance-none rounded-lg bg-foreground/[0.06] pl-3 pr-8 text-sm font-semibold text-foreground ring-1 ring-foreground/[0.12] transition-colors outline-none focus:bg-foreground/[0.09] focus:ring-primary/60"
                    >
                      <option value="" disabled>Select a status</option>
                      {STATUS_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                    <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                  </div>
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <NumberField icon={Clock} label="Progress" value={progress}
                    onChange={setProgress} max={total ?? undefined} suffix={total ?? undefined} />
                  <NumberField icon={Star} label="Score" value={score}
                    onChange={setScore} max={10} step={0.5} suffix={10} />
                </div>

                <NumberField icon={RotateCcw} label="Rewatches" value={repeat} onChange={setRepeat} min={0} />
              </div>
            </div>

            {/* Footer (j4a: Cancel + Add to List, accent primary).
                MOBILE: two rows — [Cancel | Save] share a full-width row
                (each flex-1, no text wrap), Remove from List sits below as
                its own row. One shared row squeezed all three buttons on
                360px screens and “Update List Entry” wrapped mid-word.
                sm+: single row — Remove left, Cancel + Save right. */}
            <div className="flex flex-col gap-2 border-t border-border/60 bg-foreground/[0.02] px-4 py-3 sm:flex-row sm:items-center sm:gap-2 sm:px-5">
              <div className="flex min-w-0 flex-1 gap-2 sm:ml-auto sm:flex-none">
                <button
                  onClick={onClose}
                  className="tap-scale h-10 min-w-0 flex-1 whitespace-nowrap rounded-lg bg-foreground/[0.09] px-3 text-sm font-bold text-foreground/85 transition-colors hover:bg-foreground/[0.15] sm:flex-none sm:px-5"
                >
                  Cancel
                </button>
                <button
                  onClick={handleSave}
                  disabled={!status || saving || entryQuery.isLoading}
                  className={cn(
                    "tap-scale flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-3 text-[13px] font-black text-primary-foreground shadow-lg shadow-primary/30 transition-all hover:brightness-110 sm:flex-none sm:px-5 sm:text-sm",
                    (!status || saving) && "cursor-not-allowed opacity-50",
                  )}
                >
                  <Heart className="h-4 w-4 shrink-0 fill-current" aria-hidden />
                  <span className="truncate">{saving ? "Saving…" : editing ? "Update List Entry" : "Add to List"}</span>
                </button>
              </div>
              {editing && (
                <button
                  onClick={handleRemove}
                  disabled={removing}
                  className="tap-scale flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-[11px] font-bold text-red-400 transition-colors hover:bg-red-500/10 disabled:opacity-40 sm:w-auto sm:justify-start"
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  {removing ? "Removing…" : "Remove from List"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
