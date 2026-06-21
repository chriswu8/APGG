# Registers a Task Scheduler job that starts the APGG server at logon (hidden),
# restarts it if it crashes, and never times out. Runs as the current user with
# normal privileges (no elevation needed for this configuration).
#
# APGG runs on port 3100 and coexists with Wurdle's "WurdleServer" task (port 3000).

# Resolve start-apgg.vbs next to this script, so there's no hardcoded path.
$vbs = Join-Path $PSScriptRoot 'start-apgg.vbs'
$user = "$env:USERDOMAIN\$env:USERNAME"

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName 'APGGServer' `
    -Description 'Starts the APGG game server at logon (hidden window).' `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Output 'REGISTERED'
