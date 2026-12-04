// ─────────────────────────────────────────────────────────────────────────────
// imp-bin.js — resilient curl-impersonate-chrome resolution + SELF-HEAL
//
// WHY THIS EXISTS (2026-10-10 incident):
//   Every CF-fronted provider (animedekho / animesalt / reanime / abyss
//   relay / test pages) execs the curl-impersonate-chrome BARE binary to
//   bypass Cloudflare's TLS-fingerprint checks. The path was hardcoded to
//   /usr/local/bin/curl-impersonate-chrome in five separate files. That
//   works in the production Docker image (the Dockerfile installs it
//   there from the official v0.6.1 GitHub release) — but the DEV preview
//   container gets /usr/local/bin WIPED on every restart, and a spare
//   copy lives at <workspace>/imp-test/. Result: after each container
//   restart every provider silently ENOENT'd → empty streams → "Hindi
//   not working, Salt not working, everything 502" with ZERO log trace
//   (execFile failures are swallowed as { ok:false }).
//
// WHAT THIS MODULE DOES:
//   1. Resolution order (first existing executable wins):
//        a. $CURL_IMPERSONATE_BIN   (explicit override)
//        b. /usr/local/bin/curl-impersonate-chrome   (Docker / normal)
//        c. <workspace>/imp-test/curl-impersonate-chrome  (dev spare)
//        d. paths derived from import.meta.url / cwd (covers relocated
//           checkouts) + /usr/bin fallback
//   2. SELF-HEAL: if the binary is found OUTSIDE /usr/local/bin and
//      /usr/local/bin is writable, copy it there (best-effort, once per
//      process) so the whole system converges on the canonical path and
//      subsequent execs take the fast path.
//   3. Export the resolved path via `IMP_BIN` (string) — drop-in for the
//      old hardcoded constant — plus `ensureImpBin()` for callers that
//      want to trigger resolution/heal explicitly at boot.
//
// If NO candidate exists the module resolves to the canonical
// /usr/local/bin path anyway: execFile then fails with a clear ENOENT per
// call and each provider's own fallback chain (plain curl → wget → node
// fetch) takes over — same graceful behaviour as before, never a crash.
// ─────────────────────────────────────────────────────────────────────────────

import { accessSync, constants, copyFileSync, chmodSync, existsSync } from "node:fs";
import { dirname, join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";

const BIN_NAME = "curl-impersonate-chrome";
const CANONICAL = `/usr/local/bin/${BIN_NAME}`;

/** Candidate locations, in priority order. */
function candidatePaths() {
  const out = [];

  // a) explicit env override
  if (process.env.CURL_IMPERSONATE_BIN) out.push(process.env.CURL_IMPERSONATE_BIN);

  // b) canonical (Docker image / manually installed)
  out.push(CANONICAL);

  // c) dev-workspace spare (survives container restarts — this is the copy
  // that saved us on 2026-10-10). Derive from the bundled module location:
  // dist/index.mjs → ../../.. = the workspace root that contains imp-test/.
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      const ws = pathResolve(here, "../".repeat(i) || ".");
      out.push(join(ws, "imp-test", BIN_NAME));
    }
  } catch { /* import.meta.url unavailable — skip derived paths */ }

  // d) cwd-relative + /usr/bin fallback
  out.push(join(process.cwd(), "imp-test", BIN_NAME));
  out.push(join(process.cwd(), "..", "imp-test", BIN_NAME));
  out.push(`/usr/bin/${BIN_NAME}`);

  return out;
}

function isExecutable(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

let resolved = null;
let healed = false;

/**
 * Resolve (and self-heal) the curl-impersonate binary path.
 * Cached after the first call — cheap to call repeatedly.
 * @returns {string} absolute path to use with execFile()
 */
export function ensureImpBin() {
  if (resolved) return resolved;

  const candidates = candidatePaths();
  let found = null;
  for (const p of candidates) {
    if (isExecutable(p)) { found = p; break; }
  }

  if (!found) {
    // Nothing anywhere — return the canonical path so a missing binary
    // surfaces as a per-call ENOENT (providers degrade gracefully).
    resolved = CANONICAL;
    return resolved;
  }

  // Self-heal: found outside the canonical location → install it there.
  if (found !== CANONICAL && !healed && !existsSync(CANONICAL)) {
    try {
      copyFileSync(found, CANONICAL);
      chmodSync(CANONICAL, 0o755);
      healed = true;
      console.log(`[imp-bin] self-healed: copied ${BIN_NAME} ${found} → ${CANONICAL}`);
      resolved = CANONICAL;
      return resolved;
    } catch {
      // /usr/local/bin not writable (weird container) — just use `found`.
      console.log(`[imp-bin] note: cannot write ${CANONICAL}, using ${found}`);
    }
  }

  resolved = found;
  return resolved;
}

/** Drop-in replacement for the old `const IMP_BIN = "/usr/local/bin/..."`. */
export const IMP_BIN = ensureImpBin();
