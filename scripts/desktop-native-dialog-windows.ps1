param(
  [Parameter(Mandatory = $true)][string]$FixtureRoot,
  [switch]$Probe,
  [int]$ElectronPid = 0
)
$ErrorActionPreference = 'Stop'

function Report-ProbePhase([string]$Phase) {
  if ($Probe) {
    [Console]::Out.WriteLine("SYMIND_WIN_PROBE:$Phase")
    [Console]::Out.Flush()
  }
}
Report-ProbePhase 'entered'

# Scoped to the marked temporary profile and a native Win32 HWND provided by
# the same test's Electron main process. No global keyboard or pointer input.
if ($env:SYMIND_NATIVE_DIALOG_MODE -ne 'windows-export' -or
    $env:SYMIND_STAGED_ACCEPTANCE_ROOT -cne $FixtureRoot -or
    -not [System.IO.Path]::IsPathRooted($FixtureRoot) -or
    [System.IO.Path]::GetFileName($FixtureRoot) -notlike 'symind-staged-acceptance-*' -or
    (Get-Content -LiteralPath (Join-Path $FixtureRoot '.symind-synthetic-acceptance') -Raw) -cne $env:SYMIND_STAGED_ACCEPTANCE_TOKEN) {
  throw 'The disposable Windows dialog fixture is not authenticated.'
}

Report-ProbePhase 'fixture-authenticated'
Report-ProbePhase 'starting-win32-interop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class SymindChooserWin32 {
    private delegate bool EnumCallback(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumCallback callback, IntPtr arg);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int capacity);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int size, out int required);

    private static string DesktopName(IntPtr desktop) {
        var name = new StringBuilder(256);
        int required;
        return desktop != IntPtr.Zero && GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out required)
            ? name.ToString() : null;
    }

    public static bool HasInputDesktop() {
        if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0)
            return false;
        IntPtr input = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
        if (input == IntPtr.Zero)
            return false;
        try {
            return String.Equals(DesktopName(input), "Default", StringComparison.OrdinalIgnoreCase)
                && String.Equals(DesktopName(GetThreadDesktop(GetCurrentThreadId())), "Default", StringComparison.OrdinalIgnoreCase);
        } finally { CloseDesktop(input); }
    }

    public static bool SameSession(int pid) {
        using (var process = Process.GetProcessById(pid))
            return process.SessionId == Process.GetCurrentProcess().SessionId;
    }

    private static bool IsOwnedByProcess(IntPtr hwnd, uint expectedPid) {
        uint pid;
        return GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == expectedPid;
    }

    public static IntPtr Find(IntPtr parent, uint pid, IntPtr excluded) {
        if (!IsOwnedByProcess(parent, pid))
            return IntPtr.Zero;
        var result = IntPtr.Zero;
        bool ambiguous = false;
        EnumWindows(delegate(IntPtr window, IntPtr arg) {
            // GW_OWNER = 4. Check the originating process and trusted parent
            // before reading a title or any control from a candidate.
            if (window == excluded || !IsOwnedByProcess(window, pid) ||
                !IsWindowVisible(window) || GetWindow(window, 4) != parent)
                return true;
            var kind = new StringBuilder(32);
            var title = new StringBuilder(100);
            GetClassName(window, kind, kind.Capacity);
            GetWindowText(window, title, title.Capacity);
            if (kind.ToString() != "#32770" || title.ToString() != "Save an unencrypted Symind notes export")
                return true;
            if (result != IntPtr.Zero) {
                ambiguous = true;
                return false;
            }
            result = window;
            return true;
        }, IntPtr.Zero);
        if (ambiguous)
            throw new InvalidOperationException("The owned native save dialog is ambiguous.");
        return result;
    }
}
'@
} catch {
  Report-ProbePhase 'interop-error'
  throw 'The Windows native dialog interop assembly failed to load or compile.'
}
Report-ProbePhase 'win32-interop-ready'
try {
  $hasInputDesktop = [SymindChooserWin32]::HasInputDesktop()
} catch {
  Report-ProbePhase 'desktop-error'
  throw 'The Windows native dialog desktop check failed.'
}

if (-not $hasInputDesktop) {
  if ($Probe) {
    Report-ProbePhase 'desktop-unavailable'
    exit 78
  }
  throw 'The Windows test input desktop became unavailable.'
}
Report-ProbePhase 'desktop-ready'
Report-ProbePhase 'starting-uia-load'
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $null = [System.Windows.Automation.AutomationElement]
} catch {
  $cause = $_.Exception.GetBaseException()
  if ($Probe -and ($cause -is [System.IO.FileNotFoundException] -or
      $_.FullyQualifiedErrorId -match '^ASSEMBLY_NOT_FOUND(?:,|$)')) {
    Report-ProbePhase 'uia-unavailable'
    exit 78
  }
  Report-ProbePhase 'uia-load-error'
  throw 'The Windows UI Automation probe failed while loading the client.'
}
if ($Probe) {
  Report-ProbePhase 'uia-ready'
  exit 0
}
if ($ElectronPid -le 1 -or -not [SymindChooserWin32]::SameSession($ElectronPid)) {
  throw 'The staged application is not in the verified Windows test session.'
}

function Wait-For($Phase, [scriptblock]$Read) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  do {
    $value = & $Read
    if ($null -ne $value) { return $value }
    Start-Sleep -Milliseconds 100
  } while ($watch.Elapsed.TotalSeconds -lt 12)
  throw "Timed out waiting for $Phase."
}

function Read-Parent($Marker) {
  $path = Join-Path $FixtureRoot $Marker
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
  $value = Get-Content -LiteralPath $path -Raw
  if (-not $value) { return $null }
  $number = 0L
  if ($value -notmatch '^\d{1,19}$' -or -not [long]::TryParse($value, [ref]$number) -or $number -le 0) {
    throw 'The trusted Windows parent marker is malformed.'
  }
  return [IntPtr]::new($number)
}

function Read-Dialog([IntPtr]$Parent, [IntPtr]$Excluded) {
  $handle = [SymindChooserWin32]::Find($Parent, [uint32]$ElectronPid, $Excluded)
  if ($handle -eq [IntPtr]::Zero) { return $null }
  return $handle
}

function Read-Controls([IntPtr]$Parent, [IntPtr]$Window, [IntPtr]$Excluded, $Role) {
  if ((Read-Dialog $Parent $Excluded) -ne $Window) { return $null }
  try {
    $element = [System.Windows.Automation.AutomationElement]::FromHandle($Window)
    if ($null -eq $element -or $element.Current.ProcessId -ne $ElectronPid) { return $null }
    $type = if ($Role -eq 'file name') { [System.Windows.Automation.ControlType]::Edit } else { [System.Windows.Automation.ControlType]::Button }
    $condition = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
    $items = $element.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    $selected = @(
      foreach ($item in $items) {
        $current = $item.Current
        if (-not $current.IsEnabled -or $current.IsOffscreen -or $current.ProcessId -ne $ElectronPid) { continue }
        if ($Role -eq 'file name') {
          if ($current.AutomationId -eq '1001' -or $current.Name -in @('File name:', 'File name')) { $item }
        } elseif (($Role -eq 'save' -and $current.AutomationId -eq '1' -and $current.Name -eq 'Save') -or
            ($Role -eq 'cancel' -and $current.AutomationId -eq '2' -and $current.Name -eq 'Cancel')) {
          $item
        }
      }
    )
    if ($selected.Count -gt 1) { throw "The scoped Windows $Role control is ambiguous." }
    if ($selected.Count -eq 1) { return $selected[0] }
  } catch [System.Windows.Automation.ElementNotAvailableException] {
    return $null
  }
  return $null
}

function Invoke-Button([IntPtr]$Parent, [IntPtr]$Window, [IntPtr]$Excluded, $Role) {
  $button = Wait-For "the scoped $Role button" { Read-Controls $Parent $Window $Excluded $Role }
  if ((Read-Dialog $Parent $Excluded) -ne $Window) { throw 'The verified native chooser changed before invocation.' }
  $pattern = $null
  if (-not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    throw "The scoped Windows $Role button does not support UI Automation Invoke."
  }
  $pattern.Invoke()
}

try {
  $parent = Wait-For 'the trusted Windows cancellation marker' { Read-Parent 'windows-cancel-ready' }
  $first = Wait-For 'the owned native Windows cancellation dialog' { Read-Dialog $parent ([IntPtr]::Zero) }
  Invoke-Button $parent $first ([IntPtr]::Zero) 'cancel'
  Write-Output 'Invoked Cancel in the verified owned Windows export dialog.'

  $savedParent = Wait-For 'verified cancellation and the Windows save marker' { Read-Parent 'windows-save-ready' }
  if ($savedParent -ne $parent) { throw 'The Windows save phase referred to a different parent.' }
  $second = Wait-For 'the second owned Windows export dialog' { Read-Dialog $parent $first }
  $filename = Wait-For 'the scoped Windows file name input' { Read-Controls $parent $second $first 'file name' }
  if ((Read-Dialog $parent $first) -ne $second) { throw 'The verified native chooser changed before entering a file name.' }
  $field = $null
  if (-not $filename.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$field) -or $field.Current.IsReadOnly) {
    throw 'The scoped Windows file name input does not support editable UI Automation Value.'
  }
  $target = Join-Path $FixtureRoot 'data\Symind\nativechooser.json'
  $field.SetValue($target)
  if ($field.Current.Value -cne $target) { throw 'The scoped Windows file name field did not retain the synthetic target.' }
  Invoke-Button $parent $second $first 'save'
  Write-Output 'Verified the synthetic file name and invoked Save in the owned Windows export dialog.'
  $null = Wait-For 'the Windows save dialog to close' {
    if ((Read-Dialog $parent $first) -ne $second) { return $true }
    return $null
  }
} catch {
  # Deliberate phase and invariant errors contain no filenames or profile data.
  if ($_.Exception.Message -match '^(Timed out waiting for |The (scoped Windows|verified native|trusted Windows|Windows save phase|owned native))') {
    Write-Output "Windows native chooser failed: $($_.Exception.Message)"
  } else {
    Write-Output "Windows native chooser failed ($($_.Exception.GetType().Name))."
  }
  exit 1
}
