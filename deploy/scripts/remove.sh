#!/usr/bin/env bash
# Full removal of the poker stack (keeps backups unless --purge). Other stacks are untouched.
set -euo pipefail
BASE=/opt/ai-poker-arena
cd "$BASE/current"
docker compose -p ai-poker-arena -f deploy/compose.yaml --env-file deploy/.env.production down $([ "${1:-}" = "--purge" ] && echo -v)
echo "stopped ai-poker-arena; remove the nginx server block and reload nginx to finish (see report)."
