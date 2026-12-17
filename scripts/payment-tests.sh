#!/usr/bin/env bash
# Both entry points are exercised by Verify. Keep local reproduction identical.
set -euo pipefail
cd "$(dirname "$0")/.."
results=$(mktemp -d "${TMPDIR:-/tmp}/lg-payment.XXXXXXXX")
trap 'rm -f "$results/cases.tap" "$results/payment.json"; rmdir "$results"' EXIT

run_contracts() {
  local suite=$1 minimum=$2
  npm run "$suite" | tee "$results/cases.tap"
  awk -v minimum="$minimum" '
    /^# pass / { passed = $3 }
    END { exit (passed < minimum) }
  ' "$results/cases.tap" || { echo "$suite: expected at least $minimum passes" >&2; exit 1; }
  for count in fail cancelled skipped todo; do
    grep -qx "# $count 0" "$results/cases.tap" || { echo "$suite: invalid $count count" >&2; exit 1; }
  done
}

case "$1" in
  contracts)
    run_contracts test:payment:ordering 14
    run_contracts test:payment:pg 8
    ;;
  integration)
    shift
    export PLAYWRIGHT_JSON_OUTPUT_FILE="$results/payment.json"
    NODE_OPTIONS="--require ./scripts/register-tsconfig-paths.cjs" playwright test \
      --config=playwright.payment.config.ts "$@" --forbid-only --retries=0 --reporter=dot,json
    node -e '
      const { stats } = require(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE);
      if (!(stats.expected > 0 && stats.unexpected === 0 && stats.skipped === 0 && stats.flaky === 0))
        throw new Error("Payment regression incomplete " + JSON.stringify(stats));
    '
    ;;
  *) echo "Expected contracts or integration" >&2; exit 2 ;;
esac
