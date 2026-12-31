#!/usr/bin/env bash
# Discover the selected Debian packages rather than the default pg_wrapper.
set -euo pipefail
[[ "${1:-}" == client || "${1:-}" == server ]] || exit 2
fail() { echo "Expected a unique PostgreSQL 16 toolchain from the selected packages" >&2; exit 1; }
client_files="$(dpkg-query -L postgresql-client-16)"
config="$(grep '/bin/pg_config$' <<< "$client_files")"
[[ "$config" == /* && "$config" != *$'\n'* && -x "$config" ]] || fail
bin="$("$config" --bindir)"
[[ "$bin/pg_config" == "$config" && "$("$config" --version)" == "PostgreSQL 16."* ]] || fail
check_bins() {
  local manifest="$1" name
  shift
  for name in "$@"; do
    grep -Fxq -- "$bin/$name" <<< "$manifest" || fail
    [[ -x "$bin/$name" && "$("$bin/$name" --version)" == *" 16."* ]] || fail
  done
}
check_bins "$client_files" psql pg_dump pg_restore
if [[ "$1" == server ]]; then
  server_files="$(dpkg-query -L postgresql-16)"
  check_bins "$server_files" initdb pg_ctl postgres
fi
printf '%s\n' "$bin"
