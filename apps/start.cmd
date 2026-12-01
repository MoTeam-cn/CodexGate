@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not defined PORT set PORT=8787
if not defined HOST set HOST=0.0.0.0
if not defined PUBLIC_URL set PUBLIC_URL=http://127.0.0.1:%PORT%
if not defined ADMIN_TOKEN set ADMIN_TOKEN=cgk-local-dev
if not defined DATA_DIR set DATA_DIR=%~dp0data
if not defined IP_CHECK set IP_CHECK=warn
echo [CodexGate] port=%PORT% data=%DATA_DIR%
node server/index.ts
