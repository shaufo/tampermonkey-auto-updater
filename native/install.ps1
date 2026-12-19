# Registers the native messaging host for Chrome and Edge (current user only).
# Run this once after loading the extension. No administrator rights are needed.
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'TampermonkeyUpdateHelper.exe'
if (-not (Test-Path $exe)) {
  & (Join-Path $PSScriptRoot 'build.ps1')
}
if (-not (Test-Path $exe)) { throw "Native helper not found at $exe" }

$hostName = 'com.tampermonkey.update_helper'
$extensionId = 'ojnacnocjjmeemgplombajppolkkhmei'
$dataDir = Join-Path $env:LOCALAPPDATA 'TampermonkeyUpdateHelper'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$manifestPath = Join-Path $dataDir "$hostName.json"

$manifest = [ordered]@{
  name = $hostName
  description = 'Tampermonkey Update Helper (UI Automation)'
  path = $exe
  type = 'stdio'
  allowed_origins = @("chrome-extension://$extensionId/")
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -Path $manifestPath -Encoding UTF8

$browserKeys = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
)
foreach ($registryKey in $browserKeys) {
  New-Item -Path $registryKey -Force | Out-Null
  Set-Item -Path $registryKey -Value $manifestPath
  Write-Host "Registered $registryKey"
}
Write-Host "Registered native messaging host '$hostName'"
Write-Host "Manifest: $manifestPath"
Write-Host "Helper:   $exe"
Write-Host "Chrome will launch the helper automatically when the extension requests it."
