# Installs or updates Claude for ChatGPT Desktop on Windows: Claude Fable, Opus,
# Sonnet and Haiku in the ChatGPT app's model picker, next to GPT.
#
#   irm https://raw.githubusercontent.com/wuchris-ch/claude-for-chatgpt-desktop/main/install.ps1 | iex
#
# Run it again to update. It needs no administrator rights. To uninstall:
#
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.claude-for-chatgpt-desktop\uninstall.ps1"
#
# Options, when run as a file: -Yes answers yes to every question, -NoRestart
# leaves ChatGPT open, -Uninstall removes it, -Ref installs another branch.
param([switch]$Yes, [switch]$NoRestart, [switch]$Uninstall, [string]$Ref = 'main')

# In a function, so that settings do not stay in a window that ran it with iex.
function Install-ClaudeForChatGPT {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $repo = 'wuchris-ch/claude-for-chatgpt-desktop'
  $runtime = if ($env:CLAUDE_BRIDGE_RUNTIME) { $env:CLAUDE_BRIDGE_RUNTIME } else { Join-Path $env:USERPROFILE '.claude-for-chatgpt-desktop' }
  $system32 = Join-Path $env:SystemRoot 'System32'
  function Confirm-Step([string]$Question) {
    if ($Yes) { return $true }
    try { return (Read-Host "$Question [Y/n]") -match '^\s*(y|yes)?\s*$' } catch { return $false }
  }
  function Get-NodeMajor([string]$Node) { try { return [int](& $Node -p 'process.versions.node.split(String.fromCharCode(46))[0]') } catch { return 0 } }

  if ($Uninstall) {
    $script = Join-Path $runtime 'uninstall.ps1'
    if (-not (Test-Path -LiteralPath $script)) {
      $script = Join-Path $env:TEMP 'claude-for-chatgpt-desktop-uninstall.ps1'
      Invoke-WebRequest -UseBasicParsing "https://raw.githubusercontent.com/$repo/$Ref/scripts/windows/uninstall.ps1" -OutFile $script
    }
    & "$system32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $script
    return
  }

  # PowerShell 7 cannot read the list of Store apps on every PC.
  $package = if ($PSVersionTable.PSEdition -eq 'Core') {
    & "$system32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 InstallLocation, PackageFamilyName | ConvertTo-Json" | Out-String | ConvertFrom-Json
  } else { Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 }
  if (-not $package) { throw 'The ChatGPT desktop app is not installed. Install it from https://chatgpt.com/download, open it once and sign in, then run this again.' }
  $codex = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
  if (-not (Test-Path -LiteralPath (Join-Path $codex 'models_cache.json'))) { throw 'Open the ChatGPT app once and sign in, then run this again.' }

  # Claude Code. Its installer does not put it on PATH, which the bridge does not need.
  $claude = @((Get-Command claude.exe -ErrorAction SilentlyContinue).Source, (Join-Path $env:USERPROFILE '.local\bin\claude.exe'), (Get-Command claude.cmd -ErrorAction SilentlyContinue).Source) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
  if (-not $claude) {
    if (-not (Confirm-Step 'Claude Code is needed. Install it now with its own installer from claude.ai?')) { throw 'Install Claude Code from https://code.claude.com/docs/en/setup, run claude once to sign in, then run this again.' }
    Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
    $claude = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (-not (Test-Path -LiteralPath $claude)) { throw 'Claude Code did not install. Install it from https://code.claude.com/docs/en/setup, then run this again.' }
  }
  # The bridge relies on what Claude Code does since 2.1.321. Opus 5.6 and
  # Sonnet 5.6 need 2.1.354; an older one runs the 5.5 models.
  function Get-ClaudeVersion { try { [version][regex]::Match((& $claude --version | Out-String), '\d+\.\d+\.\d+').Value } catch { $null } }
  $version = Get-ClaudeVersion
  if ($version -and $version -lt [version]'2.1.354') {
    if (Confirm-Step "Claude Code $version is installed. Update it, so Opus 5.6 and Sonnet 5.6 are available?") { try { & $claude update | Out-Host } catch {} }
    $version = Get-ClaudeVersion
    if ($version -and $version -lt [version]'2.1.321') { throw "Claude Code $version is too old for the bridge, which needs 2.1.321 or later. Update it with: claude update. Then run this again." }
  }
  if ($env:CLAUDE_BRIDGE_INSTALL_AUTH -ne 'api-key') {
    $login = try { (& $claude auth status --json | Out-String) } catch { '' }
    if ($login -match '"loggedIn"\s*:\s*false') {
      if (-not (Confirm-Step 'Claude Code is not signed in. Sign in now in your browser?')) { throw 'Run claude once and sign in, then run this again.' }
      & $claude auth login
    }
  }

  # Node.js. Without a recent one, a private copy goes in the bridge's folder,
  # which needs no administrator rights and changes nothing else on the PC.
  $node = @((Get-Command node.exe -ErrorAction SilentlyContinue).Source, (Join-Path $env:ProgramFiles 'nodejs\node.exe'), (Join-Path $runtime 'node\node.exe')) | Where-Object { $_ -and (Test-Path -LiteralPath $_) -and (Get-NodeMajor $_) -ge 24 } | Select-Object -First 1
  if (-not $node) {
    if (-not (Confirm-Step "Node.js 24 or later is needed. Download it from nodejs.org into the bridge's own folder?")) { throw 'Install Node.js 24 or later from https://nodejs.org, then run this again.' }
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $base = 'https://nodejs.org/dist/latest-v24.x'
    $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
    $found = [regex]::Match($sums, "(?m)^([0-9a-f]{64})\s+(node-v[\d.]+-win-$arch)\.zip\s*$")
    if (-not $found.Success) { throw 'nodejs.org did not list a download for this PC. Install Node.js 24 or later from https://nodejs.org, then run this again.' }
    Write-Host "==> Downloading $($found.Groups[2].Value)"
    New-Item -ItemType Directory -Force $runtime | Out-Null
    $zip = Join-Path $runtime 'node.zip'
    Invoke-WebRequest -UseBasicParsing "$base/$($found.Groups[2].Value).zip" -OutFile $zip
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $found.Groups[1].Value) { Remove-Item -LiteralPath $zip -Force; throw 'The Node.js download did not match its checksum. Run this again.' }
    & "$system32\tar.exe" -xf $zip -C $runtime
    if ($LASTEXITCODE) { throw 'The Node.js download could not be unpacked. Run this again.' }
    Remove-Item -LiteralPath $zip -Force
    $target = Join-Path $runtime 'node'
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
    Rename-Item -LiteralPath (Join-Path $runtime $found.Groups[2].Value) -NewName 'node'
    $node = Join-Path $target 'node.exe'
  }

  # A copy of the repository installs itself. Otherwise the branch is downloaded.
  $temporary = $null
  $source = if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'scripts\windows\install.mjs'))) { $PSScriptRoot }
  try {
    if (-not $source) {
      $temporary = Join-Path ([IO.Path]::GetTempPath()) ('cfcd-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
      New-Item -ItemType Directory $temporary | Out-Null
      Write-Host "==> Downloading Claude for ChatGPT Desktop"
      Invoke-WebRequest -UseBasicParsing "https://codeload.github.com/$repo/zip/refs/heads/$Ref" -OutFile "$temporary\source.zip"
      & "$system32\tar.exe" -xf "$temporary\source.zip" -C $temporary
      if ($LASTEXITCODE) { throw 'The download could not be unpacked. Run this again.' }
      $source = (Get-ChildItem -LiteralPath $temporary -Directory | Select-Object -First 1).FullName
    }
    & $node (Join-Path $source 'scripts\windows\install.mjs') | Out-Host
    $code = $LASTEXITCODE
  } finally { if ($temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue } }
  if ($code -notin 0, 10) { throw 'Not installed. See the message above.' }

  if ($code -eq 10) {
    $running = { Get-Process ChatGPT, codex -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($package.InstallLocation, [StringComparison]::OrdinalIgnoreCase) } }
    if (-not @(& $running).Count) { Write-Host 'Open ChatGPT to see Claude in the model picker.' }
    elseif (-not $NoRestart -and (Confirm-Step 'ChatGPT needs to restart to show Claude. Anything running in it will stop. Restart it now?')) {
      & $running | Where-Object MainWindowTitle | ForEach-Object { $_.CloseMainWindow() | Out-Null }
      Start-Sleep -Seconds 2
      & $running | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 1
      Start-Process explorer.exe "shell:AppsFolder\$($package.PackageFamilyName)!App"
    } else { Write-Host 'Quit ChatGPT from its icon next to the clock and open it again to see Claude in the model picker.' }
  }
  Write-Host 'Done. In any chat, open the model picker and choose a Claude model. To update, run the same command again.'
}
Install-ClaudeForChatGPT
