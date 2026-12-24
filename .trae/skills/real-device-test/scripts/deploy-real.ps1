<#
  deploy-real.ps1 - Build/package memora-vscode, replace the REAL installed
  extension, and restart (or launch) VS Code for real-device verification.

  This is the single entry point for the "installed-state" path of
  real-device-test. It never edits files under ~/.vscode/extensions by hand:
  VS Code's extension installer is the single source of truth for both the
  extension directory and extensions.json.

  Usage:
    .\deploy-real.ps1 -Workspace 'F:\zooique\memora'
    .\deploy-real.ps1                       # launch VS Code, restore last workspace
    .\deploy-real.ps1 -SkipBuild            # deploy the existing vsix
    .\deploy-real.ps1 -SkipRestart          # deploy only, leave VS Code closed

  Notes:
    - VS Code is closed gently (WM_CLOSE). If it does not exit within
      -CloseTimeoutSec, the script fails instead of force-killing, so that
      SQLite WAL and .memora locks are not corrupted.
    - This script prepares the environment only. It does not decide pass/fail
      of any test case; cases and evidence rules live in ../SKILL.md.
#>
param(
  [string]$Workspace = '',
  [string]$RepoRoot = '',
  [string]$VsixPath = '',
  [switch]$SkipBuild,
  [switch]$SkipRestart,
  [int]$CloseTimeoutSec = 40,
  [int]$StartTimeoutSec = 90
)

$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class RealDeployWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

  public static List<string> AllVisible() {
    var list = new List<string>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        var sb = new StringBuilder(512);
        GetWindowText(h, sb, 512);
        string t = sb.ToString();
        if (t.Length > 0) {
          uint pid; GetWindowThreadProcessId(h, out pid);
          list.Add(h.ToInt64().ToString() + "\t" + pid + "\t" + t);
        }
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static List<long> CloseCodeWindows() {
    var closed = new List<long>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        var sb = new StringBuilder(512);
        GetWindowText(h, sb, 512);
        string t = sb.ToString();
        if (t.Contains("Visual Studio Code")) {
          PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
          closed.Add(h.ToInt64());
        }
      }
      return true;
    }, IntPtr.Zero);
    return closed;
  }
}
"@

function Get-CodeWindows {
  return @([RealDeployWin]::AllVisible() | Where-Object { ($_ -split "`t")[2] -like '*Visual Studio Code*' })
}

# Windows PowerShell 5.1 treats stderr from native commands as ErrorRecords;
# under ErrorActionPreference=Stop, a harmless Node deprecation warning from
# `code` aborts the whole deploy. Native calls go through this helper so that
# stderr is captured, echoed, and only a non-zero exit code is fatal.
function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$File,
    [string[]]$NativeArgs = @(),
    [switch]$Quiet
  )
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $lines = @(& $File @NativeArgs 2>&1 | ForEach-Object { [string]$_ })
    $nativeExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  if (-not $Quiet) { $lines | ForEach-Object { Write-Output $_ } }
  if ($nativeExit -ne 0) {
    throw "native command failed (exit=$nativeExit): $File $($NativeArgs -join ' ')"
  }
  return $lines
}

if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
}
$hostDir = Join-Path $RepoRoot 'hosts\memora-vscode'
if (-not (Test-Path -LiteralPath (Join-Path $hostDir 'package.json'))) {
  throw "RepoRoot resolved incorrectly: $RepoRoot (expected hosts/memora-vscode/package.json)"
}
if (-not $VsixPath) { $VsixPath = Join-Path $hostDir 'memora-vscode.vsix' }
if ($Workspace -and -not (Test-Path -LiteralPath $Workspace)) {
  throw "Workspace does not exist: $Workspace"
}
$codeCmd = Get-Command code -ErrorAction Stop
$extJsonPath = Join-Path $HOME '.vscode\extensions\extensions.json'
if (-not (Test-Path -LiteralPath $extJsonPath)) {
  throw "Cannot find VS Code extensions.json: $extJsonPath"
}

$rootPosix = $RepoRoot.Replace('\', '/')
$commit = (Invoke-Native 'git' @('-C', $RepoRoot, 'rev-parse', '--short', 'HEAD') -Quiet | Select-Object -First 1).Trim()
$dirty = @(Invoke-Native 'git' @('-C', $RepoRoot, 'status', '--porcelain') -Quiet)
$kernelVer = (Invoke-Native 'node' @('-p', "require('$rootPosix/package.json').version") -Quiet | Select-Object -First 1).Trim()
$hostVer = (Invoke-Native 'node' @('-p', "require('$rootPosix/hosts/memora-vscode/package.json').version") -Quiet | Select-Object -First 1).Trim()

Write-Output '=== DEPLOY HEAD ==='
Write-Output "commit=$commit kernel=$kernelVer host=$hostVer dirty=$($dirty.Count)"
if ($dirty.Count -gt 0) { $dirty | ForEach-Object { Write-Output "  dirty: $_" } }
Write-Output "code_cli=$($codeCmd.Source)"
Write-Output "workspace=$Workspace"

Write-Output '=== STEP 1: CLOSE RUNNING VS CODE ==='
$beforeWindows = @([RealDeployWin]::AllVisible())
$beforeCode = @(Get-CodeWindows)
Write-Output "visible_windows=$($beforeWindows.Count) code_windows=$($beforeCode.Count)"
$beforeWindows | ForEach-Object { Write-Output "  before: $_" }
$procs = @(Get-Process -Name Code -ErrorAction SilentlyContinue)
if ($procs.Count -eq 0 -and $beforeCode.Count -eq 0) {
  Write-Output 'state=not-running'
} else {
  $closed = [RealDeployWin]::CloseCodeWindows()
  Write-Output "wm_close_sent=$($closed.Count)"
  $deadline = (Get-Date).AddSeconds($CloseTimeoutSec)
  while ((Get-Date) -lt $deadline) {
    $procs = @(Get-Process -Name Code -ErrorAction SilentlyContinue)
    $codeWins = @(Get-CodeWindows)
    if ($procs.Count -eq 0 -and $codeWins.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  }
  $procs = @(Get-Process -Name Code -ErrorAction SilentlyContinue)
  $codeWins = @(Get-CodeWindows)
  if ($procs.Count -gt 0 -or $codeWins.Count -gt 0) {
    Write-Output ('remaining_windows=' + (($codeWins) -join ' | '))
    throw "VS Code did not exit within ${CloseTimeoutSec}s. Close it manually and rerun; refusing to force-kill (locks/SQLite WAL)."
  }
  Write-Output 'state=closed'
}

if (-not $SkipBuild) {
  Write-Output '=== STEP 2: BUILD (kernel -> host package -> dist contract) ==='
  # The WorkBuddy NODE_OPTIONS shim wraps fs.rmSync through the recycle bin;
  # compile's rmSync('dist') then times out on hundreds of build artifacts.
  # Unset it for the build subtree only, matching the repo's env -u NODE_OPTIONS
  # rule, and restore it afterwards.
  $savedNodeOptions = $env:NODE_OPTIONS
  $env:NODE_OPTIONS = $null
  try {
    # The host bundle inlines kernel dist. Building only the host would ship a
    # stale kernel whenever src/ changed. Always build kernel first.
    Push-Location -LiteralPath $RepoRoot
    try {
      Invoke-Native 'npm' @('run', 'build:clean')
    } finally {
      Pop-Location
    }
    Push-Location -LiteralPath $hostDir
    try {
      # npm run package = compile + gen-changelog + nls/manifest guards + vsce
      # package + vsix-paths guard. vsce also triggers vscode:prepublish, so the
      # host is compiled twice; do not add another explicit compile call.
      Invoke-Native 'npm' @('run', 'package')
    } finally {
      Pop-Location
    }
    Push-Location -LiteralPath $RepoRoot
    try {
      Invoke-Native 'npm' @('run', 'verify:dist-contract')
    } finally {
      Pop-Location
    }
  } finally {
    $env:NODE_OPTIONS = $savedNodeOptions
  }
} else {
  Write-Output '=== STEP 2: BUILD (skipped) ==='
}
if (-not (Test-Path -LiteralPath $VsixPath)) { throw "VSIX missing: $VsixPath" }
$vsix = Get-Item -LiteralPath $VsixPath
$vsixHash = (Get-FileHash -LiteralPath $VsixPath -Algorithm SHA256).Hash
Write-Output "vsix=$($vsix.FullName) bytes=$($vsix.Length) mtime=$($vsix.LastWriteTime.ToString('o')) sha256=$vsixHash"

Write-Output '=== STEP 3: INSTALL INTO REAL VS CODE ==='
$extDataBefore = Get-Content -LiteralPath $extJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$entryBefore = @($extDataBefore | Where-Object { $_.identifier.id -eq 'zooique.memora-vscode' })[0]
$tsBefore = if ($entryBefore) { [int64]$entryBefore.metadata.installedTimestamp } else { 0 }
Write-Output "installed_timestamp_before=$tsBefore pinned_before=$($entryBefore.metadata.pinned)"

Invoke-Native $codeCmd.Source @('--install-extension', $VsixPath, '--force')

Write-Output '=== STEP 4: VERIFY WORLD STATE ==='
$extDataAfter = Get-Content -LiteralPath $extJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$entryAfter = @($extDataAfter | Where-Object { $_.identifier.id -eq 'zooique.memora-vscode' })[0]
if (-not $entryAfter) { throw 'extensions.json has no zooique.memora-vscode entry after install' }
$tsAfter = [int64]$entryAfter.metadata.installedTimestamp
$installDir = Join-Path $HOME ('.vscode\extensions\' + $entryAfter.relativeLocation)
$mainJs = Join-Path $installDir 'dist\extension\extension.js'
$pkgJson = Join-Path $installDir 'package.json'
if (-not (Test-Path -LiteralPath $mainJs)) { throw "Installed extension entry missing: $mainJs" }
if ($tsAfter -le $tsBefore) { throw "installedTimestamp did not advance ($tsBefore -> $tsAfter); install did not take effect" }
$jsItem = Get-Item -LiteralPath $mainJs
if ($jsItem.LastWriteTime -lt $vsix.LastWriteTime.AddSeconds(-5)) {
  throw "Installed extension.js is older than the vsix: $($jsItem.LastWriteTime) < $($vsix.LastWriteTime)"
}
$listed = @(Invoke-Native $codeCmd.Source @('--list-extensions', '--show-versions') -Quiet | Where-Object { $_ -like 'zooique.memora-vscode@*' })
Write-Output "installed_version=$($entryAfter.version) installed_timestamp_after=$tsAfter pinned_after=$($entryAfter.metadata.pinned)"
Write-Output "install_dir=$installDir"
Write-Output "extension.js bytes=$($jsItem.Length) mtime=$($jsItem.LastWriteTime.ToString('o'))"
Write-Output "package.json bytes=$((Get-Item -LiteralPath $pkgJson).Length)"
Write-Output "listed=$($listed -join ',')"
if ($listed.Count -ne 1) { throw 'code --list-extensions did not report exactly one zooique.memora-vscode entry' }

if ($SkipRestart) {
  Write-Output '=== STEP 5: RESTART (skipped) ==='
  exit 0
}

Write-Output '=== STEP 5: LAUNCH VS CODE ==='
if ($Workspace) { Invoke-Native $codeCmd.Source @($Workspace) } else { Invoke-Native $codeCmd.Source @() }
$startDeadline = (Get-Date).AddSeconds($StartTimeoutSec)
$afterWindows = @()
while ((Get-Date) -lt $startDeadline) {
  $afterWindows = @([RealDeployWin]::AllVisible())
  $codeWins = @($afterWindows | Where-Object { ($_ -split "`t")[2] -like '*Visual Studio Code*' })
  if ($codeWins.Count -gt 0) { break }
  Start-Sleep -Milliseconds 500
}
Write-Output "visible_windows_after=$($afterWindows.Count)"
$afterWindows | ForEach-Object { Write-Output "  after: $_" }
$codeWins = @($afterWindows | Where-Object { ($_ -split "`t")[2] -like '*Visual Studio Code*' })
if ($codeWins.Count -eq 0) {
  throw "No VS Code window appeared within ${StartTimeoutSec}s. See visible_windows_after for the positive control."
}
Write-Output '=== DEPLOY OK (environment ready; test cases not evaluated) ==='
