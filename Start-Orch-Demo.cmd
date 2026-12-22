@echo off
rem Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
setlocal
set npm_config_update_notifier=false
set DO_NOT_TRACK=1
cd /d "%~dp0"
if not exist node_modules\.bin\tsc.cmd (
  call npm.cmd ci
  if errorlevel 1 goto failed
)
call npm.cmd run build
if errorlevel 1 goto failed
set ORCH_DEMO_PORT=5182
node scripts/local-demo.mjs --open
if errorlevel 1 goto failed
exit /b 0
:failed
echo The demo did not start. Review the message above.
pause
exit /b 1
