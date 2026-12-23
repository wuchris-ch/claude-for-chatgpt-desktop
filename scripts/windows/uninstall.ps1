# Removes Claude for ChatGPT Desktop. It needs neither Node.js nor a working
# bridge: first it points ChatGPT back at OpenAI, then it removes the service.
#   -DeleteData    also deletes the bridge's folder: its history, logs and backups
#   -SettingOnly   only points ChatGPT back at OpenAI
param([switch]$DeleteData, [switch]$SettingOnly, [string]$Runtime, [string]$CodexHome)
$ErrorActionPreference = 'Stop'
if ($Runtime) { $Runtime = [IO.Path]::GetFullPath($Runtime) }
$project = 'claude-for-chatgpt-desktop'
$taskName = 'Claude for ChatGPT Desktop'
if (-not $Runtime) { $Runtime = if ($env:CLAUDE_BRIDGE_RUNTIME) { $env:CLAUDE_BRIDGE_RUNTIME } else { Join-Path $env:USERPROFILE ".$project" } }
$state = $null
$stateFile = Join-Path $Runtime 'picker.json'
try { if (Test-Path -LiteralPath $stateFile) { $state = [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json } } catch {}
if (-not $CodexHome) { $CodexHome = if ($state.codex_home) { $state.codex_home } elseif ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }

function Get-Sha([byte[]]$Data) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($Data)) -replace '-', '').ToLower() } finally { $sha.Dispose() }
}
function Write-Whole([string]$File, [byte[]]$Data) {
  $temporary = "$File.bridge-tmp"
  [IO.File]::WriteAllBytes($temporary, $Data)
  for ($try = 1; ; $try++) {
    try { [IO.File]::Replace($temporary, $File, [NullString]::Value); return }
    catch { if ($try -ge 20) { [IO.File]::Delete($temporary); throw }; Start-Sleep -Milliseconds 100 }
  }
}
# The setting, the comment above it and the blank line the installer added
# before a table. Every other byte stays.
function Remove-Setting([string]$Text) {
  $ours = 'openai_base_url[ \t]*=[ \t]*"http://127\.0\.0\.1:\d+/g/[^"\r\n]*"[ \t]*\r?(?:\n|\z)'
  $comment = '# Added by ' + [regex]::Escape($project) + '\b[^\n]*\n'
  $Text = [regex]::Replace($Text, "(?m)^$comment[ \t]*$ours(?:\r?\n(?=[ \t]*\[))?", '')
  $Text = [regex]::Replace($Text, "(?m)^[ \t]*$ours", '')
  return [regex]::Replace($Text, "(?m)^$comment", '')
}
# A Claude model the app saved as the default would make new chats fail. The
# default model and effort from before the install come back in its place.
function Get-RootEnd([string]$Text) { $table = [regex]::Match($Text, '(?m)^[ \t]*\['); if ($table.Success) { $table.Index } else { $Text.Length } }
function Get-RootLine([string]$Text, [string]$Name) { [regex]::Match($Text.Substring(0, (Get-RootEnd $Text)), "(?m)(?<=^\uFEFF?[ \t]*)$Name[ \t]*=[^\n]*(?:\n|\z)") }
function Reset-ClaudeDefault([string]$Text, [string]$Before) {
  $claude = 'model[ \t]*=[ \t]*"claude-'
  if ((Get-RootLine $Text 'model').Value -notmatch "^$claude") { return $Text }
  $names = if ($Before) { 'model', 'model_reasoning_effort' } else { , 'model' }
  foreach ($name in $names) {
    $line = Get-RootLine $Text $name
    if (-not $line.Success) { continue }
    $old = if ($Before) { (Get-RootLine $Before $name).Value } else { '' }
    if ($old -match "^$claude") { $old = '' }
    if ($old -and -not $old.EndsWith("`n")) { $old += "`n" }
    $Text = $Text.Substring(0, $line.Index) + $old + $Text.Substring($line.Index + $line.Length)
  }
  return $Text
}

$config = Join-Path $CodexHome 'config.toml'
if (Test-Path -LiteralPath $config) {
  $item = Get-Item -LiteralPath $config -Force
  if ($item.LinkType -eq 'SymbolicLink') { $config = [IO.Path]::GetFullPath([IO.Path]::Combine($CodexHome, @($item.Target)[0])) }
  $utf8 = New-Object Text.UTF8Encoding($false, $true)
  $bytes = [IO.File]::ReadAllBytes($config)
  $saved = if ($state.backup) { Join-Path $state.backup 'config.toml' }
  if ($saved -and (Test-Path -LiteralPath $saved) -and (Get-Sha $bytes) -eq $state.config_sha_after) { $new = [IO.File]::ReadAllBytes($saved); $how = 'exactly as it was before the install' }
  else { $new = $utf8.GetBytes((Remove-Setting $utf8.GetString($bytes))); $how = 'keeping your later changes' }
  $before = if ($saved -and (Test-Path -LiteralPath $saved)) { $utf8.GetString([IO.File]::ReadAllBytes($saved)) } else { '' }
  $new = $utf8.GetBytes((Reset-ClaudeDefault $utf8.GetString($new) $before))
  if ((Get-Sha $new) -ne (Get-Sha $bytes)) {
    # There was no config.toml before the install.
    if ($new.Length -eq 0 -and $state -and -not $state.config_existed) { [IO.File]::Delete($config) } else { Write-Whole $config $new }
    Write-Host "ChatGPT talks to OpenAI directly again. config.toml was put back, $how."
    $changed = $true
  }
}
$cache = Join-Path $CodexHome 'models_cache.json'
if ((Test-Path -LiteralPath $cache) -and [IO.File]::ReadAllText($cache).Contains('"claude-')) { Remove-Item -LiteralPath $cache -Force; $changed = $true }
if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile -Force }
if ($changed) { Write-Host 'Restart the ChatGPT app to finish.' } else { Write-Host 'The ChatGPT app was not pointed at the bridge.' }
if ($SettingOnly) { return }

# The service: no new start, then a clean stop, then whatever is left.
$launch = $null
try { $launch = [IO.File]::ReadAllText((Join-Path $Runtime 'launch.json')) | ConvertFrom-Json } catch {}
if ($launch.task) { $taskName = $launch.task }
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
# A task that runs another folder belongs to another copy.
if ($task -and @($task.Actions | Where-Object { "$($_.Arguments)".IndexOf($Runtime, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -eq 0) { $task = $null }
if ($task) { Disable-ScheduledTask -TaskName $taskName | Out-Null }
$port = if ($launch.port) { $launch.port } else { 19480 }
try {
  $token = [IO.File]::ReadAllText((Join-Path $Runtime 'token')).Trim()
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/shutdown" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 5 | Out-Null
} catch {}
$own = 'start.mjs', 'releases\', 'sessions\' | ForEach-Object { Join-Path $Runtime $_ }
$mine = { Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='conhost.exe' OR Name='claude.exe'" | Where-Object { $line = $_.CommandLine; $line -and @($own | Where-Object { $line.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count } }
for ($i = 0; $i -lt 20 -and @(& $mine).Count; $i++) { Start-Sleep -Milliseconds 500 }
& $mine | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
if ($task) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false; Write-Host 'Removed the background service.' }
if (-not (Test-Path -LiteralPath $Runtime)) { return }
# PowerShell 5 cannot delete long paths, cmd can through the \\?\ form.
function Remove-Folder([string]$Path) { if (Test-Path -LiteralPath $Path) { & "$env:SystemRoot\System32\cmd.exe" /d /c "rd /s /q `"\\?\$Path`"" } }
Set-Location $env:SystemRoot
if ($DeleteData) {
  Remove-Folder $Runtime
  if (Test-Path -LiteralPath $Runtime) { Write-Host "Some files are still in use. Delete this folder later: $Runtime" } else { Write-Host 'Deleted the bridge folder.' }
} else {
  foreach ($name in 'releases', 'node') { Remove-Folder (Join-Path $Runtime $name) }
  foreach ($name in 'gateway-key', 'token', 'anthropic-api-key', 'launch.json', 'start.mjs', 'bridge.pid') { Remove-Item -LiteralPath (Join-Path $Runtime $name) -Force -ErrorAction SilentlyContinue }
  Write-Host "Deleted the bridge and its keys. Its logs, session records and backups stay in $Runtime"
  Write-Host 'To delete them too, run this again with -DeleteData.'
}
