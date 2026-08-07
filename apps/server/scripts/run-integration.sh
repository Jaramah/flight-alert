#!/usr/bin/env bash
# Boot a DISPOSABLE Postgres cluster under a temp path, apply migrations, run the Postgres
# integration suite against it, then always stop and delete it. No brew service, no use of
# any default cluster, nothing left listening. Cleanup runs even on failure/interrupt.
#
#   npm run test:integration
#
# Requires Postgres 16 binaries. Discovery order: $PG_BIN, Homebrew keg, then PATH.
set -euo pipefail

# --- locate binaries ---
if [[ -n "${PG_BIN:-}" && -x "${PG_BIN}/initdb" ]]; then
  BIN="${PG_BIN}"
elif [[ -x "/opt/homebrew/opt/postgresql@16/bin/initdb" ]]; then
  BIN="/opt/homebrew/opt/postgresql@16/bin"
elif command -v initdb >/dev/null 2>&1; then
  BIN="$(dirname "$(command -v initdb)")"
else
  echo "SKIP: no Postgres 16 binaries found (set PG_BIN or install postgresql@16)." >&2
  exit 0
fi

PORT="${FLIGHTALERT_TEST_PGPORT:-55432}"
PGDATA="${FLIGHTALERT_TEST_PGDATA:-${TMPDIR:-/tmp}/flightalert-pgtest-$$}"
SERVER_LOG="${PGDATA}/server.log"
export LC_ALL=C LANG=C
export DATABASE_URL="postgres://flightalert@127.0.0.1:${PORT}/flightalert"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="${SCRIPT_DIR}/../src/db/migrations/001_init.sql"

cleanup() {
  "${BIN}/pg_ctl" -D "${PGDATA}" -w -t 20 stop >/dev/null 2>&1 || true
  rm -rf "${PGDATA}"
  echo "cleanup: stopped and removed temporary cluster at ${PGDATA}"
}
trap cleanup EXIT INT TERM

echo "temp cluster path: ${PGDATA} (port ${PORT})"
rm -rf "${PGDATA}"
"${BIN}/initdb" -D "${PGDATA}" -U flightalert --auth=trust --locale=C --encoding=UTF8 >/dev/null
# NOTE: pg_ctl must log to a FILE (-l); logging to an inherited pipe trips a macOS
# "postmaster became multithreaded during startup" failure.
"${BIN}/pg_ctl" -D "${PGDATA}" -l "${SERVER_LOG}" \
  -o "-p ${PORT} -c fsync=off -c listen_addresses=127.0.0.1 -c max_connections=100" \
  -w -t 30 start >/dev/null
"${BIN}/psql" -h 127.0.0.1 -p "${PORT}" -U flightalert -d postgres \
  -v ON_ERROR_STOP=1 -c "CREATE DATABASE flightalert;" >/dev/null
"${BIN}/psql" -h 127.0.0.1 -p "${PORT}" -U flightalert -d flightalert \
  -v ON_ERROR_STOP=1 -f "${MIGRATION}" >/dev/null
echo "migrations applied; running integration suite…"

cd "${SCRIPT_DIR}/.."
# --test-concurrency=1 runs the integration FILES sequentially. They share one database and
# TRUNCATE between tests, so parallel files would race and wipe each other's rows.
node --test --test-concurrency=1 --experimental-strip-types 'test-integration/**/*.test.ts'
