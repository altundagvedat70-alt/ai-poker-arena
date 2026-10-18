#!/usr/bin/env bash
# Seed the production budget ledger with spending recorded elsewhere (the owner's local
# ledger), so one $5 total covers every OpenRouter charge. Run on the server:
#
#   ssh hostinger-vps /opt/ai-poker-arena/bin/seed-ledger.sh < .arena/budget-ledger.json
#
# Guarantees:
# - Never overwrites: it writes only when production has NO ledger yet. An existing
#   production ledger (and every charge it holds) is left untouched.
# - Idempotent: the seeded file carries the source's SHA-256. Running again with the same
#   source is a no-op ("already seeded"), even after production has spent more.
# - No double counting: a different source, or any existing ledger without this seed
#   marker, is refused. Historical charges enter production exactly once.
# - Race-safe: the file is moved into place with `mv -n` (no clobber), and it refuses while
#   a run is active (an open budget would rewrite the file from its own memory).
set -euo pipefail
CONTAINER=${ARENA_CONTAINER:-ai-poker-arena-arena-1}
LEDGER=/app/.arena/budget-ledger.json

SRC=$(mktemp)
trap 'rm -f "$SRC"' EXIT
cat > "$SRC"
SHA=$(sha256sum "$SRC" | cut -d' ' -f1)

# 1. The source must be a consistent $5 ledger (version 2, nano-dollar integers).
python3 - "$SRC" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
ints = ["totalNano", "spentNano", "reportedNano", "unreportedNano", "reservedTotalNano", "overrunNano", "requests", "refused"]
assert d.get("version") == 2, "not a version-2 ledger"
assert all(isinstance(d.get(k), int) and d[k] >= 0 for k in ints), "fields must be non-negative integers"
assert d["totalNano"] == 5_000_000_000, "the ledger total must be $5"
assert d["reportedNano"] + d["unreportedNano"] == d["spentNano"], "spent must equal reported + unreported"
assert d["spentNano"] <= d["totalNano"], "spent exceeds the total"
assert "seed" not in d, "the source is itself a seeded ledger"
PY

# 2. No active run (its budget would overwrite the file from memory when it next settles).
ACTIVE=$(docker exec "$CONTAINER" node -e "fetch('http://127.0.0.1:4100/api/state').then(r=>r.json()).then(s=>console.log(s.run && s.run.phase !== 'finished' ? 'yes' : 'no'))")
if [ "$ACTIVE" != "no" ]; then
  echo "A run is active; stop it first. Nothing changed."
  exit 1
fi

# 3. Existing production ledger: no-op if it is this seed, otherwise refuse.
if docker exec "$CONTAINER" test -e "$LEDGER"; then
  EXISTING_SEED=$(docker exec "$CONTAINER" node -e "const l=require('$LEDGER'); console.log(l.seed && l.seed.sourceSha256 || '')")
  if [ "$EXISTING_SEED" = "$SHA" ]; then
    echo "Already seeded from this ledger ($SHA); nothing to do."
    exit 0
  fi
  echo "Production already has a ledger that was not seeded from this source. Refusing: it would lose or double-count charges. Nothing changed."
  exit 1
fi

# 4. Write the seed (with its marker) next to the ledger, then move it into place without clobbering.
SEEDED=$(python3 - "$SRC" "$SHA" <<'PY'
import json, sys, datetime
d = json.load(open(sys.argv[1]))
d["seed"] = {"sourceSha256": sys.argv[2], "seededAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "spentNanoAtSeed": d["spentNano"], "requestsAtSeed": d["requests"]}
print(json.dumps(d, indent=2))
PY
)
printf '%s\n' "$SEEDED" | docker exec -i "$CONTAINER" sh -c "cat > /app/.arena/.ledger-seed.tmp && mv -n /app/.arena/.ledger-seed.tmp $LEDGER && test ! -e /app/.arena/.ledger-seed.tmp" || {
  docker exec "$CONTAINER" rm -f /app/.arena/.ledger-seed.tmp
  echo "A ledger appeared while seeding; nothing was overwritten. Re-run to check."
  exit 1
}
docker exec "$CONTAINER" node -e "const l=require('$LEDGER'); console.log('Seeded: spent $' + (l.spentNano/1e9).toFixed(6) + ' of $' + (l.totalNano/1e9) + ' across ' + l.requests + ' requests (source ' + l.seed.sourceSha256.slice(0,12) + '…)')"
