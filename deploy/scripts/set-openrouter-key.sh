#!/usr/bin/env bash
# Store (or remove) the OpenRouter API key for the poker arena, without it ever appearing
# on screen, in shell history, in a process list, in Git or in logs.
#
#   From your Mac (you type the key; nothing else sees it):
#     ssh -t hostinger-vps /opt/ai-poker-arena/bin/set-openrouter-key.sh
#     ssh -t hostinger-vps /opt/ai-poker-arena/bin/set-openrouter-key.sh --remove
#
# The key is read with hidden input, checked against OpenRouter's GET /api/v1/key (free:
# it reports the key's label, credit limit and usage and generates nothing), then written
# atomically to $SECRETS_DIR/openrouter_api_key (owner uid 1000 = the container's `node`
# user, mode 0400). The arena re-reads it on each use: no restart is needed. Live games
# still need a quote, the session cap and the typed confirmation in the app.
set -euo pipefail
umask 077
DIR=${SECRETS_DIR:-/opt/ai-poker-arena/shared/secrets}
FILE=$DIR/openrouter_api_key
APP_UID=1000

mkdir -p "$DIR" && chown "$APP_UID:$APP_UID" "$DIR" && chmod 0500 "$DIR"

if [ "${1:-}" = "--remove" ]; then
  rm -f "$FILE"
  echo "OpenRouter key removed. Live play is off; practice still works."
  exit 0
fi

[ -t 0 ] || { echo "Run this interactively: ssh -t hostinger-vps $0"; exit 1; }

printf 'Paste your OpenRouter API key (input hidden), then press Enter: '
IFS= read -rs KEY
echo
KEY=${KEY//[[:space:]]/}
if ! [[ $KEY =~ ^sk-or-[A-Za-z0-9_-]{20,200}$ ]]; then
  unset KEY
  echo "That does not look like an OpenRouter key (sk-or-…). Nothing was stored."
  exit 1
fi

# The key goes to curl on stdin (a config line), never as an argument.
RESPONSE=$(printf 'header = "Authorization: Bearer %s"\n' "$KEY" | curl -sS --max-time 20 --config - -w '\n%{http_code}' https://openrouter.ai/api/v1/key) || {
  unset KEY
  echo "Could not reach OpenRouter to check the key. Nothing was stored."
  exit 1
}
STATUS=${RESPONSE##*$'\n'}
BODY=${RESPONSE%$'\n'*}
if [ "$STATUS" != "200" ]; then
  unset KEY
  echo "OpenRouter did not accept the key (HTTP $STATUS). Nothing was stored."
  exit 1
fi

TMP=$(mktemp "$DIR/.openrouter_api_key.XXXXXX")
printf '%s' "$KEY" > "$TMP"
unset KEY
chown "$APP_UID:$APP_UID" "$TMP"
chmod 0400 "$TMP"
mv -f "$TMP" "$FILE"

# Show only what helps: the key's label and credit limit (never the key).
printf '%s' "$BODY" | python3 -c '
import json, sys
d = json.load(sys.stdin).get("data", {})
money = lambda v: "$" + format(float(v), "g")
print("Key stored for the poker arena.")
print("  label:", d.get("label") or "(none)")
limit = d.get("limit")
print("  credit limit:", "none set (consider setting one in the OpenRouter dashboard)" if limit is None else money(limit))
if d.get("limit_remaining") is not None:
    print("  limit remaining:", money(d["limit_remaining"]))
print("  usage so far:", money(d.get("usage") or 0))
' 2>/dev/null || echo "Key stored for the poker arena."
echo "The arena picks it up on the next live quote; no restart needed."
