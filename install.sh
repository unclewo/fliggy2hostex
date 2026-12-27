#!/usr/bin/env bash
# Fliggy2Hostex 一键安装入口（macOS / Linux）
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js。请先安装 Node.js 18 或更高版本：https://nodejs.org"
  exit 1
fi
exec node setup.mjs "$@"
