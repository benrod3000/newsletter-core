#!/usr/bin/env bash
set -euo pipefail
if [ "${VERCEL_ENV:-}" = "production" ]; then
  npm run typecheck
  npm run lint:ci
  npm test
fi
npm run build
