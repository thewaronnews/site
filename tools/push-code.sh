#!/usr/bin/env bash
# Upload a git commit's src/*.js to the twon-site Worker as new code,
# leaving bindings, secrets, vars, compatibility date, routes and crons alone
# (Cloudflare "PUT script content" endpoint).
#
# Usage:
#   tools/push-code.sh <secrets-file> <expected-live-commit> <new-commit>
#
# It first downloads the live code and refuses to go on unless every live
# module is byte-identical to <expected-live-commit>, so it cannot overwrite
# a newer deploy by the daily maintenance. The secrets file needs
# CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (the same file deploy.sh uses).
#
# Publish the 2026-12-24 safe subset:
#   tools/push-code.sh ~/Syncthing/Crank/thewaronnews.com/secrets.env 52d4c47 crank/audit-safe-2026-12-24
# Undo it (put the 2026-12-22 code back):
#   tools/push-code.sh ~/Syncthing/Crank/thewaronnews.com/secrets.env crank/audit-safe-2026-12-24 52d4c47
set -euo pipefail
cd "$(dirname "$0")/.."
SECRETS="$1"; EXPECT="$2"; NEW="$3"
WORKER=twon-site
API=https://api.cloudflare.com/client/v4
set +x
# shellcheck disable=SC1090
. "$SECRETS"
: "${CLOUDFLARE_API_TOKEN:?missing in secrets file}"; : "${CLOUDFLARE_ACCOUNT_ID:?missing in secrets file}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

echo "1/3 Downloading live code"
curl -sS -f -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -D "$TMP/h" \
  "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$WORKER/content/v2" -o "$TMP/live.multipart"
mkdir -p "$TMP/live" "$TMP/expect" "$TMP/new"
python3 - "$TMP/live.multipart" "$TMP/h" "$TMP/live" <<'EOF'
import sys, re
body = open(sys.argv[1], 'rb').read()
hdr = open(sys.argv[2], encoding='latin-1').read()
m = re.search(r'boundary="?([^";\r\n]+)"?', hdr, re.I)
boundary = (m.group(1) if m else body.split(b'\r\n', 1)[0][2:].decode()).encode()
n = 0
for part in body.split(b'--' + boundary):
    sep = b'\r\n\r\n' if b'\r\n\r\n' in part else b'\n\n'
    if sep not in part: continue
    head, data = part.split(sep, 1)
    nm = re.search(rb'name="([^"]+)"', head)
    if not nm: continue
    if data.endswith(b'\r\n'): data = data[:-2]
    elif data.endswith(b'\n'): data = data[:-1]
    open(sys.argv[3] + '/' + nm.group(1).decode(), 'wb').write(data); n += 1
print(f"   {n} live modules")
EOF
git archive "$EXPECT" src | tar -x -C "$TMP/expect"
git archive "$NEW" src | tar -x -C "$TMP/new"
BAD=0
for f in "$TMP"/expect/src/*.js; do
  b=$(basename "$f")
  if ! cmp -s "$f" "$TMP/live/$b"; then echo "   live $b differs from $EXPECT"; BAD=1; fi
done
[ "$(ls "$TMP"/live | wc -l)" -eq "$(ls "$TMP"/expect/src/*.js | wc -l)" ] || { echo "   module count differs"; BAD=1; }
if [ "$BAD" = 1 ]; then echo "STOP: the live code is not $EXPECT. Nothing uploaded."; exit 1; fi
echo "   live code matches $EXPECT"

echo "2/3 Uploading $NEW"
ARGS=(-F 'metadata={"main_module":"index.js"};type=application/json')
for f in "$TMP"/new/src/*.js; do ARGS+=(-F "$(basename "$f")=@$f;type=application/javascript+module"); done
RES=$(curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "${ARGS[@]}" -X PUT \
  "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$WORKER/content")
echo "$RES" | python3 -c 'import json,sys; r=json.load(sys.stdin); print("   success:", r.get("success"), r.get("errors") or "")
sys.exit(0 if r.get("success") else 1)'

echo "3/3 Spot check"
sleep 5
curl -s "https://thewaronnews.com/cases?cb=$RANDOM" -o /dev/null -w "   /cases %{http_code}\n"
curl -s "https://thewaronnews.com/explainers/what-is-a-white-house-press-pool?cb=$RANDOM" | grep -o '<title>[^<]*' | head -1 | sed 's/^/   test page: /'
echo "Done."
