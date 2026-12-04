/* ────────────────────────────────────────────────────────────────────────────
   Build identification — baked at BUILD time (vite.config.ts `define`).

   WHERE TO SEE IT:
     • Settings page footer ("Build <id> · <date>")
     • Browser console banner on every load
     • document.documentElement.dataset.build

   WHY: the mobile-nav bug went THREE rounds partly because we could not
   tell "the fix isn't deployed yet" / "the browser cached the old bundle"
   apart from "the fix is wrong". Now anyone can verify which build a
   device is actually running in five seconds: open Settings, read the
   Build line, compare with the commit on GitHub.

   CI (docker-publish.yml) passes BUILD_ID = the git sha. Local builds
   fall back to "dev".
   ──────────────────────────────────────────────────────────────────────────── */

const rawId = (typeof __BUILD_ID__ === 'string' && __BUILD_ID__) || 'dev';
const rawDate = (typeof __BUILD_DATE__ === 'string' && __BUILD_DATE__) || '';

/** Full build id as baked (git sha from CI, or "dev"). */
export const BUILD_ID: string = rawId;

/** Short human label: 7-char sha when built by CI, raw id otherwise. */
export const BUILD_LABEL: string = /^[0-9a-f]{40}$/.test(rawId)
  ? rawId.slice(0, 7)
  : rawId;

/** Build timestamp, short form: "2026-10-08 04:30" (UTC, bake time). */
export const BUILD_DATE_LABEL: string = rawDate
  ? rawDate.slice(0, 16).replace('T', ' ') + ' UTC'
  : '';
