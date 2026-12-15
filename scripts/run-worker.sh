#!/usr/bin/env bash
# Keeps the worker running. If it crashes, is killed, or is stopped by its own hang watchdog, it is started again
# after a short wait (longer after quick repeated failures). The interrupted job continues from its save point.
# A normal stop (Ctrl-C or "kill") ends this script too.
cd "$(dirname "$0")/.."
delay=${FIRST_DELAY:-5}
while true; do
  started=$(date +%s)
  ${WORKER_COMMAND:-npm run --silent worker}
  code=$?
  [ "$code" -eq 0 ] && exit 0
  ran=$(( $(date +%s) - started ))
  if [ "$ran" -gt 300 ]; then delay=${FIRST_DELAY:-5}; else delay=$(( delay * 2 > 300 ? 300 : delay * 2 )); fi
  echo "{\"time\":\"$(date -u +%FT%TZ)\",\"event\":\"worker.restarting\",\"exitCode\":$code,\"waitSeconds\":$delay}"
  sleep "$delay"
done
