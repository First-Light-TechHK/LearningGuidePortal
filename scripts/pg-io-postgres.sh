#!/usr/bin/env bash
# PostgreSQL io proofs against a real PostgreSQL 16. Fail-closed: never
# silently skips the proofs. Generalized from the Study Group runner: the
# test files are passed as arguments, so Study Group, Payment and future
# Proof modules share one provisioning path.
#
#   - DATABASE_URL set   -> used as-is; docker is not involved.
#   - DATABASE_URL unset and PG_IO_NATIVE=1 -> private socket using PostgreSQL 16 on PATH.
#   - Otherwise, DATABASE_URL unset -> a disposable postgres:16 container is started and
#     removed on exit. If docker is not on PATH the script refuses (exit 2):
#     provide DATABASE_URL (postgres://... plus DATABASE_SSL=0) or install docker.
#
# Usage: scripts/pg-io-postgres.sh <test-file.test.ts> [more.test.ts ...]
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $# -lt 1 ]]; then
  echo "pg-io-postgres: refusing to run without test files; the io proofs are never silently skipped." >&2
  echo "usage: scripts/pg-io-postgres.sh <test-file.test.ts> [more.test.ts ...]" >&2
  exit 2
fi

if [[ -n "${DATABASE_URL:-}" ]]; then
  echo "pg-io-postgres: using the provided DATABASE_URL"
elif [[ "${PG_IO_NATIVE:-}" == 1 ]]; then
  # Opt-in local PostgreSQL 16, without Docker. Keep both data and the only
  # socket in a new private directory. No TCP listener or shared database.
  base="${RUNNER_TEMP-${TMPDIR-$(node -p "require('node:os').tmpdir()")}}"
  [[ "$base" == /* && -d "$base" ]] || { echo "Invalid temporary root" >&2; exit 2; }
  base="$(cd -P "$base" && pwd -P)"
  [[ "$(postgres --version)" == *" 16."* ]] || { echo "PostgreSQL 16 required" >&2; exit 2; }
  export PG_IO_PRIVATE_ROOT
  PG_IO_PRIVATE_ROOT="$(mktemp -d "$base/lg-io-XXXXXXXX")"
  data="$PG_IO_PRIVATE_ROOT/pg"
  cleanup() {
    if [[ -f "$data/postmaster.pid" ]]; then
      pg_ctl -D "$data" -m fast -w stop >&2 || return 1
    fi
    rm -rf -- "$PG_IO_PRIVATE_ROOT"
  }
  trap cleanup EXIT
  # Use a conservative Unix socket limit on macOS and Linux. Never fall back
  # to a different temporary volume when the selected root is too long.
  node -e 'if (Buffer.byteLength(process.env.PG_IO_PRIVATE_ROOT + "/.s.PGSQL.5432") >= 104) {
    console.error("Choose a shorter temporary root for the PostgreSQL socket"); process.exit(2)
  }'
  export PG_IO_CLUSTER
  PG_IO_CLUSTER="lg_io_$(node -p "require('node:crypto').randomBytes(12).toString('hex')")"
  export PGHOST="$PG_IO_PRIVATE_ROOT" PGPORT=5432 PGUSER=lg DATABASE_SSL=0
  unset PGHOSTADDR PGSERVICE PGSERVICEFILE
  initdb -D "$data" -U lg --auth-local=trust --auth-host=reject --no-locale --encoding=UTF8 >"$PGHOST/init.log"
  # Pass the directory as an argument, never inside a shell command string.
  postgres -D "$data" -h '' -k "$PGHOST" -p "$PGPORT" -c unix_socket_permissions=0700 \
    -c "cluster_name=$PG_IO_CLUSTER" >"$PGHOST/postgres.log" 2>&1 &
  server_pid=$!
  for _ in $(seq 1 60); do
    if ! kill -0 "$server_pid" 2>/dev/null; then cat "$PGHOST/postgres.log" >&2; exit 1; fi
    if pg_isready -q -d postgres; then break; fi
    sleep 1
  done
  [[ "$(psql -XAtw -d postgres -c "SELECT current_setting('cluster_name') WHERE inet_server_addr() IS NULL")" == "$PG_IO_CLUSTER" ]] ||
    { echo "Unexpected private PostgreSQL identity" >&2; exit 1; }
  createdb study_group_io
  export DATABASE_URL
  DATABASE_URL="$(node -p "'postgresql://lg@localhost:5432/study_group_io?host=' + encodeURIComponent(process.env.PGHOST)")"
else
  if ! command -v docker >/dev/null 2>&1; then
    echo "pg-io-postgres: refusing to run. Either provide DATABASE_URL (postgres://... together with DATABASE_SSL=0) or make docker available on PATH; the io proofs are never silently skipped." >&2
    exit 2
  fi

  CONTAINER="lg-io-postgres-$$"
  cleanup() {
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  }
  trap cleanup EXIT

  export PG_IO_CLUSTER
  PG_IO_CLUSTER="lg_io_$(node -p "require('node:crypto').randomBytes(12).toString('hex')")"
  docker run -d --name "$CONTAINER" \
    -e POSTGRES_USER=lg -e POSTGRES_PASSWORD=lg -e POSTGRES_DB=study_group_io \
    -p 127.0.0.1::5432 \
    postgres:16 -c "cluster_name=$PG_IO_CLUSTER" >/dev/null

  READY=0
  for _ in $(seq 1 60); do
    if docker exec "$CONTAINER" pg_isready -U lg -d study_group_io >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 1
  done
  if [[ "$READY" != 1 ]]; then
    echo "pg-io-postgres: postgres did not accept connections after 60 attempts; giving up." >&2
    exit 2
  fi

  HOST_PORT=$(docker port "$CONTAINER" 5432/tcp | awk -F: 'NR == 1 { print $NF }')
  export PG_IO_DOCKER_PORT="$HOST_PORT"
  export DATABASE_URL="postgres://lg:lg@127.0.0.1:${HOST_PORT}/study_group_io"
  export DATABASE_SSL=0
  echo "pg-io-postgres: started a disposable postgres:16 container on ${HOST_PORT}"

  # The socket-based pg_isready above is also answered by the entrypoint's
  # temporary init server, which has no TCP listener; over the published port
  # that window drops connections ("terminated unexpectedly"). Wait for the
  # real server's TCP listener before the tests connect.
  TCP_READY=0
  for _ in $(seq 1 60); do
    if docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U lg -d study_group_io >/dev/null 2>&1; then
      TCP_READY=1
      break
    fi
    sleep 1
  done
  if [[ "$TCP_READY" != 1 ]]; then
    echo "pg-io-postgres: postgres did not accept TCP connections after 60 attempts; giving up." >&2
    exit 2
  fi
fi

node --import tsx --require ./scripts/register-tsconfig-paths.cjs --test --test-concurrency=1 "$@"
