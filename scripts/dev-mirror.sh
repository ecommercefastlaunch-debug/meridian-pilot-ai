#!/usr/bin/env bash
# This repo lives in Google Drive. node_modules and .next must not sync to Drive,
# so we build, test and run from a local mirror outside Drive.
#   scripts/dev-mirror.sh            # sync source to the mirror
#   scripts/dev-mirror.sh npm test   # sync, then run a command inside the mirror
# Secrets (.env.local) live only in the mirror, never in Drive.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
MIRROR="${MAB_MIRROR:-$HOME/.cache/meta-ads-autopilot}"
mkdir -p "$MIRROR"
rsync -a --delete \
  --exclude node_modules --exclude .next --exclude .git --exclude '.env' --exclude '.env.local' \
  --exclude '.env.*.local' --exclude .local-storage --exclude .local-storage-e2e --exclude docs/screenshots --exclude test-results --exclude playwright-report \
  --exclude '*.tsbuildinfo' --exclude next-env.d.ts \
  "$SRC/" "$MIRROR/"
if [ "$#" -gt 0 ]; then
  cd "$MIRROR"
  exec "$@"
fi
echo "mirror: $MIRROR"
