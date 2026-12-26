@echo off
title Subtitle Editor 5176
rem Subtitle Editor web UI one-click start (Windows).
rem Requires Node.js + pnpm. ffmpeg (system PATH) is only needed for the
rem transcode fallback when the browser cannot play a file's codec.
setlocal
cd /d "%~dp0web"

where pnpm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] pnpm not found. Install Node.js, then run: npm install -g pnpm
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing web dependencies ^(first run only^)...
  call pnpm install
  if errorlevel 1 (
    echo [ERROR] pnpm install failed.
    pause
    exit /b 1
  )
)

echo Starting Subtitle Editor at http://127.0.0.1:5176/
echo Press Ctrl+C to stop.
call pnpm dev
endlocal
