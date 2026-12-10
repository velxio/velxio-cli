# Tests install.ps1 the way a person runs it: its text handed to
# Invoke-Expression inside a live session, which is what
# `irm https://velxio.dev/ci/install.ps1 | iex` does.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test-install.ps1   # Windows PowerShell 5.1
#   pwsh -NoProfile -File scripts\test-install.ps1                                  # PowerShell 7
#
# Run it under both: the two editions differ exactly where an installer
# lives (web requests, redirects, native commands). -Pin v1.2.3 installs
# that version instead of the latest.
#
# It downloads the real release from github.com (the /releases/latest
# redirect, the zip and SHA256SUMS: no API call) into a directory of its own under the profile.
# The user PATH is changed while it runs and put back at the end, as is
# everything else it touches. Windows only; scripts/test-install.sh is the
# Linux and macOS twin.
param([string]$Pin = '')

$ErrorActionPreference = 'Stop'

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  Write-Host 'test-install.ps1: Windows only (install.ps1 is the Windows installer); run scripts/test-install.sh here'
  exit 2
}

$Root = Split-Path -Parent $PSScriptRoot
$InstallerPath = Join-Path $Root 'install.ps1'
$InstallerText = Get-Content -Raw $InstallerPath
$Self = (Get-Process -Id $PID).Path
$Edition = "PowerShell $($PSVersionTable.PSVersion)"

$script:Failed = 0
function Pass([string]$Message) { Write-Host "  ok   $Message" }
function Fail([string]$Message) { $script:Failed++; Write-Host "  FAIL $Message" }
function Check([bool]$Condition, [string]$Message) { if ($Condition) { Pass $Message } else { Fail $Message } }
function Section([string]$Name) { Write-Host $Name }

function Get-UserPathRaw {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (-not $key) { return '' }
  try { return [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } finally { $key.Close() }
}
function Get-UserPathKind {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (-not $key) { return $null }
  try {
    if (@($key.GetValueNames()) -contains 'Path') { return $key.GetValueKind('Path') }
    return $null
  } finally { $key.Close() }
}
# Writes the user PATH as the registry holds it (a kind of $null removes it).
function Set-UserPathRaw([string]$Value, $Kind) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  try {
    if ($null -eq $Kind) { $key.DeleteValue('Path', $false) } else { $key.SetValue('Path', $Value, $Kind) }
  } finally { $key.Close() }
}
function Count-PathEntry([string]$PathValue, [string]$Dir) {
  $want = $Dir.TrimEnd('\')
  return @(($PathValue -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ieq $want) }).Count
}
function Remove-PathEntry([string]$PathValue, [string]$Dir) {
  $want = $Dir.TrimEnd('\')
  return (@(($PathValue -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ine $want) }) -join ';')
}
# Runs a native command with stderr folded in, and returns its lines as
# text. Windows PowerShell turns stderr lines into error records, which stop
# the script under 'Stop': the preference is lowered for the call only.
function Invoke-Native([string[]]$Lines, [string[]]$Arguments) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Lines) { $out = $Lines | & $Self @Arguments 2>&1 } else { $out = & $Self @Arguments 2>&1 }
    return @($out | ForEach-Object { "$_" })
  } finally {
    $ErrorActionPreference = $old
  }
}

# Under the profile and not under TEMP: on a CI runner TEMP is a short name
# (C:\Users\RUNNER~1\...), and the same directory would then have two spellings.
$Work = Join-Path $HOME ('.velxio-install-test-' + [System.Guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $Work | Out-Null
$BinOne = Join-Path $Work 'one\bin'
$BinTwo = Join-Path $Work 'two\bin'
$BinThree = Join-Path $Work 'three\bin'
$BinFour = Join-Path $Work 'four\bin'
$Sentinel = '%USERPROFILE%\velxio-install-test-sentinel'

$SavedUserPath = Get-UserPathRaw
$SavedUserPathKind = Get-UserPathKind
$SavedSessionPath = $env:Path
$SavedEnv = @{}
foreach ($name in 'VELXIO_CLI_VERSION', 'VELXIO_CLI_BIN_DIR', 'VELXIO_CLI_NO_MODIFY_PATH', 'VELXIO_CLI_DOWNLOAD_BASE') {
  $SavedEnv[$name] = [System.Environment]::GetEnvironmentVariable($name, 'Process')
  [System.Environment]::SetEnvironmentVariable($name, $null, 'Process')
}

Write-Host "test-install.ps1 under $Edition ($Self)"

try {
  # An entry with a variable in it: the installer must hand it back as it is.
  $withSentinel = if ($SavedUserPath) { "$Sentinel;$SavedUserPath" } else { $Sentinel }
  Set-UserPathRaw $withSentinel ([Microsoft.Win32.RegistryValueKind]::ExpandString)

  # -------------------------------------------------------------------------
  Section 'static: no GitHub API, no exit, one block'
  $code = ($InstallerText -split "`r?`n" | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"
  Check ($InstallerText -notmatch 'api\.github\.com') 'install.ps1 never names api.github.com'
  Check ($code -notmatch '\bexit\b') 'install.ps1 has no exit statement (it would close the window of the person who ran it)'
  Check ($code.TrimStart().StartsWith('& {') -and $code.TrimEnd().EndsWith('}')) 'all of it sits in one & { } block'

  # -------------------------------------------------------------------------
  Section 'irm | iex: the command works in the same session, and the session is left as it was'
  $env:VELXIO_CLI_BIN_DIR = $BinOne
  if ($Pin) { $env:VELXIO_CLI_VERSION = $Pin }
  $protocolBefore = [System.Net.ServicePointManager]::SecurityProtocol
  # Values the installer does not use itself, so a leak shows.
  $ErrorActionPreference = 'Continue'
  $ProgressPreference = 'Continue'
  $threw = $null
  try { Invoke-Expression $InstallerText } catch { $threw = $_ }
  $eapAfter = $ErrorActionPreference
  $progressAfter = $ProgressPreference
  $ErrorActionPreference = 'Stop'

  Check ($null -eq $threw) "the install succeeded$(if ($threw) { ": $threw" })"
  Check ($eapAfter -eq 'Continue') "`$ErrorActionPreference is unchanged (now: $eapAfter)"
  Check ($progressAfter -eq 'Continue') "`$ProgressPreference is unchanged (now: $progressAfter)"
  Check ([System.Net.ServicePointManager]::SecurityProtocol -eq $protocolBefore) 'the TLS setting of the process is unchanged'
  $leakedVariables = @(Get-Variable -Name Repo, BinDir, Asset, Tmp, Exe, DownloadBase, Base, arch -ErrorAction SilentlyContinue)
  Check ($leakedVariables.Count -eq 0) "none of the installer's variables are left in the session$(if ($leakedVariables.Count) { ': ' + (($leakedVariables | ForEach-Object { $_.Name }) -join ', ') })"
  $leakedFunctions = @(Get-Command Test-PathEntry, Get-RedirectTarget -ErrorAction SilentlyContinue)
  Check ($leakedFunctions.Count -eq 0) "none of the installer's functions are left in the session"

  $exeOne = Join-Path $BinOne 'velxio-cli.exe'
  Check (Test-Path $exeOne) "installed $exeOne"
  $found = Get-Command velxio-cli -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  Check ($found -and ($found.Path -ieq $exeOne)) "velxio-cli resolves in this session to $(if ($found) { $found.Path } else { 'nothing' })"
  $said = ''
  if ($found) { $said = [string](velxio-cli version) }
  Check ($said -match '\Avelxio-cli [0-9]+\.[0-9]+\.[0-9]+\z') "velxio-cli version answers: $said"
  if ($Pin) { Check ($said -eq "velxio-cli $($Pin.TrimStart('v'))") "it is the pinned version $Pin" }
  Check ((Count-PathEntry (Get-UserPathRaw) $BinOne) -eq 1) 'the user PATH holds the directory once'
  Check ((Get-UserPathRaw).Contains($Sentinel)) 'an entry with %USERPROFILE% in the user PATH came back unexpanded'
  Check ((Get-UserPathKind) -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) "the user PATH is still an expandable value in the registry (kind: $(Get-UserPathKind))"

  # -------------------------------------------------------------------------
  Section 'a second install: both PATHs still hold the directory once'
  $threw = $null
  try { Invoke-Expression $InstallerText } catch { $threw = $_ }
  Check ($null -eq $threw) "the install succeeded$(if ($threw) { ": $threw" })"
  Check ((Count-PathEntry (Get-UserPathRaw) $BinOne) -eq 1) "the user PATH holds the directory once (found $(Count-PathEntry (Get-UserPathRaw) $BinOne))"
  Check ((Count-PathEntry $env:Path $BinOne) -eq 1) "the session PATH holds the directory once (found $(Count-PathEntry $env:Path $BinOne))"
  Check ((Get-UserPathRaw).Contains($Sentinel)) 'the %USERPROFILE% entry is still unexpanded'

  # -------------------------------------------------------------------------
  Section 'VELXIO_CLI_NO_MODIFY_PATH: installed, both PATHs left alone'
  $env:VELXIO_CLI_BIN_DIR = $BinTwo
  $env:VELXIO_CLI_NO_MODIFY_PATH = '1'
  $threw = $null
  try { Invoke-Expression $InstallerText } catch { $threw = $_ }
  Check ($null -eq $threw) "the install succeeded$(if ($threw) { ": $threw" })"
  Check (Test-Path (Join-Path $BinTwo 'velxio-cli.exe')) 'the binary is there'
  Check ((Count-PathEntry (Get-UserPathRaw) $BinTwo) -eq 0) 'the user PATH does not hold the directory'
  Check ((Count-PathEntry $env:Path $BinTwo) -eq 0) 'the session PATH does not hold the directory'
  $env:VELXIO_CLI_NO_MODIFY_PATH = $null

  # -------------------------------------------------------------------------
  Section 'no VELXIO_CLI_BIN_DIR: the default $HOME\.velxio\bin; and VELXIO_CLI_NO_MODIFY_PATH=0 is not "set"'
  $defaultRoot = Join-Path $HOME '.velxio'
  $defaultDir = Join-Path $defaultRoot 'bin'
  $defaultExe = Join-Path $defaultDir 'velxio-cli.exe'
  if (Test-Path $defaultExe) {
    Write-Host "  skipped: $defaultExe is a real install, which this test does not touch"
  } else {
    $hadDir = Test-Path $defaultDir
    $hadRoot = Test-Path $defaultRoot
    $env:VELXIO_CLI_BIN_DIR = $null
    $env:VELXIO_CLI_NO_MODIFY_PATH = '0'
    try {
      $threw = $null
      try { Invoke-Expression $InstallerText } catch { $threw = $_ }
      Check ($null -eq $threw) "the install succeeded$(if ($threw) { ": $threw" })"
      Check (Test-Path $defaultExe) "installed $defaultExe"
      Check ((Count-PathEntry (Get-UserPathRaw) $defaultDir) -eq 1) "the user PATH holds $defaultDir once (found $(Count-PathEntry (Get-UserPathRaw) $defaultDir))"
      Check ((Count-PathEntry $env:Path $defaultDir) -eq 1) "the session PATH holds it once (found $(Count-PathEntry $env:Path $defaultDir))"
      $saidDefault = ''
      if (Test-Path $defaultExe) { $saidDefault = [string](& $defaultExe version) }
      Check ($saidDefault -match '\Avelxio-cli [0-9]+\.[0-9]+\.[0-9]+\z') "it answers: $saidDefault"
    } finally {
      # Tidy even on a throwaway runner: the binary, the directories this
      # case made, and the PATH entry in the registry and in the session.
      $env:VELXIO_CLI_NO_MODIFY_PATH = $null
      Remove-Item -Force $defaultExe -ErrorAction SilentlyContinue
      if (-not $hadDir) { Remove-Item -Recurse -Force $defaultDir -ErrorAction SilentlyContinue }
      if ((-not $hadRoot) -and (Test-Path $defaultRoot) -and (@(Get-ChildItem -Force $defaultRoot).Count -eq 0)) { Remove-Item -Force $defaultRoot -ErrorAction SilentlyContinue }
      $kindNow = Get-UserPathKind
      if ($null -ne $kindNow) { Set-UserPathRaw (Remove-PathEntry (Get-UserPathRaw) $defaultDir) $kindNow }
      $env:Path = Remove-PathEntry $env:Path $defaultDir
    }
    Check ((Count-PathEntry (Get-UserPathRaw) $defaultDir) -eq 0) 'the user PATH entry of this case is gone again'
  }

  # -------------------------------------------------------------------------
  Section 'a failed install: an error to catch, nothing installed, the session as it was'
  $env:VELXIO_CLI_BIN_DIR = $BinFour
  foreach ($case in @(
      @{ Version = 'v1/../x'; Expect = 'the version must look like v1.2.3' },
      @{ Version = 'v0.0.0'; Expect = 'cannot download' })) {
    $env:VELXIO_CLI_VERSION = $case.Version
    $ErrorActionPreference = 'Continue'
    $threw = $null
    try { Invoke-Expression $InstallerText } catch { $threw = $_ }
    $eapAfter = $ErrorActionPreference
    $ErrorActionPreference = 'Stop'
    Check (($null -ne $threw) -and ("$threw".Contains($case.Expect))) "version $($case.Version): the error says '$($case.Expect)' (got: $threw)"
    Check ($eapAfter -eq 'Continue') "version $($case.Version): `$ErrorActionPreference is unchanged (now: $eapAfter)"
  }
  Check (-not (Test-Path (Join-Path $BinFour 'velxio-cli.exe'))) 'nothing was installed'
  Check ((Count-PathEntry (Get-UserPathRaw) $BinFour) -eq 0) 'the user PATH does not hold the directory'
  $env:VELXIO_CLI_VERSION = $null
  if ($Pin) { $env:VELXIO_CLI_VERSION = $Pin }

  # -------------------------------------------------------------------------
  Section 'typed at a prompt: a failed install leaves the window open, the next one works'
  # -Command - reads statements from standard input one by one, as a prompt does.
  $quoted = $InstallerPath.Replace("'", "''")
  $goodVersion = if ($Pin) { "'$Pin'" } else { '$null' }
  $lines = @(
    "`$env:VELXIO_CLI_BIN_DIR = '$($BinThree.Replace("'", "''"))'",
    "`$env:VELXIO_CLI_VERSION = 'v1/../x'",
    "Get-Content -Raw '$quoted' | Invoke-Expression",
    "Write-Output ('after-failure EAP=' + `$ErrorActionPreference)",
    "`$env:VELXIO_CLI_VERSION = $goodVersion",
    "Get-Content -Raw '$quoted' | Invoke-Expression",
    "velxio-cli version",
    "Write-Output ('after-install EAP=' + `$ErrorActionPreference)"
  )
  $out = Invoke-Native $lines @('-NoProfile', '-NonInteractive', '-Command', '-')
  $joined = $out -join "`n"
  # Whitespace folded: Windows PowerShell wraps error text at the console width.
  Check (($joined -replace '\s+', ' ').Contains('the version must look like')) 'the failure printed its reason'
  Check ($joined.Contains('after-failure EAP=Continue')) 'the session went on after the failure, preference unchanged'
  Check ($joined -match '(?m)^velxio-cli [0-9]+\.[0-9]+\.[0-9]+\s*$') 'velxio-cli version answered on the line after the install'
  Check ($joined.Contains('after-install EAP=Continue')) 'the preference is unchanged after the install'
  if ($script:Failed) { Write-Host ($out | ForEach-Object { "      | $_" } | Out-String) }

  # -------------------------------------------------------------------------
  Section 'run as a file (CI): the exit code tells'
  $env:VELXIO_CLI_BIN_DIR = $BinThree
  $out = Invoke-Native @() @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $InstallerPath)
  Check ($LASTEXITCODE -eq 0) "a good install exits 0 (got $LASTEXITCODE)"
  if ($LASTEXITCODE -ne 0) { Write-Host ($out | ForEach-Object { "      | $_" } | Out-String) }
  Check (($out -join "`n").Contains('next: velxio-cli login')) 'it ends with: next: velxio-cli login'
  $env:VELXIO_CLI_VERSION = 'v1/../x'
  $out = Invoke-Native @() @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $InstallerPath)
  Check ($LASTEXITCODE -ne 0) "a failed install exits with an error code (got $LASTEXITCODE)"
} finally {
  $ErrorActionPreference = 'Stop'
  Set-UserPathRaw $SavedUserPath $SavedUserPathKind
  $env:Path = $SavedSessionPath
  foreach ($name in $SavedEnv.Keys) { [System.Environment]::SetEnvironmentVariable($name, $SavedEnv[$name], 'Process') }
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}

Write-Host ''
if ($script:Failed -eq 0) {
  Write-Host "test-install.ps1: all checks passed under $Edition"
  exit 0
}
Write-Host "test-install.ps1: $($script:Failed) check(s) failed under $Edition"
exit 1
