import { useEffect, useState } from "react";
import {
  ChevronLeft, Tv2, Link2, Sparkles, Palette, ListVideo, Navigation, LayoutDashboard,
  Trash2, History, Heart, RotateCcw, Check, Monitor, Moon, Sun,
  Rows3, Grid3x3, Info, PlayCircle, CircleAlert, ExternalLink,
} from "lucide-react";
import { cn } from "../lib/utils";
import {
  useSettings, ACCENTS, SERVERS, PLAYBACK_SPEEDS,
  type ThemeMode, type ServerId, type TitleLanguage, type EpisodeLayout, type CardClickAction,
} from "../lib/settings";
import { clearContinueWatching } from "../lib/continue-watching";
import { useFavorites, clearFavorites } from "../lib/favorites";
import { useAniList, connectAniList, disconnectAniList, fetchAndStoreViewer } from "../lib/anilist";
import { BUILD_LABEL, BUILD_DATE_LABEL } from "../lib/build-info";
import { navTo } from "../lib/nav-soul";
import { toast } from "../hooks/use-toast";

/* ────────────────────────────────────────────────────────────────────────────
   Settings page — just4anime.online/settings feature set, AniStream skin.

   Sections:
     1. Media Settings      — auto-skip intro/outro, autoplay, auto-next,
                              default server, playback speed
     2. Sync & Integration  — AniList OAuth sign-in (LIVE: connect,
                              disconnect, sync toggles); MyAnimeList waits on
                              its app registration
     3. Appearance          — theme (Midnight / Pure White / System), accent
                              colors, preferred title language, episode list
                              layout
     4. Navigation          — card click action (info page vs watch page)
     5. Display Options     — show Continue Watching on the home page
     6. Reset & Clear Data  — reset settings, clear history, clear favorites

   Everything persists instantly (localStorage) — same store the gear menu
   used, so existing users keep their theme/accent.
   ──────────────────────────────────────────────────────────────────────────── */

// ── Small building blocks ───────────────────────────────────────────────────

function SettingsCard({
  icon: Icon, title, description, children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="w-full overflow-hidden rounded-2xl ring-1 ring-border/60 bg-surface/40">
      <header className="flex items-center gap-3 border-b border-border/60 bg-foreground/[0.03] px-4 py-3.5 sm:px-5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <h2 className="font-display text-sm font-black tracking-wide text-foreground sm:text-base">{title}</h2>
          <p className="text-[11px] font-medium text-muted-foreground sm:text-xs">{description}</p>
        </div>
      </header>
      <div className="divide-y divide-border/40">{children}</div>
    </section>
  );
}

function SettingRow({
  label, hint, children, compact,
}: {
  label: string;
  hint?: React.ReactNode;
  children?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        // Mobile: control stacks BELOW the label (j4a pattern — wide segmented
        // controls never squeeze the hint text into a narrow column).
        // sm+: classic row — label/hint left, control right.
        "flex flex-col gap-2.5 px-4 sm:flex-row sm:items-center sm:gap-4 sm:px-5",
        compact ? "py-2.5" : "py-3.5",
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold text-foreground sm:text-sm">{label}</p>
        {hint && <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground sm:text-xs">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Toggle({
  checked, onChange, disabled, label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={cn(
        // shrink-0 is the REAL fix for the "dead" second AniList toggle: without
        // it, a long label/hint beside the switch flex-SHRINKS the track from
        // 44px to ~23px, the knob (absolute left-22px) then renders fully
        // OUTSIDE the track — and taps on the visible knob hit empty space.
        // The ::before negative inset pads the hit area ±12px x / ±10px y so
        // the whole switch zone is a reliable touch target on phones.
        "tap-scale relative h-6 w-11 shrink-0 rounded-full transition-colors duration-200",
        "before:absolute before:-inset-x-3 before:-inset-y-2.5 before:rounded-full before:content-['']",
        disabled && "cursor-not-allowed opacity-40",
        checked ? "bg-primary" : "bg-foreground/15",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-md transition-all duration-200",
          checked ? "left-[22px]" : "left-0.5",
        )}
      />
    </button>
  );
}

function Select<T extends string | number>({
  value, onChange, options, label, disabled,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  label: string;
  disabled?: boolean;
}) {
  return (
    // w-fit is the fix for the "detached arrow" on phones: the wrapper used to
    // be a block-level div that stretched the FULL row width on mobile, while
    // the native select shrank to its content width at the left — so the
    // absolutely-positioned chevron (right-2.5) pinned to the card's far-right
    // edge, hundreds of px away from the select text ("Kiwi ★ — …" pill on the
    // left, lonely arrow on the right). Sizing the wrapper to the select glues
    // the chevron onto the select's own right edge, matching the sm+ row layout.
    <div className="relative inline-block w-fit max-w-full">
      <select
        aria-label={label}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className={cn(
          "w-full appearance-none rounded-lg bg-foreground/[0.05] py-2 pl-3 pr-9 text-xs font-bold text-foreground",
          "ring-1 ring-foreground/10 transition-all outline-none",
          "hover:ring-foreground/25 focus:ring-primary/50",
          "cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
        )}
      >
        {options.map((o) => (
          <option key={String(o.value)} value={o.value} className="bg-popover text-popover-foreground">
            {o.label}
          </option>
        ))}
      </select>
      <svg
        className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-foreground/45"
        viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
        aria-hidden
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </div>
  );
}

function Segmented<T extends string>({
  value, onChange, options, label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; icon?: React.ComponentType<{ className?: string }> }[];
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
      {options.map((o) => {
        const active = o.value === value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cn(
              "tap-scale flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition-all",
              active
                ? "bg-primary text-primary-foreground shadow-lg shadow-primary/25"
                : "bg-foreground/[0.05] text-foreground/60 ring-1 ring-foreground/10 hover:text-foreground hover:ring-foreground/25",
            )}
          >
            {Icon && <Icon className="h-3.5 w-3.5" />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ── The page ────────────────────────────────────────────────────────────────

export function SettingsPage() {
  const { settings, update, reset } = useSettings();
  const favorites = useFavorites();
  const anilist = useAniList();
  const [confirmClear, setConfirmClear] = useState<"settings" | "history" | "favorites" | null>(null);

  // Refresh the AniList viewer profile when the page opens while signed in.
  // The stored copy is a snapshot from SIGN-IN time (name, avatar, stats) —
  // it goes stale as the list changes and showed "0 anime in your list ·
  // 0 episodes watched" forever even after adding titles. The writeStore()
  // inside fetchAndStoreViewer dispatches the update event, so the whole
  // Sync section (and the header avatar chip) re-render with live stats.
  useEffect(() => {
    if (!anilist.connected) return;
    fetchAndStoreViewer().catch(() => { /* offline — keep the cached profile */ });
  }, [anilist.connected]);

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pb-16 pt-6 sm:px-5 md:pt-8">
      {/* Page header */}
      <div className="mb-6 flex items-center gap-3 sm:mb-8">
        <button
          onClick={() => navTo("/")}
          aria-label="Back to home"
          className="tap-scale flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.05] text-foreground/60 ring-1 ring-foreground/10 transition-all hover:text-foreground hover:ring-foreground/25"
        >
          <ChevronLeft className="h-4.5 w-4.5" />
        </button>
        <div className="min-w-0">
          <h1 className="font-display text-xl font-black tracking-tight text-foreground sm:text-2xl">Settings</h1>
          <p className="text-xs text-muted-foreground sm:text-sm">Customize your anime watching experience</p>
        </div>
      </div>

      <div className="space-y-6">
        {/* ── 1. Media Settings ─────────────────────────────────────────── */}
        <SettingsCard icon={Tv2} title="Media Settings" description="Configure playback and server preferences">
          <SettingRow
            label="Auto Skip Intro/Outro"
            hint="Automatically skip opening and ending sequences"
          >
            <Toggle
              label="Auto Skip Intro/Outro"
              checked={settings.autoSkipIntro}
              onChange={(v) => update({ autoSkipIntro: v })}
            />
          </SettingRow>
          <SettingRow
            label="Auto Play"
            hint="Automatically start playing when video loads"
          >
            <Toggle
              label="Auto Play"
              checked={settings.autoPlay}
              onChange={(v) => update({ autoPlay: v })}
            />
          </SettingRow>
          <SettingRow
            label="Auto Next Episode"
            hint="Automatically play the next episode when current one ends"
          >
            <Toggle
              label="Auto Next Episode"
              checked={settings.autoNextEpisode}
              onChange={(v) => update({ autoNextEpisode: v })}
            />
          </SettingRow>
          <SettingRow
            label="Default Server"
            hint="Pick the server used first on watch shortcuts and first load"
          >
            <Select<ServerId>
              label="Default Server"
              value={settings.defaultServer}
              onChange={(v) => update({ defaultServer: v })}
              options={SERVERS.map((s) => ({ value: s.id, label: `${s.label} — ${s.hint}` }))}
            />
          </SettingRow>
          <SettingRow
            label="Playback Speed"
            hint="Default video playback speed"
          >
            <Select<number>
              label="Playback Speed"
              value={settings.playbackSpeed}
              onChange={(v) => update({ playbackSpeed: v })}
              options={PLAYBACK_SPEEDS.map((s) => ({ value: s, label: `${s}x` }))}
            />
          </SettingRow>
        </SettingsCard>

        {/* ── 2. Sync & Integration ─────────────────────────────────────── */}
        <SettingsCard icon={Link2} title="Sync & Integration" description="Connect AniList / MyAnimeList to sync your lists">
          <div className="space-y-3 px-4 py-4 sm:px-5">

            {/* ── AniList — REAL OAuth connection ─────────────────────────── */}
            {anilist.connected ? (
              <div className="flex flex-col gap-3 rounded-xl bg-foreground/[0.03] p-3.5 ring-1 ring-primary/25">
                {/* Identity row: avatar + name + Connected badge + Disconnect */}
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {anilist.user?.avatar ? (
                      <img src={anilist.user.avatar} alt="" className="h-10 w-10 shrink-0 rounded-full bg-foreground/10 object-cover ring-2 ring-primary/40" />
                    ) : (
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary ring-2 ring-primary/30">
                        <Sparkles className="h-5 w-5" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <p className="truncate text-[13px] font-bold text-foreground sm:text-sm">{anilist.user?.name ?? "AniList user"}</p>
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[9px] font-black uppercase tracking-widest text-emerald-500 ring-1 ring-emerald-500/25">
                          <Check className="h-2.5 w-2.5" aria-hidden />Connected
                        </span>
                      </div>
                      <p className="mt-0.5 text-[10px] text-muted-foreground">
                        {anilist.user?.animeCount != null
                          ? `${anilist.user.animeCount} anime in your list · ${anilist.user.episodesWatched ?? 0} episodes watched`
                          : "Your lists and watch progress sync to AniList."}
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      disconnectAniList();
                      toast({ title: "Disconnected from AniList", description: "Your AniList list is untouched — reconnect anytime." });
                    }}
                    className="tap-scale flex w-full shrink-0 items-center justify-center gap-1.5 rounded-lg bg-foreground/[0.08] px-3.5 py-2 text-[11px] font-bold text-foreground/80 ring-1 ring-foreground/[0.12] transition-all hover:bg-foreground/[0.15] sm:w-auto"
                  >
                    Disconnect
                  </button>
                </div>

                {/* Sync controls (only meaningful while connected) */}
                <div className="flex flex-col gap-2 rounded-lg bg-foreground/[0.03] px-3 py-2.5 ring-1 ring-foreground/[0.06]">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[12px] font-semibold text-foreground">Allow AniList Sync</p>
                      <p className="text-[10px] text-muted-foreground">List changes you make here are saved to AniList.</p>
                    </div>
                    <Toggle
                      checked={settings.anilistSync}
                      onChange={(v) => update({ anilistSync: v })}
                      label="Allow AniList Sync"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 border-t border-border/40 pt-2">
                    <div className="min-w-0">
                      <p className="text-[12px] font-semibold text-foreground">Auto-update Watch Progress</p>
                      <p className="text-[10px] text-muted-foreground">Updates progress only after you meaningfully watch an episode — never second-by-second.</p>
                    </div>
                    <Toggle
                      checked={settings.anilistAutoSync}
                      onChange={(v) => update({ anilistAutoSync: v })}
                      label="Auto-update Watch Progress"
                    />
                  </div>
                </div>
              </div>
            ) : (
              /* Phone-first card layout: identity row (icon + name + status)
                 → blurb → full-width button, stacked cleanly — nothing wraps
                 sideways or scatters. sm+ collapses to one row. */
              <div className="flex flex-col gap-2.5 rounded-xl bg-foreground/[0.03] p-3.5 ring-1 ring-foreground/[0.07] sm:flex-row sm:items-center sm:gap-3">
                <div className="flex items-center gap-2.5 min-w-0 sm:w-44 sm:shrink-0">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                    <Sparkles className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-bold text-foreground sm:text-sm">AniList</p>
                    <span className="mt-0.5 inline-block rounded-full bg-foreground/10 px-2 py-0.5 text-[9px] font-black uppercase tracking-widest text-foreground/55">
                      Not connected
                    </span>
                  </div>
                </div>
                <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-muted-foreground">Sync watch progress and list status to your AniList account.</p>
                <button
                  onClick={() => connectAniList("/settings")}
                  className="tap-scale flex w-full shrink-0 items-center justify-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-[11px] font-bold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:brightness-110 sm:w-auto"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  Continue with AniList
                </button>
              </div>
            )}

            {/* ── MyAnimeList — waiting on OAuth app registration ─────────── */}
            <div className="flex flex-col gap-2.5 rounded-xl bg-foreground/[0.03] p-3.5 ring-1 ring-foreground/[0.07] sm:flex-row sm:items-center sm:gap-3">
              <div className="flex items-center gap-2.5 min-w-0 sm:w-44 sm:shrink-0">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.08] text-foreground/60">
                  <Sparkles className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-bold text-foreground sm:text-sm">MyAnimeList</p>
                  <span className="mt-0.5 inline-block rounded-full bg-foreground/10 px-2 py-0.5 text-[9px] font-black uppercase tracking-widest text-foreground/55">
                    Not connected
                  </span>
                </div>
              </div>
              <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-muted-foreground">Sync watch progress and list status to your MyAnimeList account.</p>
              <button
                onClick={() =>
                  toast({
                    title: "MyAnimeList needs an app registration",
                    description: "Register (or share) a MAL API app and list-sync goes live. AniList is fully working today.",
                  })
                }
                className="tap-scale flex w-full shrink-0 items-center justify-center gap-1.5 rounded-lg bg-foreground/[0.08] px-3.5 py-2 text-[11px] font-bold text-foreground/80 ring-1 ring-foreground/[0.12] transition-all hover:bg-foreground/[0.15] sm:w-auto"
              >
                Continue with MyAnimeList
              </button>
            </div>

            <div className="flex items-start gap-2.5 rounded-lg bg-primary/8 px-3.5 py-2.5 text-[11px] leading-relaxed text-foreground/70 ring-1 ring-primary/20">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
              <p>
                Signing in takes you to AniList’s official authorization page — your password is
                never seen by this site. Progress only updates after you meaningfully watch an
                episode, and disconnecting never deletes anything from your AniList.
              </p>
            </div>
          </div>
        </SettingsCard>

        {/* ── 3. Appearance ─────────────────────────────────────────────── */}
        <SettingsCard icon={Palette} title="Appearance" description="Customize the look and feel of the interface">
          <SettingRow
            label="Theme Mode"
            hint="Choose your preferred color mode"
          >
            <Segmented<ThemeMode>
              label="Theme Mode"
              value={settings.theme}
              onChange={(v) => update({ theme: v })}
              options={[
                { value: "dark", label: "Midnight", icon: Moon },
                { value: "light", label: "Pure White", icon: Sun },
                { value: "system", label: "System", icon: Monitor },
              ]}
            />
          </SettingRow>
          <SettingRow
            label="Accent Color"
            hint={<span>Selected: <b className="text-foreground">{ACCENTS.find(a => a.key === settings.accent)?.label}</b> — colors the logo, buttons, highlights and pills</span>}
          >
            <div role="radiogroup" aria-label="Accent Color" className="flex items-center gap-2">
              {ACCENTS.map((a) => {
                const active = a.key === settings.accent;
                return (
                  <button
                    key={a.key}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={a.label}
                    title={a.label}
                    onClick={() => update({ accent: a.key })}
                    className={cn(
                      "tap-scale relative flex h-8 w-8 items-center justify-center rounded-full transition-all",
                      active ? "scale-110 ring-2 ring-offset-2 ring-offset-background" : "hover:scale-105",
                    )}
                    style={{
                      backgroundColor: a.swatch,
                      // ring color = the swatch itself
                      ...(active ? { boxShadow: `0 0 0 2px ${a.ring}` } : {}),
                    }}
                  >
                    {active && <Check className="h-4 w-4 text-white drop-shadow" strokeWidth={3} />}
                  </button>
                );
              })}
            </div>
          </SettingRow>
          <SettingRow
            label="Preferred Title Language"
            hint="How anime titles display on the watch page (English falls back to Romaji)"
          >
            <Segmented<TitleLanguage>
              label="Preferred Title Language"
              value={settings.titleLanguage}
              onChange={(v) => update({ titleLanguage: v })}
              options={[
                { value: "english", label: "English" },
                { value: "romaji", label: "Romaji" },
                { value: "japanese", label: "Japanese" },
              ]}
            />
          </SettingRow>
          <SettingRow
            label="Episode List Layout"
            hint="Choose how episodes are displayed on the watch page"
          >
            <Segmented<EpisodeLayout>
              label="Episode List Layout"
              value={settings.episodeLayout}
              onChange={(v) => update({ episodeLayout: v })}
              options={[
                { value: "list", label: "List", icon: ListVideo },
                { value: "minimal", label: "Minimal", icon: Rows3 },
                { value: "grid", label: "Grid", icon: Grid3x3 },
              ]}
            />
          </SettingRow>
        </SettingsCard>

        {/* ── 4. Navigation ─────────────────────────────────────────────── */}
        <SettingsCard icon={Navigation} title="Navigation" description="Configure how you navigate through the site">
          <SettingRow
            label="Card Click Action"
            hint="Where anime cards navigate when clicked"
          >
            <Segmented<CardClickAction>
              label="Card Click Action"
              value={settings.cardClickAction}
              onChange={(v) => update({ cardClickAction: v })}
              options={[
                { value: "info", label: "Info Page", icon: Info },
                { value: "watch", label: "Watch Page", icon: PlayCircle },
              ]}
            />
          </SettingRow>
        </SettingsCard>

        {/* ── 5. Display Options ────────────────────────────────────────── */}
        <SettingsCard icon={LayoutDashboard} title="Display Options" description="Control what content appears on the home page">
          <SettingRow
            label="Show Continue Watching"
            hint="Display your watch history and progress on the home page"
          >
            <Toggle
              label="Show Continue Watching"
              checked={settings.showContinueWatching}
              onChange={(v) => update({ showContinueWatching: v })}
            />
          </SettingRow>
        </SettingsCard>

        {/* ── 6. Reset & Clear Data ─────────────────────────────────────── */}
        <SettingsCard icon={Trash2} title="Reset & Clear Data" description="Reset settings to defaults or clear your data">
          <SettingRow
            label="Reset All Settings"
            hint="Restore all settings to their default values"
          >
            {confirmClear === "settings" ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    reset();
                    setConfirmClear(null);
                    toast({ title: "Settings reset", description: "All settings restored to defaults." });
                  }}
                  className="tap-scale rounded-lg bg-destructive px-3 py-2 text-[11px] font-bold text-white transition-all hover:brightness-110"
                >
                  Confirm
                </button>
                <button
                  onClick={() => setConfirmClear(null)}
                  className="tap-scale rounded-lg bg-foreground/[0.05] px-3 py-2 text-[11px] font-bold text-foreground/60 ring-1 ring-foreground/10 transition-all hover:text-foreground"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmClear("settings")}
                className="tap-scale flex items-center gap-1.5 rounded-lg bg-foreground/[0.05] px-3.5 py-2 text-[11px] font-bold text-foreground/70 ring-1 ring-foreground/10 transition-all hover:text-foreground hover:ring-foreground/25"
              >
                <RotateCcw className="h-3.5 w-3.5" /> Reset Settings
              </button>
            )}
          </SettingRow>
          <SettingRow
            label="Clear Watch History"
            hint="Remove all watch progress and continue watching data"
          >
            {confirmClear === "history" ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    clearContinueWatching();
                    setConfirmClear(null);
                    toast({ title: "Watch history cleared", description: "Continue Watching is now empty." });
                  }}
                  className="tap-scale rounded-lg bg-destructive px-3 py-2 text-[11px] font-bold text-white transition-all hover:brightness-110"
                >
                  Confirm
                </button>
                <button
                  onClick={() => setConfirmClear(null)}
                  className="tap-scale rounded-lg bg-foreground/[0.05] px-3 py-2 text-[11px] font-bold text-foreground/60 ring-1 ring-foreground/10 transition-all hover:text-foreground"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmClear("history")}
                className="tap-scale flex items-center gap-1.5 rounded-lg bg-foreground/[0.05] px-3.5 py-2 text-[11px] font-bold text-foreground/70 ring-1 ring-foreground/10 transition-all hover:text-foreground hover:ring-foreground/25"
              >
                <History className="h-3.5 w-3.5" /> Clear History
              </button>
            )}
          </SettingRow>
          <SettingRow
            label="Clear Favorites"
            hint={`Remove all anime from your favorites list (${favorites.length} saved)`}
          >
            {confirmClear === "favorites" ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    clearFavorites();
                    setConfirmClear(null);
                    toast({ title: "Favorites cleared", description: "Your favorites list is now empty." });
                  }}
                  className="tap-scale rounded-lg bg-destructive px-3 py-2 text-[11px] font-bold text-white transition-all hover:brightness-110"
                >
                  Confirm
                </button>
                <button
                  onClick={() => setConfirmClear(null)}
                  className="tap-scale rounded-lg bg-foreground/[0.05] px-3 py-2 text-[11px] font-bold text-foreground/60 ring-1 ring-foreground/10 transition-all hover:text-foreground"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmClear("favorites")}
                className="tap-scale flex items-center gap-1.5 rounded-lg bg-foreground/[0.05] px-3.5 py-2 text-[11px] font-bold text-foreground/70 ring-1 ring-foreground/10 transition-all hover:text-foreground hover:ring-foreground/25"
              >
                <Heart className="h-3.5 w-3.5" /> Clear Favorites
              </button>
            )}
          </SettingRow>
        </SettingsCard>

        <p className="px-2 pb-4 text-center text-[11px] text-muted-foreground">
          Settings are saved automatically to this device.
          <span className="hidden sm:inline"> AniList sync is live — connect above to start tracking.</span>
          {/* Build marker — compare against the latest commit on GitHub to
              verify which build this device is actually running (the
              deployed-image / browser-cache check). See lib/build-info.ts. */}
          <span className="mt-1 block select-all tabular-nums opacity-70">
            Build {BUILD_LABEL}{BUILD_DATE_LABEL ? ` · ${BUILD_DATE_LABEL}` : ""}
          </span>
        </p>
      </div>
    </div>
  );
}
