@echo off
title Hunt KDA Overlay
cd /d "%~dp0"
set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"
set "NODEDIR=%ProgramFiles%\nodejs"

if exist "%ELECTRON%" goto run

rem ---- first run: make sure Node.js is there ----
where npm >nul 2>nul
if not errorlevel 1 goto haveNode
rem installed but this window can't see it yet (e.g. just installed): use it directly
if exist "%NODEDIR%\npm.cmd" goto addNodePath

echo.
echo  This overlay needs Node.js (free, from nodejs.org) to install its parts.
echo.
where winget >nul 2>nul
if errorlevel 1 goto manualNode
choice /c YN /m " Install Node.js now"
if errorlevel 2 goto manualNode

echo.
echo  Installing Node.js. Windows may ask for permission: click Yes.
echo.
winget install -e --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements
if exist "%NODEDIR%\npm.cmd" goto addNodePath
echo.
echo  Node.js didn't finish installing.
goto manualNode

:addNodePath
set "PATH=%NODEDIR%;%PATH%"

:haveNode
rem ---- install Electron ----
echo.
echo  First run: installing Electron. This takes a minute or two...
echo.
call npm install --no-audit --no-fund
rem newer Electron versions fetch the app itself on first use, so fetch it now
if not exist "%ELECTRON%" if exist node_modules\electron\install.js (
  echo  Downloading the Electron app...
  node node_modules\electron\install.js
)
if not exist "%ELECTRON%" (
  echo.
  echo  The install didn't finish. Check your internet connection and try again.
  echo  If it keeps failing, delete the node_modules folder and run this again.
  echo.
  pause
  exit /b 1
)
echo.
echo  Installed. Starting the overlay. Look for the board icon by the clock.

:run
start "" "%ELECTRON%" .
exit /b 0

:manualNode
echo.
echo  To install Node.js yourself:
echo   1. Download the LTS version from https://nodejs.org and install it.
echo   2. Then double-click Start Overlay.bat again.
echo.
pause
exit /b 1
