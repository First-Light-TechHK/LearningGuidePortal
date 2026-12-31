#!/usr/bin/env bash
# Run the learner suite against the built application with its own file store.
# The Next start script also runs migrations, so both processes need the copy.
set -euo pipefail
cd "$(dirname "$0")/../.."
suite=$(mktemp -d "${TMPDIR:-/tmp}/lg-learner.XXXXXXXX")
trap 'rm -rf -- "$suite"' EXIT
# Keep the same exact exclusion as Git archive, including in sparse checkouts.
# Any other missing tracked file still makes tar fail.
git ls-files -z -- ':(top,exclude,literal)docs/phase1/s3-documents.md' | tar --null -T - -cf - | tar -xf - -C "$suite"
ln -s "$PWD/node_modules" "$suite/node_modules"
# CI builds immediately before testing. Always build from current sources locally.
if [[ -n "${CI:-}" && -f .next/BUILD_ID ]]; then
  cp -R .next "$suite/.next"
fi
cd "$suite"
# Keep the same CI/local profile without inheriting mail, database or cloud configuration.
env -i PATH="$PATH" HOME="$HOME" CI="${CI:-}" TMPDIR="${TMPDIR:-/tmp}" \
  NEXT_TELEMETRY_DISABLED=1 STORAGE_BACKEND=local PORTAL_E2E_LOCAL_BUILD=1 \
  bash -ec 'if [[ ! -f .next/BUILD_ID ]]; then npm run build; fi; npm run test:e2e'
