// The per-user Scheduled Task that keeps the bridge running. It needs no
// administrator rights.
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {powershell} from './files.mjs';
import {PROJECT} from './config.mjs';

export const defaultRuntime=()=>path.join(os.homedir(),'.'+PROJECT);
// Another folder, as in a test, is another copy with its own task.
export const taskName=runtime=>'Claude for ChatGPT Desktop'+(path.resolve(runtime).toLowerCase()===defaultRuntime().toLowerCase()?'':' '+createHash('sha256').update(path.resolve(runtime).toLowerCase()).digest('hex').slice(0,8));

// It starts at sign-in, and tries again each minute in case it was ended.
// While the service runs, those tries are ignored. conhost --headless gives
// Node a console without a window.
export function registerTask(runtime,node) {
  powershell(`
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$action=New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\conhost.exe" -Argument $env:BRIDGE_ARGUMENTS -WorkingDirectory $env:BRIDGE_DIR
$triggers=@((New-ScheduledTaskTrigger -AtLogOn -User $user),(New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)))
$settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -Priority 5
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $env:BRIDGE_TASK -Description 'Runs the local bridge that puts Claude in the ChatGPT app.' -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Force | Out-Null`,
    {BRIDGE_TASK:taskName(runtime),BRIDGE_DIR:runtime,BRIDGE_ARGUMENTS:`--headless "${node}" "${path.join(runtime,'start.mjs')}"`});
}
const task=(runtime,script)=>powershell(`$task=Get-ScheduledTask -TaskName $env:BRIDGE_TASK -ErrorAction SilentlyContinue;if(-not $task){'missing';return};${script}`,{BRIDGE_TASK:taskName(runtime)});
export const taskState=runtime=>task(runtime,'"$($task.State)"');
export const startTask=runtime=>task(runtime,'$task|Enable-ScheduledTask|Out-Null;$task|Start-ScheduledTask');
export const pauseTask=runtime=>task(runtime,'$task|Disable-ScheduledTask|Out-Null');
export const removeTask=runtime=>task(runtime,'$task|Unregister-ScheduledTask -Confirm:$false');

// Ends whatever still runs from this folder, apart from the caller.
export function endProcesses(runtime) {
  return powershell(`
$mine=@(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='conhost.exe' OR Name='claude.exe'"|Where-Object{$_.ProcessId -ne [int]$env:BRIDGE_SELF -and $_.CommandLine -and ($_.CommandLine.IndexOf($env:BRIDGE_DIR+'\\start.mjs',[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($env:BRIDGE_DIR+'\\releases\\',[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($env:BRIDGE_DIR+'\\sessions\\',[StringComparison]::OrdinalIgnoreCase) -ge 0)})
$mine|ForEach-Object{Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue}
$mine.Count`,{BRIDGE_DIR:path.resolve(runtime),BRIDGE_SELF:String(process.pid)});
}
