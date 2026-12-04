#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Publish flow for anistream-koto (KOTO VERSION) — run AFTER committing:
#   ./publish.sh <GITHUB_PAT>
#
# Steps:
#   1. git push origin main (token auth)
#   2. Wait for the GitHub Actions docker-publish workflow to finish building
#      the image (polls the API; typically 3-6 minutes)
#
# The image lands at ghcr.io/historiesofhistory-arch/anistream-koto:latest
# (the workflow derives the package name from github.repository).
# The PAT needs repo scope.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

TOKEN="${1:?Usage: ./publish.sh <GITHUB_PAT>}"
REPO="historiesofhistory-arch/anistream-koto"
DIR="$(cd "$(dirname "$0")" && pwd)"   # repo root (anistream-koto/) — publish.sh lives here

if [ ! -d "$DIR/.git" ]; then
  echo "FATAL: $DIR is not the anistream-koto git repo"; exit 1
fi

echo "── 1/3 Pushing to GitHub ─────────────────────────────────────────"
cd "$DIR"
git push "https://x-access-token:${TOKEN}@github.com/${REPO}.git" main
SHA_FULL="$(git rev-parse HEAD)"
SHA="$(git rev-parse --short HEAD)"
echo "Pushed ${SHA}"

echo "── 2/3 Waiting for Actions image build ───────────────────────────"
# Find the run for this SHA, then poll until completed.
for i in $(seq 1 60); do
  sleep 10
  RUN="$(curl -s -H "Authorization: Bearer ${TOKEN}" \
    "https://api.github.com/repos/${REPO}/actions/runs?head_sha=${SHA_FULL}&per_page=1" \
    | python3 -c "import json,sys; r=(json.load(sys.stdin)['workflow_runs'] or [{}])[0]; print(r.get('status','none'), r.get('conclusion','none'), r.get('id','none'))" 2>/dev/null || echo 'none none none')"
  STATUS="$(echo "$RUN" | cut -d' ' -f1)"
  CONCLUSION="$(echo "$RUN" | cut -d' ' -f2)"
  RUN_ID="$(echo "$RUN" | cut -d' ' -f3)"
  echo "  [$((i*10))s] run #${RUN_ID}: ${STATUS} ${CONCLUSION}"
  if [ "$STATUS" = "completed" ]; then
    if [ "$CONCLUSION" = "success" ]; then break; else echo "BUILD FAILED — check https://github.com/${REPO}/actions/runs/${RUN_ID}"; exit 1; fi
  fi
done
# Guard: never mirror a stale image if the build never finished
if [ "${STATUS:-}" != "completed" ] || [ "${CONCLUSION:-}" != "success" ]; then
  echo "TIMEOUT: Actions build did not reach success within 10 minutes - aborting mirror step"; exit 1
fi

echo
echo "DONE. Image live on GHCR:"
echo "  ghcr.io/${REPO}:latest"
echo "Render/Railway action: Manual Deploy → 'Deploy latest image reference', then hard-refresh."
