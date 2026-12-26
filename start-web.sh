#!/usr/bin/env bash
# Subtitle Editor web UI one-click start (macOS / Linux).
# Requires Node.js + pnpm. ffmpeg (system PATH) is only needed for the
# transcode fallback when the browser cannot play a file's codec.
set -euo pipefail
cd "$(dirname "$0")/web"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "[ERROR] pnpm not found. Install Node.js, then run: npm install -g pnpm" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing web dependencies (first run only)..."
  pnpm install
fi

echo "Starting Subtitle Editor at http://127.0.0.1:5176/"
echo "Press Ctrl+C to stop."
exec pnpm dev
