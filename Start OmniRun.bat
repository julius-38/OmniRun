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
set "LLAMA_SERVER_BIN=C:\Users\PC\.unsloth\llama.cpp\build\bin\Release\llama-server.exe"
set "OLLAMA_MODELS=D:\PC\.ollama\models"
set "PORT=3000"
set "NODE_ENV=production"

rem --- Local only, no login required (loopback access, single user) ---
set "OMNIRUN_REQUIRE_AUTH=false"

rem --- GPU training: use the Veta Art Xius env (torch 2.14 + CUDA on the RTX 4070 Ti) ---
set "OMNIRUN_PYTHON_BIN=D:\Veta Art Xius\gguf-env\Scripts\python.exe"

rem --- All OmniRun data (downloads, trained models, merges, datasets) on the big D: drive ---
set "OMNIRUN_DATA_DIR=D:\OmniRun Data"

echo [OmniRun v4] Starting on http://localhost:3000  (all local - no API, free)
echo [OmniRun v4] Models dir: %OLLAMA_MODELS%
echo [OmniRun v4] Train GPU python: %OMNIRUN_PYTHON_BIN%
echo.
npx tsx server.ts
pause
