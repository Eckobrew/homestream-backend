#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Configures a Windows GPU PC as an on-demand Ollama host for HomeStream.

.DESCRIPTION
  1. Sets machine-level Ollama environment variables (binds LAN port, caps loaded VRAM models).
  2. Adds a scoped Windows Firewall rule allowing TCP access only from HomeStreamServerIp.
  3. Installs and starts the hidden HomeStreamOllamaAwakeGuard SYSTEM scheduled task so
     Windows stays awake while any model is loaded in Ollama VRAM and sleeps cleanly when idle.
  4. Sets Windows AC standby sleep timeout (default 20 minutes).
  5. Pulls the configured Ollama models if `ollama` is already installed and running.
  6. Prints active network adapter MAC addresses for Wake-on-LAN configuration.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$HomeStreamServerIp,
  [int]$Port = 11434,
  [int]$IdleSleepMinutes = 20,
  [int]$MaxLoadedModels = 1,
  [string[]]$Models = @('qwen2.5:7b', 'nomic-embed-text', 'qwen2.5vl:3b'),
  [string]$InstallDir = 'C:\ProgramData\HomeStreamOllama'
)

$ErrorActionPreference = 'Stop'

Write-Host "[1/6] Setting machine-level Ollama environment variables..."
[Environment]::SetEnvironmentVariable('OLLAMA_HOST', "0.0.0.0:$Port", 'Machine')
[Environment]::SetEnvironmentVariable('OLLAMA_MAX_LOADED_MODELS', "$MaxLoadedModels", 'Machine')
[Environment]::SetEnvironmentVariable('OLLAMA_FLASH_ATTENTION', '1', 'Machine')

Write-Host "[2/6] Configuring scoped Windows Firewall rule for $HomeStreamServerIp on TCP/$Port..."
$ruleName = 'HomeStream Ollama LAN'
Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule `
  -DisplayName $ruleName `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort $Port `
  -RemoteAddress $HomeStreamServerIp `
  -Profile Private,Domain | Out-Null

Write-Host "[3/6] Installing HomeStreamOllamaAwakeGuard scheduled task..."
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$scriptSource = Join-Path $PSScriptRoot 'ollama-awake-guard.ps1'
$scriptDest = Join-Path $InstallDir 'ollama-awake-guard.ps1'
if (-not (Test-Path $scriptSource)) {
  throw "Could not find $scriptSource alongside install-ollama-host.ps1"
}
Copy-Item -Force -Path $scriptSource -Destination $scriptDest

$taskName = 'HomeStreamOllamaAwakeGuard'
$action = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptDest`" -OllamaUrl `"http://127.0.0.1:$Port`" -PollSeconds 15"
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Force | Out-Null

Start-ScheduledTask -TaskName $taskName

Write-Host "[4/6] Setting AC standby sleep timeout to $IdleSleepMinutes minutes..."
powercfg /change standby-timeout-ac $IdleSleepMinutes

Write-Host "[5/6] Pulling Ollama models (if Ollama is installed)..."
$ollamaCmd = Get-Command ollama -ErrorAction SilentlyContinue
if ($null -ne $ollamaCmd) {
  Write-Host "Note: Restart Ollama once so the new machine-level OLLAMA_HOST setting takes effect."
  foreach ($model in $Models) {
    if ([string]::IsNullOrWhiteSpace($model)) { continue }
    Write-Host "  Pulling $model..."
    try {
      & $ollamaCmd.Source pull $model
    } catch {
      Write-Warning "Failed to pull $model (is Ollama running?). Run 'ollama pull $model' after starting Ollama."
    }
  }
} else {
  Write-Warning "Ollama not found on PATH. Install from https://ollama.com, restart it, then run:"
  foreach ($model in $Models) {
    Write-Host "  ollama pull $model"
  }
}

Write-Host "[6/6] Active network adapters (use the LAN adapter MAC for RECOMMENDER_LLM_WOL_MAC):"
Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | Format-Table Name, InterfaceDescription, MacAddress, LinkSpeed -AutoSize

Write-Host ""
Write-Host "Manual steps remaining:"
Write-Host "  1. Enable 'Wake on PCI-E / LAN' (ErP Off) in your motherboard BIOS."
Write-Host "  2. In Device Manager -> Network Adapter -> Properties -> Advanced:"
Write-Host "       - Enable  'Wake on Magic Packet'"
Write-Host "       - Disable 'Wake on pattern match' (prevents random LAN wakeups)"
Write-Host "  3. Restart Ollama (or reboot) so OLLAMA_HOST=0.0.0.0:$Port is active."
Write-Host "  4. Copy deploy/recommendations/ai-recommender.env.example settings into your HomeStream backend env."
