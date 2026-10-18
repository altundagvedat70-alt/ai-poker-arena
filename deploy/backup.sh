#!/bin/sh
# Nightly logical backup of the poker database (custom format), kept for 14 days.
set -eu
while true; do
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  if pg_dump -h postgres -U arena -d arena -Fc -f "/backups/arena_${stamp}.dump.tmp"; then
    mv "/backups/arena_${stamp}.dump.tmp" "/backups/arena_${stamp}.dump"
    echo "backup ok: arena_${stamp}.dump"
  else
    rm -f "/backups/arena_${stamp}.dump.tmp"
    echo "backup FAILED at ${stamp}" >&2
  fi
  find /backups -name 'arena_*.dump' -mtime +14 -delete
  sleep "${BACKUP_INTERVAL_SECONDS:-86400}"
done
