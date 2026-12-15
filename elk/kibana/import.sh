#!/bin/sh
# Docker Compose: waits for Kibana, then imports the data view and the dashboard (elk/kibana/dashboard.ndjson).
# Importing again replaces the objects (overwrite=true), so it is safe on every start.
KIBANA="${KIBANA_URL:-http://kibana:5601}"

echo "waiting for Kibana at $KIBANA"
i=0
until curl -fs "$KIBANA/api/status" | grep -q '"level":"available"'; do
  i=$((i + 1))
  if [ "$i" -gt 90 ]; then echo "Kibana did not become available"; exit 1; fi
  sleep 5
done

result=$(curl -s -X POST "$KIBANA/api/saved_objects/_import?overwrite=true" -H "kbn-xsrf: true" -F file=@/dashboard.ndjson)
echo "$result"
echo "$result" | grep -q '"success":true' || { echo "the dashboard import failed"; exit 1; }
echo "Dashboard ready: $KIBANA/app/dashboards#/view/emergency-overview"
