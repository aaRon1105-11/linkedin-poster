# Live check that Task Scheduler can start the scheduled runner exactly as server/index.js registers it
# (conhost --headless, node, --run-scheduled, --data-dir). Uses a draft id that doesn't exist: nothing is posted.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$node = if ($env:NODE_EXE) { $env:NODE_EXE } else { (Get-Command node -ErrorAction Stop).Source }
$server = Join-Path (Split-Path -Parent $PSScriptRoot) 'server\index.js'
$dir = Join-Path $env:TEMP 'li-task-selftest'
New-Item -ItemType Directory -Force $dir | Out-Null
Remove-Item (Join-Path $dir 'scheduled.log') -ErrorAction SilentlyContinue
$name = 'LinkedInPoster-selftest'
$at = (Get-Date).AddSeconds(70)
$a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument "--headless `"$node`" `"$server`" --run-scheduled selftest --data-dir `"$dir`"" -WorkingDirectory (Split-Path $server)
$t = New-ScheduledTaskTrigger -Once -At $at
$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
Register-ScheduledTask -TaskName $name -Action $a -Trigger $t -Settings $s -Force | Out-Null
"registered for $at"
$log = Join-Path $dir 'scheduled.log'
$deadline = (Get-Date).AddSeconds(150)
while (-not (Test-Path $log) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
$info = Get-ScheduledTaskInfo -TaskName $name
Unregister-ScheduledTask -TaskName $name -Confirm:$false
if (Test-Path $log) { "LOG: " + (Get-Content $log -Raw).Trim(); "RESULT: runner started by Task Scheduler OK" }
else { "RESULT: no log after 150 s; LastTaskResult=$($info.LastTaskResult) LastRunTime=$($info.LastRunTime)" }
Remove-Item -Recurse -Force $dir
