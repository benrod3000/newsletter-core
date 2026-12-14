#!/usr/bin/env bash
# Vercel ignored build step executes BEFORE installing dependencies.
# Exit 1 requests a build; production checks run in vercel-build.sh after install.
exit 1
