#!/usr/bin/env bash
# Shows that an update causes no downtime: requests the web page and the API health endpoint every
# 0.5 s and counts anything that is not 200. Start it, then deploy a new version (push to Git, or
# `kubectl -n emergency rollout restart deployment/web`) and watch the failures stay at 0.
#
#   scripts/zero-downtime-check.sh                     # uses the minikube IP
#   BASE=http://localhost:3000 scripts/zero-downtime-check.sh
#   Stop with Ctrl+C.
set -u
BASE="${BASE:-http://$(minikube -p emergency ip 2>/dev/null || minikube ip):30000}"
API="${API:-${BASE%:*}:30005}"
ok=0; fail=0
trap 'echo; echo "requests ok: $ok   failed: $fail"; exit 0' INT TERM
echo "checking $BASE/login and $API/health (Ctrl+C to stop)"
while true; do
  for url in "$BASE/login" "$API/health"; do
    code=$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$url" || echo 000)
    if [ "$code" = 200 ]; then ok=$((ok+1)); else fail=$((fail+1)); echo "$(date +%T) FAIL $code $url"; fi
  done
  printf '\r%s ok=%d fail=%d ' "$(date +%T)" "$ok" "$fail"
  sleep 0.5
done
