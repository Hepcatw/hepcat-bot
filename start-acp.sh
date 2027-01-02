#!/bin/bash
set -e
export HOME=/root
export TMPDIR=/tmp
export TZ=Asia/Shanghai
export LANG=C.UTF-8
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# export HTTP_PROXY="http://127.0.0.1:10808"
# export HTTPS_PROXY="http://127.0.0.1:10808"
# export ALL_PROXY="http://127.0.0.1:10808"
export NO_PROXY="127.0.0.1,localhost,::1"
export HEPCAT_BACKEND=acp
export HEPCAT_AGY_BIN=/usr/local/bin/agy
export HEPCAT_DATA_DIR="${HEPCAT_DATA_DIR:-/root/.hepcat-bot/data}"
export HEPCAT_ACP_ADD_DIRS="${HEPCAT_ACP_ADD_DIRS:-/}"
mkdir -p "$HEPCAT_DATA_DIR"
exec node --disable-warning=ExperimentalWarning /opt/hepcat-bot/sidecars/gateway/gateway.mjs
