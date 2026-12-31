param(
  [string]$TaskName = 'dsh-balance-watch',
  [string]$NodePath = '',
  [int]$EveryMinutes = 1,
  [int]$Rounds = 2,
  [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
if (-not $NodePath) {
  $cmd = Get-Command node -ErrorAction Stop
  $NodePath = $cmd.Source
}
$script = Join-Path $PSScriptRoot 'balance-watch.mjs'
$arguments = '"{0}" --rounds={1}' -f $script, $Rounds
if ($ConfigPath) {
  $arguments += ' --config="{0}"' -f $ConfigPath
}

$action = New-ScheduledTaskAction -Execute $NodePath -Argument $arguments -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) `
  -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes) `
  -RepetitionDuration ([TimeSpan]::MaxValue)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -Hidden

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Settings $settings -Description 'dsh-balance-relay balance watcher' -Force | Out-Null
Write-Host "Registered scheduled task '$TaskName' (every $EveryMinutes minute(s), rounds=$Rounds)."
