# XtraDevPilot install for one Windows user (fleet kit, Phase 2 design 6.6 / 6.8 M9).
# Run in the USER's context (Intune: Install behavior = User). Running as SYSTEM would put
# the CLI into the system profile, where the signed-in user cannot see it, so it is refused.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-License C:\path\org.license.json] [-MachinePolicy C:\path\policy.json]
#
# -MachinePolicy needs an elevated session; Chrome itself is configured through policy
# (see ..\README.md), not by this script.
param(
  [string]$License = '',
  [string]$MachinePolicy = ''
)
# Native commands (npm) print warnings on stderr; exit codes are checked explicitly instead.
$ErrorActionPreference = 'Continue'
$Version = '2.12.1'

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.IsSystem) {
  Write-Error 'Run this script in the user context, not as SYSTEM (Intune: Install behavior = User).'
  exit 1
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Error 'Node.js 18 or newer (with npm) is required: https://nodejs.org'
  exit 1
}

npm install -g "xtradevpilot@$Version" --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($License) {
  xtradevpilot license install $License
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if ($MachinePolicy) {
  xtradevpilot policy apply $MachinePolicy --machine
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host ''
Write-Host 'XtraDevPilot is installed. Connect it to your AI client:'
Write-Host '  Claude Code:     claude mcp add xtradevpilot -- xtradevpilot mcp'
Write-Host '  Claude Desktop / Cursor (JSON):'
Write-Host '    { "mcpServers": { "xtradevpilot": { "command": "xtradevpilot", "args": ["mcp"] } } }'
