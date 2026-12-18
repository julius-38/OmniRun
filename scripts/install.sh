#!/usr/bin/env bash
set -euo pipefail

# OmniRun Installer for macOS and Linux
# Usage: bash scripts/install.sh

MIN_NODE_MAJOR=20
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> OmniRun Installer (${OSTYPE:-unix})"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js ${MIN_NODE_MAJOR}+ is required. Install from https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt "${MIN_NODE_MAJOR}" ]; then
  echo "Error: Node.js v${NODE_MAJOR} detected; Node.js ${MIN_NODE_MAJOR}+ is required." >&2
  exit 1
fi

echo "==> Node.js $(node -v) detected"

if command -v llama-server >/dev/null 2>&1; then
  echo "==> llama-server detected: $(command -v llama-server)"
else
  echo "==> llama-server not found on PATH (OmniRun will run in Cloud Sandbox mode until llama.cpp is installed)"
fi

cd "${APP_DIR}"
echo "==> Installing dependencies..."
if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi

echo "==> Building production bundle..."
npm run build

mkdir -p "${HOME}/.omnirun/models" "${HOME}/.omnirun/backups" "${HOME}/.omnirun/crashes"
chmod 700 "${HOME}/.omnirun"

cat <<EOF

OmniRun installation complete!
Start locally (bound safely to 127.0.0.1:3000):
  cd "${APP_DIR}" && npm start

Optional systemd service unit example (/etc/systemd/system/omnirun.service):
  [Unit]
  Description=OmniRun Local AI Control Plane
  After=network-online.target

  [Service]
  WorkingDirectory=${APP_DIR}
  ExecStart=$(command -v npm) start
  Restart=on-failure
  TimeoutStopSec=20
  Environment=NODE_ENV=production
  Environment=OMNIRUN_LOG_FORMAT=json

  [Install]
  WantedBy=multi-user.target
EOF
