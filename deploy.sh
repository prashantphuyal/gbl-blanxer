#!/usr/bin/env bash
# Push this folder to the server and restart the API. Run from your Mac:  ./deploy.sh
# The server keeps its own .env and tenants.json (portal credentials + API keys); this script never overwrites them.
set -euo pipefail
KEY=/Users/prashant/Documents/Astro/svm/ssh-key-2025-04-16.key
HOSTREF=ubuntu@129.154.246.87
DEST=/home/ubuntu/gbl-api
cd "$(dirname "$0")"
rsync -az --delete -e "ssh -i $KEY" \
  --exclude .env --exclude tenants.json --exclude .session.json --exclude '.session.*.json' --exclude '*.results.csv' --exclude node_modules --exclude .git \
  ./ "$HOSTREF:$DEST/"
ssh -i "$KEY" "$HOSTREF" "cd $DEST && (pm2 restart gbl-api --update-env 2>/dev/null || pm2 start ecosystem.config.cjs) && pm2 save >/dev/null && sleep 1 && curl -s localhost:4110/health"
echo
