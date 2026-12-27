@echo off
rem Double-click to start Signal. Keep the window open during market hours.
cd /d "%~dp0"
if not exist node_modules call npm install
set OPEN_BROWSER=1
call npm start
pause
