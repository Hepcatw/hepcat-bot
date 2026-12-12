#!/usr/bin/env bash
set -euo pipefail

echo "=== Hepcat Bot Mobile Installer (Linux / Android Root Debian chroot) ==="

NODE_VER="$(node -v 2>/dev/null || true)"
if [ -z "$NODE_VER" ]; then
  echo "[ERROR] Node.js >= 22.5 is required (for built-in node:sqlite)." >&2
  exit 1
fi
echo "[OK] Node.js: $NODE_VER"

if ! command -v agy >/dev/null 2>&1; then
  echo "[INFO] Installing official Antigravity CLI (agy)..."
  curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin
  ln -sf /usr/local/bin/agy /usr/local/bin/antigravity || true
fi
echo "[OK] agy version: $(agy --version)"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
chmod +x "$SCRIPT_DIR/start-acp.sh" "$SCRIPT_DIR/start-panel.sh"

echo ""
echo "Next steps:"
echo "  1. Sign in to Google (set HTTP_PROXY/HTTPS_PROXY first if needed):"
echo "       agy login"
echo "  2. Start the mobile Web UI (http://127.0.0.1:8091):"
echo "       $SCRIPT_DIR/start-panel.sh &"
echo "  3. Start the Hepcat Bot ACP gateway:"
echo "       $SCRIPT_DIR/start-acp.sh"
