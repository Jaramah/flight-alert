#!/usr/bin/env bash
# Boot a DISPOSABLE Postgres cluster under a freshly-created temp dir, apply migrations, run
# the Postgres integration suite, then always stop and delete it. No brew service, no default
# cluster, nothing left listening. Cleanup runs even on failure/interrupt.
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

# --- create an OWNED temp dir (never a caller-supplied path) ---
TMP_PARENT="${TMPDIR:-/tmp}"
PGDATA="$(mktemp -d "${TMP_PARENT%/}/flightalert-pgtest.XXXXXX")"
SERVER_LOG="${PGDATA}/server.log"

# --- validate the delete target before ever running rm -rf on it ---
safe_to_delete() {
  local target="$1"
  local resolved
  resolved="$(cd "${target}" 2>/dev/null && pwd -P || true)"
  [[ -n "${resolved}" ]] || return 1                      # must resolve
  [[ -d "${resolved}" ]] || return 1                      # must be a directory
  [[ "${resolved}" != "/" ]] || return 1                  # never root
  [[ "${resolved}" != "${HOME}" ]] || return 1            # never home
  [[ "${resolved}" != "${PWD}" ]] || return 1             # never the workspace cwd
  case "$(basename "${resolved}")" in
    flightalert-pgtest.*) return 0 ;;                     # must be our mktemp dir
    *) return 1 ;;
  esac
}

# --- pick a free ephemeral TCP port (node binds :0, reports the assigned port) ---
PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})')"

export LC_ALL=C LANG=C
export DATABASE_URL="postgres://flightalert@127.0.0.1:${PORT}/flightalert"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION_DIR="${SCRIPT_DIR}/../src/db/migrations"

cleanup() {
  "${BIN}/pg_ctl" -D "${PGDATA}" -w -t 20 stop >/dev/null 2>&1 || true
  if safe_to_delete "${PGDATA}"; then
    rm -rf "${PGDATA}"
    echo "cleanup: stopped and removed temporary cluster at ${PGDATA}"
  else
    echo "cleanup: REFUSED to delete unexpected path '${PGDATA}' — remove manually." >&2
  fi
}
trap cleanup EXIT INT TERM

echo "temp cluster path: ${PGDATA} (port ${PORT})"
"${BIN}/initdb" -D "${PGDATA}" -U flightalert --auth=trust --locale=C --encoding=UTF8 >/dev/null
# NOTE: pg_ctl must log to a FILE (-l); logging to an inherited pipe trips a macOS
# "postmaster became multithreaded during startup" failure.
"${BIN}/pg_ctl" -D "${PGDATA}" -l "${SERVER_LOG}" \
  -o "-p ${PORT} -c fsync=off -c listen_addresses=127.0.0.1 -c max_connections=100" \
  -w -t 30 start >/dev/null
"${BIN}/psql" -h 127.0.0.1 -p "${PORT}" -U flightalert -d postgres \
  -v ON_ERROR_STOP=1 -c "CREATE DATABASE flightalert;" >/dev/null
for m in "${MIGRATION_DIR}"/*.sql; do
  "${BIN}/psql" -h 127.0.0.1 -p "${PORT}" -U flightalert -d flightalert -v ON_ERROR_STOP=1 -f "$m" >/dev/null
done
echo "migrations applied; running integration suite…"

cd "${SCRIPT_DIR}/.."
# --test-concurrency=1 runs the integration FILES sequentially. They share one database and
# TRUNCATE between tests, so parallel files would race and wipe each other's rows.
node --test --test-concurrency=1 --experimental-strip-types 'test-integration/**/*.test.ts'
