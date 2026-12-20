@echo off
setlocal
title OmniRun Launcher
cd /d "D:\omnirun-v4"

rem --- If OmniRun is already running, just open it ---
curl -s -o nul http://localhost:3000/ 2>nul && goto open

echo OmniRun is not running. Starting the server (this window can be closed)...
start "OmniRun v4 Server" cmd /c call "D:\omnirun-v4\Start OmniRun.bat"

rem --- Wait for the server to come up ---
set /a tries=0
:wait
timeout /t 3 /nobreak >nul
curl -s -o nul http://localhost:3000/ 2>nul && goto open
set /a tries+=1
if %tries% lss 40 goto wait

echo.
echo Server did not come up in time. Check the OmniRun v4 Server window for errors.
pause
exit /b 1

:open
start "" "http://localhost:3000/"
endlocal
