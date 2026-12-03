#!/usr/bin/env bash
# Fails if a package has a *.test.ts outside test/unit, test/integration or
# test/e2e, where no test script would pick it up.
set -euo pipefail
cd "$(dirname "$0")/.."

stray=$(find packages/*/test -name '*.test.ts' \
  -not -path '*/node_modules/*' \
  -not -path 'packages/*/test/unit/*' \
  -not -path 'packages/*/test/integration/*' \
  -not -path 'packages/*/test/e2e/*' 2>/dev/null || true)

if [ -n "$stray" ]; then
  echo "Test files outside test/unit, test/integration or test/e2e (they would not run):"
  echo "$stray"
  exit 1
fi
