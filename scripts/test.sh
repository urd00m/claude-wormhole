#!/usr/bin/env bash
# Run every verification script in src/**/*.test.ts. Stubbed env vars satisfy
# zod schema; no real Slack/Anthropic credentials needed.
set -euo pipefail
cd "$(dirname "$0")/.."

# Discover actual test files so new suites cannot be omitted and stale entries
# cannot point to tests that are not present in this checkout.
mapfile -t TESTS < <(node --input-type=module -e '
  import fs from "node:fs";
  console.log(fs.readdirSync("src", { recursive: true })
    .filter((p) => p.endsWith(".test.ts")).sort()
    .map((p) => "src/" + p).join("\n"));
')

for t in "${TESTS[@]}"; do
  # Each suite gets fresh data, sessions, registry and provider homes before any
  # application module loads. Child restart fixtures inherit that same sandbox.
  env -u WORMHOLE_TEST_ROOT node --import ./scripts/test-env.mjs --import tsx "$t"
done
