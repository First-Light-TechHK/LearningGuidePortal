#!/usr/bin/env bash
# Build and run Helpdesk against a disposable local file store and Admin stub.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
suite=$(mktemp -d "${TMPDIR:-/tmp}/lg-helpdesk.XXXXXXXX")
trap 'rm -rf -- "$suite"' EXIT

# Use current tracked files, including unstaged edits, without local env or data.
git ls-files -z | while IFS= read -r -d '' file; do
  if [[ -f "$file" ]]; then printf '%s\0' "$file"; fi
done | tar --null --exclude='.env*' --exclude='./.env*' -T - -cf - | tar -xf - -C "$suite"
if [[ $(uname -s) == Darwin ]]; then
  copy=(cp -cR)
else
  copy=(cp -a --reflink=auto)
fi
"${copy[@]}" node_modules "$suite/node_modules"

# CI already built these sources in the same job. Check the artifact before
# copying it into the disposable checkout; local runs always build afresh.
if [[ -n "${CI:-}" ]] && node tests/e2e/matches-source.mjs "$suite"; then
  "${copy[@]}" .next "$suite/.next"
  echo "Helpdesk using the verified CI build"
fi

cd "$suite"
# Keep the caller's browser cache and loopback port choices. Cloud credentials
# and local dotenv files must never enter the build or either test server.
env -i PATH="$PATH" HOME="$HOME" CI="${CI:-}" TMPDIR="${TMPDIR:-/tmp}" \
  NEXT_TELEMETRY_DISABLED=1 STORAGE_BACKEND=local \
  E2E_HELPDESK_PORT="${E2E_HELPDESK_PORT:-}" E2E_HELPDESK_ADMIN_PORT="${E2E_HELPDESK_ADMIN_PORT:-}" \
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-}" \
  HELPDESK_ARTIFACT_ROOT="$root" HELPDESK_RESULTS_DIR="${HELPDESK_RESULTS_DIR:-}" \
  HELPDESK_SHOTS_DIR="${HELPDESK_SHOTS_DIR:-}" \
  bash -ec '
    if [[ ! -f .next/BUILD_ID ]]; then npm run build; fi
    NODE_OPTIONS="--require ./scripts/register-tsconfig-paths.cjs" ./node_modules/.bin/playwright test --config=playwright.helpdesk.config.ts "$@"
  ' bash "$@"
