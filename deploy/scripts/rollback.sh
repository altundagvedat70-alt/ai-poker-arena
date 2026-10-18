#!/usr/bin/env bash
# Return to the previous release (images are kept per release tag). Database migrations
# are additive; if a release must be undone together with its data, restore a dump
# from /opt/ai-poker-arena/backups (see DEPLOYMENT-REPORT.md).
set -euo pipefail
BASE=/opt/ai-poker-arena
PREV=$(tail -n 2 "$BASE/releases.log" | head -n 1)
[ -n "$PREV" ] && [ -d "$BASE/releases/$PREV" ] || { echo "no previous release"; exit 1; }
cd "$BASE/releases/$PREV"
RELEASE=$PREV docker compose -p ai-poker-arena -f deploy/compose.yaml --env-file deploy/.env.production up -d
ln -sfn "$BASE/releases/$PREV" "$BASE/current"
echo "$PREV" >> "$BASE/releases.log"
echo "rolled back to $PREV"
