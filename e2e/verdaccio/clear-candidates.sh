#!/bin/sh
set -eu

storage="$1"
find "$storage" -mindepth 1 -maxdepth 1 -type d -name '@kb-labs%2f*' -exec rm -rf {} +
# Only these unscoped first-party fixtures are packed from e2e/scripts/pack-extras.json.
find "$storage" -mindepth 1 -maxdepth 1 -type d \( \
  -name 'journey-npm-only-fixture' -o -name 'fixture-compat' \
\) -exec rm -rf {} +
