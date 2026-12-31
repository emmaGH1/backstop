#!/usr/bin/env bash
set -euo pipefail

# Deploy Backstop on Fly.io Sprites.
# Usage:
#   bash scripts/deploy.sh                # deploys backstop-ctrl (preserves data/backstop.db)
#   bash scripts/deploy.sh --with-drill   # deploys backstop-drill, creates checkpoint, then deploys backstop-ctrl
# Reads secrets from gitignored .env.deploy (never committed).

export PATH="$HOME/.fly/bin:$PATH"
ORG="${FLY_ORG:-personal}"
DRILL_SPRITE="${DRILL_SPRITE:-backstop-drill}"
CTRL_SPRITE="${CTRL_SPRITE:-backstop-ctrl}"
DRILL_URL="${BACKSTOP_DRILL_URL:-https://backstop-drill-b6zs2.sprites.app}"
CTRL_URL="${BACKSTOP_CTRL_URL:-https://backstop-ctrl-b6zs2.sprites.app}"
WITH_DRILL=0

if [ "${1:-}" = "--with-drill" ]; then
  WITH_DRILL=1
fi

if [ ! -f .env.deploy ]; then
  echo "Missing .env.deploy — create BACKSTOP_DRILL_KEY, BACKSTOP_DRILL_CHECKPOINT, and BACKSTOP_OWNER_PASSWORD first."
  exit 1
fi

set -a
source .env.deploy
set +a

if [ "$WITH_DRILL" -eq 1 ]; then
  echo "==> Packaging drill/ for ${DRILL_SPRITE}"
  COPYFILE_DISABLE=1 tar -czf /tmp/backstop-drill.tar.gz drill/__init__.py drill/protocol.py drill/worker.py
  fly sprites file push -o "$ORG" /tmp/backstop-drill.tar.gz "${DRILL_SPRITE}:/tmp/backstop-drill.tar.gz"
  rm -f /tmp/backstop-drill.tar.gz

  fly sprites exec -o "$ORG" -s "$DRILL_SPRITE" -- bash -c "
    set -e
    mkdir -p /home/sprite/backstop
    tar -xzf /tmp/backstop-drill.tar.gz -C /home/sprite/backstop
    rm -f /tmp/backstop-drill.tar.gz
    find /home/sprite/backstop -name '._*' -delete
    printf 'BACKSTOP_DRILL_KEY=%s\n' '$BACKSTOP_DRILL_KEY' > /home/sprite/backstop/drill.env
    chmod 600 /home/sprite/backstop/drill.env
    /.sprite/bin/sprite-env services delete drill 2>/dev/null || true
  "
  fly sprites exec -o "$ORG" -s "$DRILL_SPRITE" -- \
    /.sprite/bin/sprite-env services create drill \
    --cmd /usr/bin/python3 \
    --args -m,drill.worker,--host,0.0.0.0,--port,8080,--env-file,/home/sprite/backstop/drill.env \
    --dir /home/sprite/backstop \
    --http-port 8080 \
    --no-stream
  fly sprites config update -o "$ORG" "$DRILL_SPRITE" --url-auth public
  sleep 3
  echo "==> Creating clean baseline checkpoint on ${DRILL_SPRITE}"
  CP_OUT=$(fly sprites checkpoint create -o "$ORG" -s "$DRILL_SPRITE" --comment "drill-worker-baseline" 2>&1)
  echo "$CP_OUT"
  BACKSTOP_DRILL_CHECKPOINT=$(echo "$CP_OUT" | grep -oE 'v[0-9]+' | head -n 1)
  printf 'BACKSTOP_DRILL_KEY=%s\nBACKSTOP_DRILL_CHECKPOINT=%s\nBACKSTOP_OWNER_PASSWORD=%s\n' \
    "$BACKSTOP_DRILL_KEY" "$BACKSTOP_DRILL_CHECKPOINT" "$BACKSTOP_OWNER_PASSWORD" > .env.deploy
  chmod 600 .env.deploy
fi

echo "==> Packaging ctrl/ + drill/protocol.py + samples/make_samples.py + assets/{favicon.ico,icon.svg}"
COPYFILE_DISABLE=1 tar -czf /tmp/backstop-ctrl.tar.gz ctrl drill/__init__.py drill/protocol.py samples/make_samples.py assets/favicon.ico assets/icon.svg
fly sprites file push -o "$ORG" /tmp/backstop-ctrl.tar.gz "${CTRL_SPRITE}:/tmp/backstop-ctrl.tar.gz"
rm -f /tmp/backstop-ctrl.tar.gz

echo "==> Deploying web service on ${CTRL_SPRITE} (preserving data/backstop.db)"
fly sprites exec -o "$ORG" -s "$CTRL_SPRITE" -- bash -c "
  set -e
  mkdir -p /home/sprite/backstop/data /home/sprite/backstop/samples/out
  tar -xzf /tmp/backstop-ctrl.tar.gz -C /home/sprite/backstop
  rm -f /tmp/backstop-ctrl.tar.gz
  find /home/sprite/backstop -name '._*' -delete
  printf 'BACKSTOP_DRILL_URL=%s\nBACKSTOP_DRILL_KEY=%s\nBACKSTOP_DRILL_CHECKPOINT=%s\nBACKSTOP_OWNER_PASSWORD=%s\nBACKSTOP_LLM_MODEL=muse-ember-1.1\nBACKSTOP_PINECONE_INDEX=backstop-baselines\n' \
    '$DRILL_URL' '$BACKSTOP_DRILL_KEY' '$BACKSTOP_DRILL_CHECKPOINT' '$BACKSTOP_OWNER_PASSWORD' \
    > /home/sprite/backstop/ctrl.env
  chmod 600 /home/sprite/backstop/ctrl.env
  /.sprite/bin/sprite-env services delete http 2>/dev/null || true
"

fly sprites exec -o "$ORG" -s "$CTRL_SPRITE" -- \
  /.sprite/bin/sprite-env services create http \
  --cmd /usr/bin/python3 \
  --args -m,ctrl.web,--host,0.0.0.0,--port,8080,--env-file,/home/sprite/backstop/ctrl.env \
  --dir /home/sprite/backstop \
  --http-port 8080 \
  --no-stream

fly sprites config update -o "$ORG" "$CTRL_SPRITE" --url-auth public
sleep 3
echo "==> Verifying ${CTRL_URL}/api/status"
curl -sS -w "\nHTTP=%{http_code}\n" "${CTRL_URL}/api/status"
