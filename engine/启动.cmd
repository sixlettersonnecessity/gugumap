@echo off
setlocal
cd /d "%~dp0"
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18+ is required. Install Node.js or add node to PATH.
  pause
  exit /b 1
)
echo Starting Geo Climate Studio 2-in-1 at http://127.0.0.1:8765/ ...
start "" "http://127.0.0.1:8765/"
"%NODE%" server.js --port 8765 --engine 140
endlocal
