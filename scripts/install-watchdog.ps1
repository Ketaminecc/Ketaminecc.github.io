# Registers the Ketamine.cc storefront watchdog for boot and logon.
#
# The boot task runs as SYSTEM, so the API and both Cloudflare tunnels start
# before anyone signs in. It publishes with a repo-scoped SSH deploy key stored
# under ProgramData, not with the interactive user's credential vault.
#
# The logon task is a fallback publisher: if the boot task could not push (for
# example, a rotated/revoked deploy key), the signed-in user's Git credential
# updates the tunnel URL as soon as they log in.
#
# Run once from an elevated PowerShell:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-watchdog.ps1
#
# Add -StartWatchdog to launch the boot task immediately after registering it.

[CmdletBinding()]
param(
  [string]$RepoRoot = 'C:\Users\angel\OneDrive\Pictures\fwaf',
  [string]$DeployKeySource = 'C:\Users\angel\AppData\Local\Temp\opencode\ketamine-boot-key\deploy_key',
  [string]$KnownHostsSource = 'C:\Users\angel\AppData\Local\Temp\opencode\ketamine-boot-key\known_hosts',
  [switch]$StartWatchdog
)

$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script from an elevated PowerShell window.'
}

$watchdog = Join-Path $RepoRoot 'scripts\tunnel-watchdog.ps1'
if (-not (Test-Path $watchdog)) { throw "Watchdog not found: $watchdog" }

$dataDir = 'C:\ProgramData\Ketaminecc'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$owner = "$env:COMPUTERNAME\angel"
$startup = 'C:\Users\angel\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup'

# Repo-scoped deploy key and known_hosts.
$deployTarget = Join-Path $dataDir 'deploy_key'
$knownTarget = Join-Path $dataDir 'known_hosts'

if (Test-Path $DeployKeySource) {
  Copy-Item -Path $DeployKeySource -Destination $deployTarget -Force
} elseif (-not (Test-Path $deployTarget)) {
  throw "Deploy key not found: $DeployKeySource"
}

if (Test-Path $KnownHostsSource) {
  Copy-Item -Path $KnownHostsSource -Destination $knownTarget -Force
} elseif (-not (Test-Path $knownTarget)) {
  New-Item -ItemType File -Path $knownTarget -Force | Out-Null
}

& icacls $dataDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' "${owner}:(OI)(CI)R" | Out-Null
& icacls $deployTarget /inheritance:r /grant:r 'SYSTEM:F' 'Administrators:F' | Out-Null
& icacls $knownTarget /inheritance:r /grant:r 'SYSTEM:F' 'Administrators:F' "${owner}:R" | Out-Null

# SYSTEM runs Git in the user's OneDrive checkout. Without this, Git refuses
# the repo as "dubious ownership" because the files belong to angel.
& 'C:\Program Files\Git\cmd\git.exe' config --system --add safe.directory ($RepoRoot -replace '\\', '/') | Out-Null

# Remove the old logon supervisor. The scheduled tasks replace it, and a
# leftover VBS would respawn a second watchdog every 15 seconds.
$oldLauncher = Join-Path $startup 'Ketaminecc Watchdog.vbs'
if (Test-Path $oldLauncher) {
  Remove-Item -Path $oldLauncher -Force
}

foreach ($name in @('Ketaminecc Watchdog', 'Ketaminecc Publish API')) {
  $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($existing) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
}

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$watchdogArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watchdog`""
$publishArgs = "$watchdogArgs -PublishOnly"

$startupTrigger = New-ScheduledTaskTrigger -AtStartup
try { $startupTrigger.Delay = 'PT30S' } catch { }

$watchdogAction = New-ScheduledTaskAction -Execute $ps -Argument $watchdogArgs -WorkingDirectory $RepoRoot
$watchdogPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$watchdogSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName 'Ketaminecc Watchdog' `
  -Action $watchdogAction `
  -Trigger $startupTrigger `
  -Principal $watchdogPrincipal `
  -Settings $watchdogSettings `
  -Description 'Starts the Ketamine.cc API and Cloudflare tunnels at boot, before sign-in.' | Out-Null

$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $owner
try { $logonTrigger.Delay = 'PT1M' } catch { }

$publishAction = New-ScheduledTaskAction -Execute $ps -Argument $publishArgs -WorkingDirectory $RepoRoot
$publishPrincipal = New-ScheduledTaskPrincipal -UserId $owner -LogonType Interactive -RunLevel Limited
$publishSettings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName 'Ketaminecc Publish API' `
  -Action $publishAction `
  -Trigger $logonTrigger `
  -Principal $publishPrincipal `
  -Settings $publishSettings `
  -Description 'Publishes the current tunnel URL after sign-in using the user GitHub credential.' | Out-Null

Write-Host 'Registered tasks:'
Get-ScheduledTask -TaskName 'Ketaminecc Watchdog', 'Ketaminecc Publish API' |
  Select-Object TaskName, State |
  Format-Table -AutoSize

if ($StartWatchdog) {
  Start-ScheduledTask -TaskName 'Ketaminecc Watchdog'
  Start-Sleep -Seconds 5
  Get-ScheduledTaskInfo -TaskName 'Ketaminecc Watchdog' |
    Select-Object LastRunTime, LastTaskResult |
    Format-List
}
