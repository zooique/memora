<#
  win-ui.ps1 - Win32 GUI driver for headless real-device verification on Windows.

  Why this file exists: during the 2026-12-22 real-device batch the same GUI
  primitives were re-invented three times in %TEMP% (shot / act / focus / palette /
  enumwins). That cost two wrong-target episodes (DevTools stealing focus, a paste
  that silently did nothing). This is the single entry point.

  Rules of use (see ../SKILL.md):
    - Always locate a window by title with -Action list first; never trust
      Get-Process MainWindowTitle (a DevTools child window hijacks it).
    - Confirm every step with -Action shot before asserting anything.
    - This script only drives input and captures pixels; it never decides pass/fail.

  Examples:
    .\win-ui.ps1 -Action list
    .\win-ui.ps1 -Action palette -TitleLike "memora_test - Visual Studio Code" -Text "Developer: Reload Window"
    .\win-ui.ps1 -Action keys -Text enter
    .\win-ui.ps1 -Action run -TitleLike "memora_test - Visual Studio Code" -Text "Memora: open" -WaitMs 1500 -Shot "$env:TEMP\after.png"
    .\win-ui.ps1 -Action shot -Out "$env:TEMP\now.png" -X 1400 -Y 40 -W 520 -H 1000
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('list', 'find', 'focus', 'palette', 'run', 'keys', 'paste', 'click', 'shot', 'wait')]
  [string]$Action,
  [string]$TitleLike = '',
  [string]$Text = '',
  [int]$Hwnd = 0,
  [int]$X = 0, [int]$Y = 0, [int]$W = 0, [int]$H = 0,
  [string]$Out = '',
  [string]$Shot = '',
  [int]$WaitMs = 0,
  [switch]$All
)

$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WinUi {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  public static List<string> VisibleTitles() {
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

  public static long FindByTitle(string needle) {
    long found = 0;
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        var sb = new StringBuilder(512);
        GetWindowText(h, sb, 512);
        string t = sb.ToString();
        if (t.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) { found = h.ToInt64(); return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static bool Fg(long h) {
    IntPtr p = new IntPtr(h);
    ShowWindow(p, 9);
    // Windows foreground lock rejects SetForegroundWindow from a background
    // process. A synthetic Alt press unlocks it; AttachThreadInput covers the
    // case where another app keeps the foreground thread.
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    uint fgPid; uint fgTid = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
    uint curTid = GetCurrentThreadId();
    bool attached = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
    BringWindowToTop(p);
    SetForegroundWindow(p);
    if (attached) { AttachThreadInput(curTid, fgTid, false); }
    System.Threading.Thread.Sleep(350);
    return GetForegroundWindow().ToInt64() == h;
  }

  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(120);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(120);
  }

  public static void Press(byte vk) {
    keybd_event(vk, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
    keybd_event(vk, 0, 2, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
  }

  public static void Chord(byte[] vks) {
    foreach (var v in vks) { keybd_event(v, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(30); }
    for (int i = vks.Length - 1; i >= 0; i--) { keybd_event(vks[i], 0, 2, UIntPtr.Zero); System.Threading.Thread.Sleep(30); }
  }

  public static void Paste() { Chord(new byte[] { 0x11, 0x56 }); }
}
"@

[void][WinUi]::SetProcessDPIAware()

function Resolve-Target {
  param([int]$HwndArg, [string]$Needle)
  if ($HwndArg -gt 0) { return [int64]$HwndArg }
  if ([string]::IsNullOrWhiteSpace($Needle)) {
    throw 'need -Hwnd or -TitleLike'
  }
  $h = [WinUi]::FindByTitle($Needle)
  if ($h -eq 0) { throw "no visible window whose title contains: $Needle" }
  return $h
}

function Ensure-Fg {
  param([int]$HwndArg, [string]$TitleLike)
  $h = Resolve-Target -HwndArg $HwndArg -Needle $TitleLike
  if (-not [WinUi]::Fg($h)) {
    throw "failed to focus hwnd=$h title-match='$TitleLike'; refusing to send keys to the wrong window"
  }
  return $h
}

function Show-Screen {
  param([string]$Path, [int]$Sx, [int]$Sy, [int]$Sw, [int]$Sh)
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  if ($Sw -le 0) { $Sx = $b.X; $Sy = $b.Y; $Sw = $b.Width; $Sh = $b.Height }
  $bmp = New-Object System.Drawing.Bitmap($Sw, $Sh)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($Sx, $Sy, 0, 0, (New-Object System.Drawing.Size($Sw, $Sh)))
  $g.Dispose()
  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  "shot=$Path ${Sw}x${Sh}"
}

$comboMap = @{
  'enter'       = @(0x0D)
  'esc'         = @(0x1B)
  'tab'         = @(0x09)
  'up'          = @(0x26)
  'down'        = @(0x28)
  'f12'         = @(0x7B)
  'ctrl+shift+p' = @(0x11, 0x10, 0x50)
  'ctrl+v'      = @(0x11, 0x56)
  'ctrl+l'      = @(0x11, 0x4C)
  'ctrl+w'      = @(0x11, 0x57)
  'ctrl+shift+i' = @(0x11, 0x10, 0x49)
  'alt+f4'      = @(0x12, 0x73)
}

switch ($Action) {
  'list' {
    $rows = [WinUi]::VisibleTitles()
    if ($TitleLike) { $rows = $rows | Where-Object { ($_ -split "`t")[2] -like "*$TitleLike*" } }
    "windows=$($rows.Count)"
    $rows | ForEach-Object { $_ }
  }
  'find' {
    $h = Resolve-Target -HwndArg $Hwnd -Needle $TitleLike
    "hwnd=$h"
  }
  'focus' {
    $h = Ensure-Fg -HwndArg $Hwnd -TitleLike $TitleLike
    $ok = $true
    "hwnd=$h foreground=$ok"
  }
  'keys' {
    if (-not $comboMap.ContainsKey($Text.ToLower())) { throw "unknown combo: $Text (known: $($comboMap.Keys -join ', '))" }
    if ($Hwnd -gt 0 -or $TitleLike) { [void](Ensure-Fg -HwndArg $Hwnd -TitleLike $TitleLike) }
    $vks = $comboMap[$Text.ToLower()]
    if ($vks.Count -eq 1) { [WinUi]::Press($vks[0]) } else { [WinUi]::Chord($vks) }
    if ($WaitMs -gt 0) { Start-Sleep -Milliseconds $WaitMs }
    "keys=$Text sent"
  }
  'paste' {
    if (-not $Text) { throw 'need -Text' }
    if ($Hwnd -gt 0 -or $TitleLike) { [void](Ensure-Fg -HwndArg $Hwnd -TitleLike $TitleLike) }
    Set-Clipboard -Value $Text
    Start-Sleep -Milliseconds 250
    [WinUi]::Paste()
    if ($WaitMs -gt 0) { Start-Sleep -Milliseconds $WaitMs }
    "pasted chars=$($Text.Length) - verify with -Action shot before pressing enter"
  }
  'click' {
    if ($Hwnd -gt 0 -or $TitleLike) { [void](Ensure-Fg -HwndArg $Hwnd -TitleLike $TitleLike) }
    [WinUi]::Click($X, $Y)
    if ($WaitMs -gt 0) { Start-Sleep -Milliseconds $WaitMs }
    "clicked=$X,$Y"
  }
  'palette' {
    $h = Ensure-Fg -HwndArg $Hwnd -TitleLike $TitleLike
    $ok = $true
    [WinUi]::Chord($comboMap['ctrl+shift+p'])
    Start-Sleep -Milliseconds 800
    "hwnd=$h foreground=$ok palette=opened"
    if ($Text) {
      Set-Clipboard -Value $Text
      Start-Sleep -Milliseconds 250
      [WinUi]::Paste()
      Start-Sleep -Milliseconds 700
      "pasted=$Text"
    }
    if ($Shot) { Show-Screen -Path $Shot }
  }
  'run' {
    $h = Ensure-Fg -HwndArg $Hwnd -TitleLike $TitleLike
    $ok = $true
    [WinUi]::Chord($comboMap['ctrl+shift+p'])
    Start-Sleep -Milliseconds 800
    if ($Text) {
      Set-Clipboard -Value $Text
      Start-Sleep -Milliseconds 250
      [WinUi]::Paste()
      Start-Sleep -Milliseconds 700
    }
    [WinUi]::Press(0x0D)
    "hwnd=$h foreground=$ok ran=$Text"
    if ($WaitMs -gt 0) { Start-Sleep -Milliseconds $WaitMs }
    if ($Shot) { Show-Screen -Path $Shot }
  }
  'shot' {
    if (-not $Out) { $Out = Join-Path $env:TEMP ("winui-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + ".png") }
    Show-Screen -Path $Out -Sx $X -Sy $Y -Sw $W -Sh $H
  }
  'wait' {
    if ($WaitMs -le 0) { throw 'need -WaitMs' }
    Start-Sleep -Milliseconds $WaitMs
    "waited=$WaitMs"
  }
}