#!/usr/bin/env bash
set -euo pipefail
if [ "${VERCEL_ENV:-}" = "production" ]; then
  npm run typecheck
  npm run lint:ci
  # Never allow unit tests to inherit production provider/database credentials.
  env -i PATH="$PATH" HOME="$HOME" CI=true NODE_ENV=test npm test
fi
npm run build
