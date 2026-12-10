# Remove XtraDevPilot for one Windows user. The machine policy (if any) is left in place;
# remove it from an elevated session with: xtradevpilot policy apply --remove --machine
$ErrorActionPreference = 'Stop'
npm uninstall -g xtradevpilot
Write-Host 'XtraDevPilot CLI removed. Remove the Chrome policy in your management console to uninstall the extension.'
