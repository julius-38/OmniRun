@echo off
title OmniRun v4 (Agent Build + Train + Ops) - Local AI Control Plane
cd /d "%~dp0"

rem --- Self-heal: rebuild if the production build is missing (e.g. after a dev run) ---
if not exist ".next\BUILD_ID" (
  echo [OmniRun v4] Production build missing - rebuilding, please wait...
  call npm run build
  if not exist ".next\BUILD_ID" (
    echo [OmniRun v4] BUILD FAILED - see messages above.
    pause
    exit /b 1
  )
)

rem --- All-local runtime config (no cloud API, no paid API) ---
set "GEMINI_API_KEY="
set "PORT=3000"
set "NODE_ENV=production"

rem --- Local only, no login required (loopback access, single user) ---
set "OMNIRUN_REQUIRE_AUTH=false"

rem --- PORTABLE SETUP: only set paths that exist on THIS machine ---
rem Everything below is optional; OmniRun auto-detects defaults when unset.

rem llama-server: only set if the local build exists (llama-server on PATH is found automatically)
if exist "%USERPROFILE%\.unsloth\llama.cpp\build\bin\Release\llama-server.exe" (
  set "LLAMA_SERVER_BIN=%USERPROFILE%\.unsloth\llama.cpp\build\bin\Release\llama-server.exe"
)

rem Ollama models: only set if the custom D: location exists (default ~/.ollama/models is auto-detected)
if exist "D:\PC\.ollama\models" set "OLLAMA_MODELS=D:\PC\.ollama\models"

rem GPU training python env (optional - training features skip gracefully if missing)
if exist "D:\Veta Art Xius\gguf-env\Scripts\python.exe" (
  set "OMNIRUN_PYTHON_BIN=D:\Veta Art Xius\gguf-env\Scripts\python.exe"
)

rem Data dir (downloads, trained models, datasets) - default is used when absent
if exist "D:\OmniRun Data" set "OMNIRUN_DATA_DIR=D:\OmniRun Data"

echo [OmniRun v4] Starting on http://localhost:3000  (all local - no API, free)
echo [OmniRun v4] Models dir: %OLLAMA_MODELS%
echo [OmniRun v4] Train GPU python: %OMNIRUN_PYTHON_BIN%
echo.
npx tsx server.ts
pause
