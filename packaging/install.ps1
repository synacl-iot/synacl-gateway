# Installs synacl-gateway, the reference gateway for the Synacl IoT platform, on 64-bit Windows
# without Node.js: a self-contained build that carries its own Node.js runtime, checked against
# the sha256 written into this script when the release was built.
#
#   irm https://synacl.com/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://synacl.com/install.ps1))) -Uninstall [-Purge]
#
# It installs to %LOCALAPPDATA%\synacl-gateway and adds its bin folder to your user PATH: no
# administrator rights, nothing machine-wide. Running it again upgrades in place. -Uninstall
# removes the program and the PATH entry and keeps the gateway's settings and state in
# %USERPROFILE%\.synacl-gateway; -Uninstall -Purge removes those too. It never asks a question.
#
# Docs: https://github.com/synacl-iot/synacl-gateway/blob/main/docs/install.md#windows
#
# Windows PowerShell 5.1 or PowerShell 7. This file is ASCII only: Windows PowerShell reads a
# script without a byte order mark in the system code page.
#
# Everything runs inside Install-SynaclGateway, called on the last line: a download cut short
# anywhere before it only defines the function (or does not parse) and changes nothing.

param(
  [switch]$Uninstall,
  [switch]$Purge
)

function Install-SynaclGateway {
  param([switch]$Uninstall, [switch]$Purge)
  Set-StrictMode -Version 2.0
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # Windows PowerShell downloads far slower with a progress bar

  $version = '@SGW_VERSION@'
  # target -> sha256 of sgw-<version>-<target>.zip, filled in by scripts/build-dist.js
  $assets = @{
    # @SGW_ASSETS@
  }
  $repoUrl = 'https://github.com/synacl-iot/synacl-gateway'
  $docsUrl = "$repoUrl/blob/main/docs/install.md#run-it-at-sign-in-or-start-up"
  $taskName = 'synacl-gateway'
  $npmLine = 'install Node.js 20.11 or newer (https://nodejs.org), then: npm install -g synacl-gateway'
  # Started from a script file (.\install.ps1, powershell -File): a failure exits with 1. Through
  # irm | iex or a scriptblock it runs in your own PowerShell session, which must stay open: a
  # failure prints the error and sets $LASTEXITCODE to 1.
  $fromFile = [bool]$MyInvocation.ScriptName

  function Say([string]$text) { Write-Host $text }
  function Warn([string]$text) { Write-Host "warning: $text" -ForegroundColor Yellow }
  function New-StageName { Join-Path $env:LOCALAPPDATA ('.sgw-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)) }

  # Two folder paths are the same entry (case, a trailing \, %VARIABLES% and quotes aside).
  function Test-SamePath([string]$a, [string]$b) {
    $x = [Environment]::ExpandEnvironmentVariables($a.Trim().Trim('"')).TrimEnd('\')
    $y = [Environment]::ExpandEnvironmentVariables($b.Trim().Trim('"')).TrimEnd('\')
    return [string]::Equals($x, $y, [StringComparison]::OrdinalIgnoreCase)
  }

  # The user PATH as stored (HKCU\Environment), unexpanded, so %VARIABLE% entries survive a rewrite.
  function Get-UserPathEntries {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    if (-not $key) { return @() }
    try {
      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    } finally { $key.Close() }
    return @($raw -split ';' | Where-Object { $_ -ne '' })
  }

  function Set-UserPathEntries([string[]]$entries) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try {
      $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
      if (($key.GetValueNames() -contains 'Path') -and $key.GetValueKind('Path') -eq [Microsoft.Win32.RegistryValueKind]::String) {
        $kind = [Microsoft.Win32.RegistryValueKind]::String
      }
      if ($entries.Count) { $key.SetValue('Path', ($entries -join ';'), $kind) } else { $key.DeleteValue('Path', $false) }
    } finally { $key.Close() }
    # Setting a user variable through .NET broadcasts WM_SETTINGCHANGE, so Explorer, and the
    # terminals it starts from now on, see the new PATH; this one is set and removed again.
    try {
      [Environment]::SetEnvironmentVariable('SYNACL_GATEWAY_INSTALLER', '1', 'User')
      [Environment]::SetEnvironmentVariable('SYNACL_GATEWAY_INSTALLER', $null, 'User')
    } catch { Warn "could not tell Windows that PATH changed; sign out and in again if sgw is not found" }
  }

  # node.exe processes started from this install, runtime\node.exe (a running gateway keeps its files in use).
  function Get-RunningFrom([string]$dir) {
    $found = @()
    foreach ($p in @(Get-Process -Name node -ErrorAction SilentlyContinue)) {
      try {
        if ($p.Path -and $p.Path.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase)) { $found += $p }
      } catch { }
    }
    return $found
  }

  # Runs a program, returns its exit code and output (stdout and stderr) as one trimmed string.
  function Invoke-Quiet([string]$exe, [string[]]$arguments) {
    $ErrorActionPreference = 'Continue' # Windows PowerShell turns redirected stderr lines into errors
    $out = & $exe @arguments 2>&1 | ForEach-Object { "$_" }
    return @{ code = $LASTEXITCODE; text = (@($out) -join "`n").Trim() }
  }

  $stage = $null
  $tmp = $null
  $failure = $null
  try {
    if ($version.Contains('@')) {
      throw "this is the unbuilt template from the repository; use the install.ps1 attached to a release ($repoUrl/releases)"
    }
    if ($PSVersionTable.PSVersion.Major -lt 5) { throw "this installer needs Windows PowerShell 5.1 or PowerShell 7 (this is $($PSVersionTable.PSVersion))" }
    if ($Purge -and -not $Uninstall) { throw '-Purge goes with -Uninstall' }
    if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not set' }
    $prefix = Join-Path $env:LOCALAPPDATA 'synacl-gateway'
    $bin = Join-Path $prefix 'bin'
    $marker = Join-Path $prefix 'install-method'

    if ($Uninstall) {
      if (-not (Test-Path -LiteralPath $prefix)) {
        Say "synacl-gateway is not installed in $prefix"
      } else {
        if (-not (Test-Path -LiteralPath $marker)) { throw "$prefix was not created by this installer; not removing it" }
        $running = @(Get-RunningFrom $prefix)
        if ($running.Count) {
          throw "synacl-gateway is running from $prefix (process $($running[0].Id)); stop it (Ctrl-C where it runs, or Stop-ScheduledTask -TaskName $taskName), then run this again"
        }
        # Rename first: a folder in use refuses as a whole, instead of being half deleted.
        $stage = New-StageName
        try { Move-Item -LiteralPath $prefix -Destination $stage } catch {
          throw "could not remove $prefix ($($_.Exception.Message)); if synacl-gateway is running, stop it, then run this again"
        }
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $stage) { Warn "could not delete all of $stage; delete it yourself" }
        $stage = $null
        Say "Removed $prefix"
      }
      $entries = @(Get-UserPathEntries)
      $kept = @($entries | Where-Object { -not (Test-SamePath $_ $bin) })
      if ($kept.Count -ne $entries.Count) {
        Set-UserPathEntries $kept
        Say "Removed $bin from your user PATH"
      }
      $env:Path = (@($env:Path -split ';' | Where-Object { $_ -and -not (Test-SamePath $_ $bin) }) -join ';')
      try {
        if (Get-ScheduledTask -TaskName $taskName -ErrorAction Stop) {
          Say "The scheduled task $taskName still exists; remove it: Unregister-ScheduledTask -TaskName $taskName -Confirm:`$false"
        }
      } catch { }

      $gwHome = if ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.synacl-gateway' } else { $null }
      if ($Purge) {
        if ($gwHome -and (Test-Path -LiteralPath $gwHome)) {
          Remove-Item -LiteralPath $gwHome -Recurse -Force
          Say "Removed $gwHome (settings, state and buffered readings)"
        }
        if ($env:SYNACL_GATEWAY_HOME) {
          Say "SYNACL_GATEWAY_HOME is set ($env:SYNACL_GATEWAY_HOME); that folder was left alone, remove it yourself if you no longer need it"
        }
      } else {
        Say "Settings and state in $gwHome are kept (add -Purge to remove them)"
      }
    } else {
      # The machine's own processor: the registry says ARM64 even to an x64 PowerShell emulated on it.
      $arch = $env:PROCESSOR_ARCHITECTURE
      if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
      try {
        $native = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' -Name PROCESSOR_ARCHITECTURE).PROCESSOR_ARCHITECTURE
        if ($native) { $arch = $native }
      } catch { }
      $target = if ($arch -eq 'AMD64') { 'win-x64' } else { $null }
      if (-not $target -or -not $assets.ContainsKey($target)) {
        throw "synacl-gateway $version has no build for this processor ($arch): this installer is for 64-bit x86 (x64) Windows. Instead, $npmLine"
      }
      if ((Test-Path -LiteralPath $prefix) -and -not (Test-Path -LiteralPath $marker)) {
        throw "$prefix exists and was not created by this installer; move it away, then run this again"
      }
      $running = @(Get-RunningFrom $prefix)
      if ($running.Count) {
        throw "synacl-gateway is running from $prefix (process $($running[0].Id)); stop it (Ctrl-C where it runs, or Stop-ScheduledTask -TaskName $taskName), run this again, then start it again"
      }

      $file = "sgw-$version-$target.zip"
      $base = "$repoUrl/releases/download/v$version"
      if ($env:SGW_DOWNLOAD_BASE) { $base = $env:SGW_DOWNLOAD_BASE } # a URL or a local folder (tests)
      if ($base -match '^file:') { $base = ([Uri]$base).LocalPath }
      $base = $base.TrimEnd([char[]]@('/', '\'))
      $tmp = Join-Path ([IO.Path]::GetTempPath()) ('sgw-install-' + [Guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $tmp | Out-Null
      $zip = Join-Path $tmp $file

      Say "Downloading synacl-gateway $version for $target"
      try {
        if ($base -match '^https?://') {
          # Windows PowerShell on an older .NET may not offer TLS 1.2 (3072) unless asked; 0 = the system's choice.
          $tls = [int][Net.ServicePointManager]::SecurityProtocol
          if ($tls -ne 0 -and -not ($tls -band 3072)) { [Net.ServicePointManager]::SecurityProtocol = $tls -bor 3072 }
          Invoke-WebRequest -Uri "$base/$file" -OutFile $zip -UseBasicParsing
        } else {
          Copy-Item -LiteralPath (Join-Path $base $file) -Destination $zip
        }
      } catch { throw "could not download $base/$file ($($_.Exception.Message))" }
      $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
      $want = $assets[$target]
      if ($got -ne $want) {
        throw "checksum mismatch for $file (expected $want, got $got): the download is damaged or not the published file; nothing was installed"
      }

      # Unpack beside the target (same volume), check that it runs here, then swap by renaming.
      $stage = New-StageName
      New-Item -ItemType Directory -Path $stage | Out-Null
      try { Add-Type -AssemblyName System.IO.Compression.FileSystem } catch { }
      try { [IO.Compression.ZipFile]::ExtractToDirectory($zip, $stage) } catch { throw "could not unpack $file ($($_.Exception.Message))" }
      $new = Join-Path $stage "sgw-$version-$target"
      foreach ($f in 'runtime\node.exe', 'bin\sgw.cmd', 'bin\synacl-gateway.cmd', 'lib\bin\synacl-gateway.js', 'install-method') {
        if (-not (Test-Path -LiteralPath (Join-Path $new $f))) { throw "$file does not contain a synacl-gateway build (no $f)" }
      }
      $ran = Invoke-Quiet (Join-Path $new 'bin\sgw.cmd') @('--version')
      if ($ran.code -ne 0) { throw "the bundled Node.js does not run on this system: $($ran.text)" }
      if ($ran.text -ne $version) { throw "the unpacked build says it is version ""$($ran.text)"", not $version" }

      $old = $null
      $hadOld = Test-Path -LiteralPath $prefix
      if ($hadOld) {
        if (Test-Path -LiteralPath (Join-Path $bin 'sgw.cmd')) {
          $previous = Invoke-Quiet (Join-Path $bin 'sgw.cmd') @('--version')
          if ($previous.code -eq 0 -and $previous.text -match '^\d+\.\d+\.\d+\S*$') { $old = $previous.text }
        }
        try { Move-Item -LiteralPath $prefix -Destination (Join-Path $stage 'previous') } catch {
          throw "could not move $prefix aside ($($_.Exception.Message)); if synacl-gateway is running, stop it, then run this again. The installed version is unchanged"
        }
        try { Move-Item -LiteralPath $new -Destination $prefix } catch {
          $why = $_.Exception.Message
          try { Move-Item -LiteralPath (Join-Path $stage 'previous') -Destination $prefix } catch { }
          throw "could not move the new version into $prefix ($why); the previous version is still there"
        }
      } else {
        Move-Item -LiteralPath $new -Destination $prefix
      }
      Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $stage) { Warn "could not delete all of $stage (the previous version); delete it yourself" }
      $stage = $null

      if (-not $hadOld) { Say "Installed synacl-gateway $version in $prefix" }
      elseif (-not $old) { Say "Installed synacl-gateway $version in $prefix, replacing the previous copy" }
      elseif ($old -eq $version) { Say "Reinstalled synacl-gateway $version in $prefix" }
      else { Say "Upgraded synacl-gateway from $old to $version in $prefix" }
      Say "Commands: $bin\sgw.cmd, $bin\synacl-gateway.cmd"

      $entries = @(Get-UserPathEntries)
      if (-not @($entries | Where-Object { Test-SamePath $_ $bin }).Count) {
        Set-UserPathEntries ($entries + $bin)
        Say "Added $bin to your user PATH (terminals opened from now on find sgw)"
      }
      # This session too: after irm | iex, sgw works in this window right away.
      if (-not @($env:Path -split ';' | Where-Object { $_ -and (Test-SamePath $_ $bin) }).Count) {
        $env:Path = (@($env:Path.TrimEnd(';'), $bin) | Where-Object { $_ }) -join ';'
      }
      foreach ($name in 'sgw', 'synacl-gateway') {
        $first = @(Get-Command $name -CommandType Application -ErrorAction SilentlyContinue) | Select-Object -First 1
        if ($first -and -not $first.Path.StartsWith("$bin\", [StringComparison]::OrdinalIgnoreCase)) {
          Warn "$($first.Path) comes first on PATH, so ""$name"" runs that copy (an npm install? npm rm -g synacl-gateway)"
        }
      }

      if (-not $hadOld) {
        Say ''
        Say 'Next:'
        Say '  link this machine to your Synacl account:   sgw login'
        Say '  run it:                                      sgw run'
        Say "  keep it running at sign-in or start-up:      $docsUrl"
      }
    }
  } catch {
    $failure = $_.Exception.Message
  } finally {
    foreach ($dir in @($tmp, $stage)) {
      if ($dir -and (Test-Path -LiteralPath $dir)) { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
    }
  }
  if ($failure) {
    Write-Host "error: $failure" -ForegroundColor Red
    if ($fromFile) { exit 1 }
    $global:LASTEXITCODE = 1
    return
  }
  $global:LASTEXITCODE = 0
}

Install-SynaclGateway -Uninstall:$Uninstall -Purge:$Purge
