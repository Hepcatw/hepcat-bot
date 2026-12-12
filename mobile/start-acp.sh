#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

export HOME="${HOME:-/root}"
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
export HEPCAT_BACKEND="acp"
export HEPCAT_AGY_BIN="${HEPCAT_AGY_BIN:-/usr/local/bin/agy}"
export HEPCAT_DATA_DIR="${HEPCAT_DATA_DIR:-$HOME/.hepcat-bot/data}"

# Optional local proxy (e.g. v2rayNG / Clash on phone)
if [ -n "${HEPCAT_PROXY:-}" ]; then
  export HTTP_PROXY="$HEPCAT_PROXY"
  export HTTPS_PROXY="$HEPCAT_PROXY"
  export ALL_PROXY="$HEPCAT_PROXY"
  export NO_PROXY="127.0.0.1,localhost,::1"
fi

mkdir -p "$HEPCAT_DATA_DIR"
exec node "$APP_ROOT/sidecars/gateway/gateway.mjs"
