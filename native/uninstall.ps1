# Removes the per-user native messaging host registration for Chrome and Edge.
$ErrorActionPreference = 'Stop'
$hostName = 'com.tampermonkey.update_helper'
$browserKeys = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
)
foreach ($registryKey in $browserKeys) {
  if (Test-Path $registryKey) {
    Remove-Item -Path $registryKey -Recurse -Force
    Write-Host "Removed registry key $registryKey"
  }
}
$manifestPath = Join-Path $env:LOCALAPPDATA "TampermonkeyUpdateHelper\$hostName.json"
if (Test-Path $manifestPath) {
  Remove-Item -Path $manifestPath -Force
  Write-Host "Removed $manifestPath"
}
Write-Host "Unregistered native messaging host '$hostName'."
