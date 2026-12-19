# Compiles the native Windows UI Automation helper.
# Requires .NET Framework 4.x (csc.exe and WPF UI Automation assemblies are
# present on standard Windows 10/11 installations).
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wpf = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\WPF'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
$source = Join-Path $PSScriptRoot 'Program.cs'
$output = Join-Path $PSScriptRoot 'TampermonkeyUpdateHelper.exe'
& $csc /nologo /target:exe /platform:anycpu /codepage:65001 "/out:$output" `
  "/r:$wpf\UIAutomationClient.dll" "/r:$wpf\UIAutomationTypes.dll" "/r:$wpf\WindowsBase.dll" `
  /r:System.Web.Extensions.dll $source
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
Write-Host "Built $output"
