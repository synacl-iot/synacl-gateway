# Smoke test of the Windows self-contained build on a Windows x64 machine (CI: windows-latest, run
# by Windows PowerShell 5.1): install.ps1 and the zip served over HTTP from -Dist, install.ps1 run
# the way users run it (irm | iex), the installed sgw, the serial port binding, a second run over
# the first (the upgrade path), a run refused while a program from the install is running, a
# damaged download, then uninstall (settings kept) and uninstall -Purge in the scriptblock form.
#
# It changes this user's %LOCALAPPDATA%\synacl-gateway, user PATH and %USERPROFILE%\.synacl-gateway
# (-Purge deletes it): run it on a machine you can throw away. Needs python, for the file server.
#
#   powershell -ExecutionPolicy Bypass -File scripts\dist-smoke.ps1 -Version 0.3.0 -Dist dist
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$Dist
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Dist = (Resolve-Path -LiteralPath $Dist).Path
$file = "sgw-$Version-win-x64.zip"
$prefix = Join-Path $env:LOCALAPPDATA 'synacl-gateway'
$bin = Join-Path $prefix 'bin'
$nodeExe = Join-Path $prefix 'runtime\node.exe'
$gwHome = Join-Path $env:USERPROFILE '.synacl-gateway'
$port = 8765
$base = "http://127.0.0.1:$port"

function Step([string]$text) { Write-Host ''; Write-Host "== $text" }
function Fail([string]$text) { throw "FAIL: $text" }

# Runs a program, prints and returns its output (stdout and stderr), fails on an unexpected exit code.
function Run {
  param([string]$Exe, [string[]]$Arguments = @(), [int]$Expect = 0)
  $ErrorActionPreference = 'Continue' # Windows PowerShell turns redirected stderr lines into errors
  $out = & $Exe @Arguments 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  $text = (@($out) -join "`n").Trim()
  Write-Host $text
  if ($code -ne $Expect) { Fail "$Exe $($Arguments -join ' ') exited with $code (expected $Expect)" }
  return $text
}

# install.ps1 from the server, run in this session: as users paste it (irm | iex) or in the
# scriptblock form that takes switches. Returns what it printed and the exit code it set.
function Invoke-Installer {
  param([string[]]$Switches = @(), [switch]$Iex)
  $global:LASTEXITCODE = -1
  if ($Iex) {
    $out = & { Invoke-RestMethod "$base/install.ps1" | Invoke-Expression } 6>&1 | Out-String
  } else {
    $flags = @{}
    foreach ($s in $Switches) { $flags[$s] = $true }
    $script = [scriptblock]::Create((Invoke-RestMethod "$base/install.ps1"))
    $out = & $script @flags 6>&1 | Out-String
  }
  Write-Host $out
  return @{ code = $global:LASTEXITCODE; text = $out }
}

function Test-UserPathHasBin {
  return @(([string][Environment]::GetEnvironmentVariable('Path', 'User')) -split ';') -contains $bin
}

if (-not (Get-Command python -ErrorAction SilentlyContinue)) { Fail 'python is needed for the file server' }
if (Test-Path -LiteralPath $prefix) { Fail "$prefix exists; this test needs a machine without synacl-gateway" }

Step 'SHA256SUMS lists the zip and install.ps1, and they match'
$sums = @{}
foreach ($line in Get-Content -LiteralPath (Join-Path $Dist 'SHA256SUMS')) {
  $hash, $name = $line -split '\s+', 2
  $sums[$name] = $hash
}
foreach ($name in $file, 'install.ps1') {
  if (-not $sums.ContainsKey($name)) { Fail "SHA256SUMS does not list $name" }
  $got = (Get-FileHash -LiteralPath (Join-Path $Dist $name) -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($got -ne $sums[$name]) { Fail "$name does not match SHA256SUMS" }
}

# install.ps1 served as text/plain, as synacl.com serves it.
$serve = Join-Path ([IO.Path]::GetTempPath()) "sgw-smoke-serve-$port.py"
Set-Content -LiteralPath $serve -Encoding Ascii -Value @(
  'import functools, http.server, sys',
  "http.server.SimpleHTTPRequestHandler.extensions_map['.ps1'] = 'text/plain'",
  'handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])',
  "http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[2])), handler).serve_forever()"
)
$server = Start-Process -FilePath python -ArgumentList "`"$serve`"", "`"$Dist`"", $port -PassThru -WindowStyle Hidden
try {
  $up = $false
  foreach ($i in 1..20) {
    try { Invoke-WebRequest -Uri "$base/SHA256SUMS" -UseBasicParsing -TimeoutSec 2 | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $up) { Fail "the file server on $base did not start" }
  $env:SGW_DOWNLOAD_BASE = $base

  Step 'install: irm | iex'
  $r = Invoke-Installer -Iex
  if ($r.code -ne 0) { Fail 'install' }
  if ($r.text -notmatch [regex]::Escape("Installed synacl-gateway $Version in $prefix")) { Fail 'the install line' }
  if ($r.text -notmatch 'sgw login' -or $r.text -notmatch 'sgw run') { Fail 'the next steps' }
  if (-not (Test-UserPathHasBin)) { Fail "the user PATH does not have $bin" }

  Step 'sgw and synacl-gateway'
  $found = @(Get-Command sgw -CommandType Application)[0].Path
  if (-not $found.StartsWith("$bin\", [StringComparison]::OrdinalIgnoreCase)) { Fail "sgw is $found" }
  if ((Run sgw '--version') -ne $Version) { Fail 'sgw --version' }
  if ((Run synacl-gateway '--version') -ne $Version) { Fail 'synacl-gateway --version' }
  $help = Run sgw '--help'
  if ($help -notmatch 'sgw') { Fail 'the help does not name sgw' }

  Step 'upgrade names install.ps1'
  $up = Run sgw 'upgrade'
  if ($up -notmatch [regex]::Escape("installed by install.ps1 in $prefix")) { Fail 'upgrade does not see install.ps1' }
  if ($up -notmatch [regex]::Escape('irm https://synacl.com/install.ps1 | iex')) { Fail 'the upgrade line' }

  Step 'conformance --offline'
  Run sgw 'conformance', '--offline' | Out-Null

  Step 'metrics --json'
  $json = & sgw metrics --json
  if ($LASTEXITCODE -ne 0) { Fail 'metrics --json' }
  $metrics = (@($json) -join "`n") | ConvertFrom-Json
  Write-Host (($metrics.PSObject.Properties | ForEach-Object { $_.Name }) -join ' ')

  Step 'the serial port binding loads and lists ports'
  $binding = Join-Path $prefix 'lib\node_modules\@serialport\bindings-cpp'
  Run $nodeExe '-e', "const b = require(process.argv[1]); b.autoDetect().list().then((p) => console.log('ok', process.platform, process.arch, p.length, 'ports'))", $binding | Out-Null

  Step 'service: no Windows service, a pointer to Task Scheduler'
  $svc = Run sgw 'service', 'install' -Expect 2
  if ($svc -notmatch 'Task Scheduler') { Fail 'the service message' }

  Step 'install again: the upgrade path'
  $r = Invoke-Installer
  if ($r.code -ne 0 -or $r.text -notmatch [regex]::Escape("Reinstalled synacl-gateway $Version in $prefix")) { Fail 'the second run' }
  if ((Run sgw '--version') -ne $Version) { Fail 'sgw --version after the second run' }
  if (Get-ChildItem -LiteralPath $env:LOCALAPPDATA -Filter '.sgw-*' -Force) { Fail 'a staging folder was left behind' }

  Step 'a program running from the install refuses the upgrade, and the install stays'
  $node = Start-Process -FilePath $nodeExe -ArgumentList '-e', 'setTimeout(()=>{},600000)' -PassThru -WindowStyle Hidden
  try {
    Start-Sleep -Seconds 1
    $r = Invoke-Installer
    if ($r.code -ne 1 -or $r.text -notmatch 'is running from') { Fail 'an install in use was not refused' }
  } finally {
    Stop-Process -Id $node.Id -Force -ErrorAction SilentlyContinue
    $node.WaitForExit(10000) | Out-Null
  }
  if ((Run sgw '--version') -ne $Version) { Fail 'sgw --version after a refused upgrade' }

  Step 'a damaged download is refused (download base: a local folder)'
  $bad = Join-Path ([IO.Path]::GetTempPath()) ('sgw-smoke-bad-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $bad | Out-Null
  Copy-Item -LiteralPath (Join-Path $Dist $file) -Destination $bad
  [IO.File]::AppendAllText((Join-Path $bad $file), 'x')
  $env:SGW_DOWNLOAD_BASE = $bad
  try { $r = Invoke-Installer } finally { $env:SGW_DOWNLOAD_BASE = $base }
  if ($r.code -ne 1 -or $r.text -notmatch 'checksum mismatch') { Fail 'a damaged zip was not refused' }
  if ((Run sgw '--version') -ne $Version) { Fail 'the install is gone after a refused download' }

  Step 'uninstall keeps the settings'
  New-Item -ItemType Directory -Force -Path $gwHome | Out-Null
  Set-Content -LiteralPath (Join-Path $gwHome 'config.json') -Value '{}'
  $r = Invoke-Installer -Switches Uninstall
  if ($r.code -ne 0) { Fail 'uninstall' }
  if (Test-Path -LiteralPath $prefix) { Fail "$prefix is still there" }
  if (Test-UserPathHasBin) { Fail 'the user PATH still has the bin folder' }
  if (Get-Command sgw -ErrorAction SilentlyContinue) { Fail 'sgw is still found in this session' }
  if (-not (Test-Path -LiteralPath (Join-Path $gwHome 'config.json'))) { Fail 'uninstall removed the settings' }

  Step 'install, then uninstall -Purge'
  $r = Invoke-Installer
  if ($r.code -ne 0) { Fail 'install after uninstall' }
  $r = Invoke-Installer -Switches Uninstall, Purge
  if ($r.code -ne 0 -or (Test-Path -LiteralPath $prefix) -or (Test-Path -LiteralPath $gwHome)) { Fail 'uninstall -Purge' }

  Step '-Purge alone is refused'
  $r = Invoke-Installer -Switches Purge
  if ($r.code -ne 1 -or $r.text -notmatch 'goes with -Uninstall') { Fail '-Purge without -Uninstall' }
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $serve -Force -ErrorAction SilentlyContinue
}

$global:LASTEXITCODE = 0
Write-Host ''
Write-Host "PASS: synacl-gateway $Version (win-x64) on $((Get-CimInstance Win32_OperatingSystem).Caption)"
