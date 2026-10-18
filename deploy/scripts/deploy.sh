#!/usr/bin/env bash
# Build and start (or update) the poker stack on the server. Touches nothing outside
# /opt/ai-poker-arena and the ai-poker-arena compose project.
#   usage (on the server): deploy.sh <release-tarball> <release-id>
set -euo pipefail
TARBALL=$1
RELEASE=$2
BASE=/opt/ai-poker-arena
mkdir -p "$BASE/releases/$RELEASE" "$BASE/backups"
# The OpenRouter key directory (mounted read-only into the arena; see set-openrouter-key.sh).
# (mkdir/chown/chmod, not `install -o 1000`: the server's install rejects numeric owners)
if [ ! -d "$BASE/shared/secrets" ]; then mkdir -p "$BASE/shared/secrets" && chown 1000:1000 "$BASE/shared/secrets" && chmod 0500 "$BASE/shared/secrets"; fi
tar -xzf "$TARBALL" -C "$BASE/releases/$RELEASE"
cp "$BASE/shared/.env.production" "$BASE/releases/$RELEASE/deploy/.env.production"
chmod 600 "$BASE/releases/$RELEASE/deploy/.env.production"
cd "$BASE/releases/$RELEASE"
RELEASE=$RELEASE docker compose -p ai-poker-arena -f deploy/compose.yaml --env-file deploy/.env.production build
RELEASE=$RELEASE docker compose -p ai-poker-arena -f deploy/compose.yaml --env-file deploy/.env.production up -d
ln -sfn "$BASE/releases/$RELEASE" "$BASE/current"
echo "$RELEASE" >> "$BASE/releases.log"
docker compose -p ai-poker-arena ps
