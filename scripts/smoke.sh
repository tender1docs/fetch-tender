#!/usr/bin/env bash
# Builds the image, starts everything in a separate throwaway Docker project, and checks it works.
# Websites are switched off first, so nothing is fetched. Everything it creates is removed at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
export PORT="${SMOKE_PORT:-4300}"
export LLM_CREDENTIALS_HOST_FILE=/dev/null DRIVE_CREDENTIALS_HOST_FILE=
dc() { docker compose --env-file /dev/null -p tender-smoke -f docker-compose.yml -f scripts/smoke.compose.yml "$@"; }
health() { curl -s -m 10 "http://127.0.0.1:$PORT/api/health" || true; }
fail() { echo "FAILED: $1"; dc ps; dc logs --tail 40 api worker; exit 1; }
wait_for() { # description, seconds, command...
  local what=$1 limit=$2; shift 2
  for ((i = 0; i < limit; i += 3)); do "$@" && { echo "ok: $what"; return 0; }; sleep 3; done
  fail "$what (waited ${limit}s)"
}
has() { health | grep -q "$1"; }
trap 'dc down -v --remove-orphans >/dev/null 2>&1 || true' EXIT

dc down -v --remove-orphans >/dev/null 2>&1 || true
dc build
dc up -d mongo
dc run --rm -T api node --import tsx apps/worker/src/cli.ts seed
dc exec -T mongo mongosh --quiet tender --eval 'db.sites.updateMany({}, { $set: { enabled: false } })' >/dev/null
dc up -d api worker
wait_for "dashboard, database and scheduler are healthy" 120 has '"status":"ok"'
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/")" = 200 ] && echo "ok: dashboard page loads" || fail "dashboard page"
backup_made() { dc exec -T worker sh -c 'ls /data/backups/*.jsonl.gz' >/dev/null 2>&1; }
wait_for "a backup was written inside the container" 60 backup_made
docker_healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q "$1")")" = healthy ]; }
wait_for "Docker marks the dashboard healthy" 90 docker_healthy api
wait_for "Docker marks the scheduler healthy" 150 docker_healthy worker

if [ "${SMOKE_FAILURES:-1}" = 1 ]; then
  echo "--- failure tests"
  dc stop mongo >/dev/null
  wait_for "health reports the database as down" 60 has '"database":"down"'
  dc start mongo >/dev/null
  wait_for "everything recovers after the database returns" 180 has '"status":"ok"'

  dc stop worker >/dev/null
  dc logs --tail 30 worker | grep -q '"event":"worker.stopped"' && echo "ok: the scheduler stopped cleanly" || fail "clean stop"
  wait_for "health reports the scheduler as down" 150 has '"scheduler":"down"'
  dc start worker >/dev/null
  wait_for "the scheduler starts again" 90 has '"status":"ok"'

  # Health alone proves nothing here: the dead scheduler's last heartbeat still looks fresh for two minutes.
  # So this waits for the new scheduler to say it has started.
  starts() { dc logs worker | grep -c 'worker started' || true; }
  before=$(starts)
  started_again() { [ "$(starts)" -gt "$before" ]; }
  dc kill -s KILL worker >/dev/null
  dc start worker >/dev/null
  wait_for "a new scheduler takes over after a crash" 240 started_again
  sleep 5
  [ -n "$(dc ps -q --status running worker)" ] && echo "ok: it is still running" || fail "worker after crash"

  echo "--- failure in the middle of a job"
  db() { dc exec -T mongo mongosh --quiet tender --eval "$1" | tr -d '\r'; }
  jobs_matching() { [ "$(db "db.jobs.countDocuments($1)")" -ge 1 ]; }
  # An address that never answers keeps the job busy. Nothing leaves this machine's network for a real website.
  db 'db.sites.insertOne({ key: "slow", name: "slow", baseUrl: "https://10.255.255.1/", connectorId: "apeproc-family",
    connectorOptions: { columns: ["externalId", "actions"], listTypes: ["current"] }, enabled: false, schedule: "0 6 * * *",
    matchDepth: "list", matchFields: ["title"], requestDelayMs: 500 });
    db.jobs.insertOne({ type: "pipeline", siteKey: "slow", status: "queued", attempts: 0, runAfter: null, createdAt: new Date() })' >/dev/null
  wait_for "the job starts" 60 jobs_matching '{ siteKey: "slow", status: "running" }'
  dc kill -s KILL worker >/dev/null
  dc start worker >/dev/null
  wait_for "the job cut off by the crash is queued again and picked up" 300 jobs_matching '{ siteKey: "slow", attempts: 1, status: "running" }'
  dc stop worker >/dev/null
  dc logs --tail 60 worker | grep '"event":"job.finish"' | grep -q '"status":"stopped"' && echo "ok: a stop during a job finishes the step first" || fail "stop during a job"
  jobs_matching '{ siteKey: "slow", status: "queued", attempts: 1 }' && echo "ok: the rest of the stopped job is queued, with no retry used up" || fail "stopped job not queued"
fi
echo "ALL CHECKS PASSED"
