@echo off
setlocal
cd /d "%~dp0"
for /f "usebackq delims=" %%D in (`powershell.exe -NoProfile -Command "(Get-AppxPackage OpenAI.Codex).InstallLocation"`) do set "PATH=%%D\app\resources;%PATH%"
set "PORT=3000"
node server.js --local
if errorlevel 1 pause
