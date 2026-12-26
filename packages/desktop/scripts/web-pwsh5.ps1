# Workaround for PowerShell 5.1 quoting issues with --config arguments
# This script sets environment variables instead of using --config

$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

# Set release profile optimizations via environment variables
$env:CARGO_PROFILE_RELEASE_OPT_LEVEL = "z"
$env:CARGO_PROFILE_RELEASE_LTO = "fat"
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = "1"
$env:CARGO_PROFILE_RELEASE_DEBUG = "0"
$env:CARGO_PROFILE_RELEASE_STRIP = "debuginfo"
$env:CARGO_PROFILE_RELEASE_INCREMENTAL = "false"

# Build without --config arguments
cargo build -p opencode-web --lib --target wasm32-unknown-unknown --release

if ($LASTEXITCODE -ne 0) {
  Write-Error "cargo build failed with exit code $LASTEXITCODE"
  exit $LASTEXITCODE
}

Write-Host "Web build completed successfully"
