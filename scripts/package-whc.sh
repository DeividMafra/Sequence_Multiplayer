#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
for file in app.js dist/server/server/server.js dist/public/index.html \
  identity/host.cjs identity/identity-app-rp.js identity/identity-app-host.js \
  identity/identity-app-store.js identity/identity-http.js \
  identity/identity-app-client.js identity/2026-2027-identity-app.sql; do
  test -s "$file"
done
# Passenger serves the Express app, with static files behind its SSO gate.
# Install the pinned Linux runtime dependencies before building the archive.
npm ci --omit=dev
tar -czf sequence.tgz app.js dist identity package.json package-lock.json node_modules
