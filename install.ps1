# Installs velxio-cli into $HOME\.velxio\bin from the GitHub release assets.
#
#   irm https://velxio.dev/ci/install.ps1 | iex
#   $env:VELXIO_CLI_VERSION = 'v0.1.0'; irm ... | iex     # pin a version
#
# Downloads velxio-cli_v<ver>_Windows_64bit.zip, checks it against the
# release's SHA256SUMS, unzips it and puts the directory on PATH: the user
# PATH (every new window) and this session's, so `velxio-cli` works on the
# next line. Works in Windows PowerShell 5.1 and in PowerShell 7.
#
#   $env:VELXIO_CLI_BIN_DIR = 'D:\tools\bin'     install there instead
#   $env:VELXIO_CLI_NO_MODIFY_PATH = '1'         leave both PATHs alone (1, true or yes;
#                                                anything else, 0 included, is not set)
#
# `irm | iex` runs this text inside your own session. So all of it sits in
# one `& { ... }` block: the preferences it sets, its variables and its
# functions end with the block, and an error is thrown (never `exit`, which
# would close your window). What it changes on purpose: the two PATHs.
#
# The latest version is read from the redirect of
# https://github.com/velxio/velxio-cli/releases/latest, never from the GitHub
# API, whose anonymous limit (60 calls an hour per address) one classroom
# uses up.
& {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell draws a progress bar per chunk, which makes a download
  # several times slower.
  $ProgressPreference = 'SilentlyContinue'

  $Repo = 'velxio/velxio-cli'

  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    throw 'install.ps1: this is the Windows installer; on Linux and macOS use: curl -fsSL https://velxio.dev/ci/install.sh | sh'
  }

  # A 32-bit PowerShell on 64-bit Windows says x86 in PROCESSOR_ARCHITECTURE;
  # PROCESSOR_ARCHITEW6432 then holds the machine's own.
  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  if ($arch -ne 'AMD64' -and $arch -ne 'ARM64') { throw "install.ps1: unsupported CPU $arch (only x64 builds are published)" }

  # Is <Dir> one of the entries of a PATH value? Windows compares without
  # case, and a trailing backslash names the same directory.
  function Test-PathEntry([string]$PathValue, [string]$Dir) {
    $want = $Dir.TrimEnd('\')
    foreach ($entry in ($PathValue -split ';')) {
      if ($entry -and ($entry.Trim().TrimEnd('\') -ieq $want)) { return $true }
    }
    return $false
  }

  # Where does <Url> redirect to? One HEAD request that is not followed, the
  # same call in both PowerShell editions (Invoke-WebRequest treats an
  # unfollowed redirect differently in each).
  function Get-RedirectTarget([string]$Url) {
    $request = [System.Net.WebRequest]::Create($Url)
    $request.Method = 'HEAD'
    $request.AllowAutoRedirect = $false
    $request.UserAgent = 'velxio-cli-install'
    $request.Timeout = 30000
    $response = $null
    try {
      $response = $request.GetResponse()
    } catch {
      # Some runtimes raise on a 3xx that is not followed: the answer is then
      # on the exception.
      $inner = $_.Exception
      while ($inner -and -not ($inner -is [System.Net.WebException])) { $inner = $inner.InnerException }
      if ($inner -and $inner.Response) { $response = $inner.Response } else { throw }
    }
    try {
      return [string]$response.Headers['Location']
    } finally {
      $response.Close()
    }
  }

  $BinDir = if ($env:VELXIO_CLI_BIN_DIR) { $env:VELXIO_CLI_BIN_DIR } else { Join-Path $HOME '.velxio\bin' }
  # Absolute, against the PowerShell location: it goes into PATH.
  $BinDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BinDir)
  $Version = $env:VELXIO_CLI_VERSION

  # Windows PowerShell on an older .NET offers TLS 1.0 only, which github.com
  # refuses. The setting belongs to the whole process, so it is put back.
  $oldProtocol = [System.Net.ServicePointManager]::SecurityProtocol
  $Tmp = $null
  try {
    if (([int]$oldProtocol -ne 0) -and (([int]$oldProtocol -band [int][System.Net.SecurityProtocolType]::Tls12) -eq 0)) {
      [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]([int]$oldProtocol -bor [int][System.Net.SecurityProtocolType]::Tls12)
    }

    if (-not $Version) {
      # https://github.com/<repo>/releases/latest answers a redirect to
      # .../releases/tag/vX.Y.Z.
      $target = Get-RedirectTarget "https://github.com/$Repo/releases/latest"
      if ($target -notmatch '/releases/tag/([^/?#]+)\z') { throw "install.ps1: cannot resolve the latest release (https://github.com/$Repo/releases/latest did not redirect to a tag); set `$env:VELXIO_CLI_VERSION = 'v1.2.3' and try again" }
      $Version = $Matches[1]
    }
    if (-not $Version.StartsWith('v')) { $Version = "v$Version" }
    # Digits and dots only: the version is part of the download URL, and a "/"
    # or ".." in it would point the download, SHA256SUMS included, elsewhere.
    if ($Version -cnotmatch '\Av[0-9][0-9.]*\z') { throw "install.ps1: the version must look like v1.2.3 (VELXIO_CLI_VERSION or the latest release)" }

    $Asset = "velxio-cli_${Version}_Windows_64bit.zip"
    # VELXIO_CLI_DOWNLOAD_BASE stands in for https://github.com/<repo>/releases/download,
    # for the release smoke only: it installs the assets it is about to publish
    # from a loopback server. SHA256SUMS comes from the same place as the zip, so
    # the checksum proves nothing about a base someone else chose: anything but
    # http://127.0.0.1:<port>[/<path>] is refused (scripts/smoke-compiled.ts and
    # test/install.test.ts check that).
    $DownloadBase = "https://github.com/$Repo/releases/download"
    if ($env:VELXIO_CLI_DOWNLOAD_BASE) {
      if ($env:VELXIO_CLI_DOWNLOAD_BASE -cnotmatch '\Ahttp://127\.0\.0\.1:[0-9]+(/[A-Za-z0-9._~/-]*)?\z') {
        throw 'install.ps1: VELXIO_CLI_DOWNLOAD_BASE is only for the release smoke and must be http://127.0.0.1:<port>/<path>; unset it to install from GitHub'
      }
      $DownloadBase = $env:VELXIO_CLI_DOWNLOAD_BASE
    }
    $Base = "$DownloadBase/$Version"
    $Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("velxio-cli-" + [System.Guid]::NewGuid().ToString('n'))
    New-Item -ItemType Directory -Path $Tmp | Out-Null

    Write-Host "downloading $Asset"
    try {
      Invoke-WebRequest -Uri "$Base/$Asset" -OutFile (Join-Path $Tmp $Asset) -UseBasicParsing
      Invoke-WebRequest -Uri "$Base/SHA256SUMS" -OutFile (Join-Path $Tmp 'SHA256SUMS') -UseBasicParsing
    } catch {
      # The message of the exception, not the error record: that one can be
      # the whole HTML page of a 404.
      throw "install.ps1: cannot download $Asset from $Base (is $Version a published release?): $($_.Exception.Message)"
    }

    $line = @(Get-Content (Join-Path $Tmp 'SHA256SUMS') | Where-Object { $_ -match "\s$([regex]::Escape($Asset))$" })
    if ($line.Count -lt 1) { throw "install.ps1: $Asset is not listed in SHA256SUMS" }
    $expected = ($line[0] -split '\s+')[0].ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $Tmp $Asset)).Hash.ToLower()
    if ($expected -ne $actual) { throw "install.ps1: SHA256 mismatch for $Asset (expected $expected, got $actual)" }

    # Only now, with a verified download in hand, is anything outside $Tmp touched.
    $Exe = Join-Path $BinDir 'velxio-cli.exe'
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    Expand-Archive -Path (Join-Path $Tmp $Asset) -DestinationPath (Join-Path $Tmp 'unpacked') -Force
    Copy-Item (Join-Path $Tmp 'unpacked\velxio-cli.exe') $Exe -Force

    $installed = & $Exe version
    if ($LASTEXITCODE -ne 0 -or -not $installed) { throw "install.ps1: $Exe was installed but does not start (it returned $LASTEXITCODE)" }
    Write-Host "installed $installed to $Exe"
    if ($arch -eq 'ARM64') { Write-Host 'note: this is the x64 build; Windows on ARM runs it through its x64 emulation' }

    # 1, true or yes: a 0 or a false someone exported must not switch it on.
    $noModifyPath = @('1', 'true', 'yes') -contains ([string]$env:VELXIO_CLI_NO_MODIFY_PATH).Trim()
    if ($noModifyPath) {
      if (-not (Test-PathEntry $env:Path $BinDir)) {
        Write-Host ''
        Write-Host "$BinDir is not on your PATH (VELXIO_CLI_NO_MODIFY_PATH is set). For this window:"
        Write-Host "  `$env:Path = '$BinDir;' + `$env:Path"
      }
    } else {
      # The user PATH, for every window opened from now on. Read and written
      # in the registry itself, unexpanded and with the kind it has:
      # [Environment]::SetEnvironmentVariable would expand an entry like
      # %USERPROFILE%\bin and store the whole value as plain text.
      $changed = $false
      $viaRegistry = $false
      try {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        if ($key) {
          try {
            $userPath = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if (-not (Test-PathEntry $userPath $BinDir)) {
              $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
              if (@($key.GetValueNames()) -contains 'Path') { $kind = $key.GetValueKind('Path') }
              $newUserPath = if ($userPath) { "$BinDir;$userPath" } else { $BinDir }
              $key.SetValue('Path', $newUserPath, $kind)
              $changed = $true
            }
            $viaRegistry = $true
          } finally {
            $key.Close()
          }
        }
      } catch {
        $viaRegistry = $false
      }
      if ($viaRegistry) {
        if ($changed) {
          # Programs that are running learn of a new PATH from a broadcast,
          # which the registry does not send. Setting and removing a variable
          # of our own through .NET sends it.
          $marker = 'VELXIO_CLI_INSTALL_' + [System.Guid]::NewGuid().ToString('n')
          [System.Environment]::SetEnvironmentVariable($marker, '1', 'User')
          [System.Environment]::SetEnvironmentVariable($marker, $null, 'User')
        }
      } else {
        # No registry access: the plain way, which is still a working PATH.
        $userPath = [string][System.Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not (Test-PathEntry $userPath $BinDir)) {
          $newUserPath = if ($userPath) { "$BinDir;$userPath" } else { $BinDir }
          [System.Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
          $changed = $true
        }
      }
      # This session, so the command works on the next line.
      if (-not (Test-PathEntry $env:Path $BinDir)) {
        $env:Path = "$BinDir;$env:Path"
        $changed = $true
      }
      if ($changed) { Write-Host "added $BinDir to your PATH (this window and every new one)" }

      $first = Get-Command velxio-cli -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($first -and ($first.Path -ine $Exe)) {
        Write-Host "note: another velxio-cli comes first on your PATH: $($first.Path) (remove it, or run $Exe)"
      }
    }
    Write-Host 'next: velxio-cli login'
  } finally {
    [System.Net.ServicePointManager]::SecurityProtocol = $oldProtocol
    if ($Tmp) { Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue }
  }
}
