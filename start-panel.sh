#!/bin/bash
set -e
export HOME=/root
export TMPDIR=/tmp
export TZ=Asia/Shanghai
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export HEPCAT_DATA_DIR="${HEPCAT_DATA_DIR:-/root/.hepcat-bot/data}"
export HEPCAT_WEB_HOST="${HEPCAT_WEB_HOST:-0.0.0.0}"
export HEPCAT_WEB_PORT="${HEPCAT_WEB_PORT:-8091}"
mkdir -p "$HEPCAT_DATA_DIR"
TOKEN_FILE="$HEPCAT_DATA_DIR/web-panel.token"
if [ -z "${HEPCAT_WEB_TOKEN:-}" ] && [ -f "$TOKEN_FILE" ]; then
  HEPCAT_WEB_TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
  export HEPCAT_WEB_TOKEN
fi
exec node /opt/hepcat-bot/app/web-panel.mjs
