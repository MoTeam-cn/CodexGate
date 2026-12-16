@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not defined PORT set PORT=8787
if not defined HOST set HOST=127.0.0.1
rem 手机/局域网访问面板时改成 set HOST=0.0.0.0（仅限可信内网）
if not defined PUBLIC_URL set PUBLIC_URL=http://127.0.0.1:%PORT%
rem 首次打开网页会要求设置面板口令；ADMIN_TOKEN 只在自动化/CI 里设
if not defined DATA_DIR set DATA_DIR=%~dp0data
if not defined IP_CHECK set IP_CHECK=warn
echo [CodexGate] port=%PORT% data=%DATA_DIR%
node server/index.ts
