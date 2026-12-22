#!/usr/bin/env bash
# The action's one step: `houston deploy` from the inputs (environment variables, see action.yml).
set -uo pipefail

# cli/package.json's version (cli/src/commands/deploy.test.ts checks it)
CLI_VERSION=0.4.0

args=("--service=$INPUT_SERVICE")
case "$INPUT_STATUS" in
  success | succeeded) args+=(--status=succeeded) ;;
  failure | failed) args+=(--status=failed) ;;
  started) args+=(--started) ;;
  cancelled)
    echo 'The job was cancelled: no deploy event sent.'
    exit 0
    ;;
  *)
    echo '::error::houston: status must be success, failure, cancelled, succeeded, failed or started'
    exit 1
    ;;
esac
[ -n "$INPUT_ENVIRONMENT" ] && args+=("--env=$INPUT_ENVIRONMENT")
[ -n "$INPUT_VERSION" ] && args+=("--service-version=$INPUT_VERSION")
while IFS= read -r line; do
  [ -n "${line//[[:space:]]/}" ] && args+=("--attr=$line")
done <<<"$INPUT_ATTRIBUTES"

npx --yes "@rocketflare/houston@$CLI_VERSION" deploy "${args[@]}" && exit 0

if [ "$INPUT_FAIL_ON_ERROR" = true ]; then
  echo '::error::houston: the deploy event was not sent'
  exit 1
fi
echo '::warning::houston: the deploy event was not sent (the deploy itself is unaffected)'
