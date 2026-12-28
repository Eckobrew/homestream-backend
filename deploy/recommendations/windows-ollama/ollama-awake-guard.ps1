param(
  [string]$OllamaUrl = 'http://127.0.0.1:11434',
  [int]$PollSeconds = 15
)

$ErrorActionPreference = 'SilentlyContinue'
$BaseUrl = $OllamaUrl.TrimEnd('/')
if ($PollSeconds -lt 5) { $PollSeconds = 5 }

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class HomeStreamPower {
    public const uint ES_CONTINUOUS = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
"@

$holding = $false

while ($true) {
  $hasLoadedModels = $false
  try {
    $resp = Invoke-RestMethod -Uri "$BaseUrl/api/ps" -Method Get -TimeoutSec 3
    if ($resp -and $resp.models -and $resp.models.Count -gt 0) {
      $hasLoadedModels = $true
    }
  } catch {
    $hasLoadedModels = $false
  }

  if ($hasLoadedModels) {
    [void][HomeStreamPower]::SetThreadExecutionState(
      [HomeStreamPower]::ES_CONTINUOUS -bor [HomeStreamPower]::ES_SYSTEM_REQUIRED
    )
    $holding = $true
  } elseif ($holding) {
    [void][HomeStreamPower]::SetThreadExecutionState([HomeStreamPower]::ES_CONTINUOUS)
    $holding = $false
  }

  Start-Sleep -Seconds $PollSeconds
}
