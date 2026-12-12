#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

export HOME="${HOME:-/root}"
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
export HEPCAT_DATA_DIR="${HEPCAT_DATA_DIR:-$HOME/.hepcat-bot/data}"
export HEPCAT_WEB_HOST="${HEPCAT_WEB_HOST:-127.0.0.1}"
export HEPCAT_WEB_PORT="${HEPCAT_WEB_PORT:-8091}"

mkdir -p "$HEPCAT_DATA_DIR"
exec node "$APP_ROOT/app/web-panel.mjs"
