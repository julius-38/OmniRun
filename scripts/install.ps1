#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Write-Host "==> OmniRun Windows Installer" -ForegroundColor Cyan

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Error "Node.js 20+ is required. Install from https://nodejs.org/"
    exit 1
}

$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 20) {
    Write-Error "Node.js v$nodeMajor detected; Node.js 20+ is required."
    exit 1
}

Write-Host "==> Node.js $(node -v) detected"

$llamaCmd = Get-Command llama-server.exe -ErrorAction SilentlyContinue
if ($llamaCmd) {
    Write-Host "==> llama-server.exe detected: $($llamaCmd.Source)" -ForegroundColor Green
} else {
    Write-Host "==> llama-server.exe not on PATH (Cloud Sandbox mode until llama.cpp is installed)" -ForegroundColor Yellow
}

$appDir = Split-Path -Parent $PSScriptRoot
Push-Location $appDir
try {
    Write-Host "==> Installing dependencies..."
    if (Test-Path "package-lock.json") {
        npm ci
    } else {
        npm install
    }

    Write-Host "==> Building production bundle..."
    npm run build

    $omnirunHome = Join-Path $env:USERPROFILE ".omnirun"
    New-Item -ItemType Directory -Force -Path (Join-Path $omnirunHome "models") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $omnirunHome "backups") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $omnirunHome "crashes") | Out-Null

    Write-Host ""
    Write-Host "OmniRun installation complete!" -ForegroundColor Green
    Write-Host "Start locally (bound safely to 127.0.0.1:3000):"
    Write-Host "  cd `"$appDir`"; npm start"
} finally {
    Pop-Location
}
