#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  LOCAL_NODE="$(ls -d "$ROOT"/.tools/node-v*-darwin-* 2>/dev/null | head -1 || true)"
  if [[ -n "${LOCAL_NODE}" && -x "${LOCAL_NODE}/bin/node" ]]; then
    export PATH="${LOCAL_NODE}/bin:$PATH"
  else
    echo "未找到 Node.js。请先安装 Node 20+，或保留 .tools 下的本地 Node。" >&2
    exit 1
  fi
fi

if [[ ! -d node_modules ]]; then
  npm install
fi

exec npm run chat -- "$@"
