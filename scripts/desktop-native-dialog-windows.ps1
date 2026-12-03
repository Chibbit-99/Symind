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
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr dialog, int id);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr control);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", SetLastError=true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, UIntPtr wParam,
        IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumCallback callback, IntPtr arg);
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

    public static bool VisibleChild(IntPtr dialog, IntPtr control, uint pid) {
        return control != IntPtr.Zero && IsOwnedByProcess(dialog, pid) && IsOwnedByProcess(control, pid) &&
            IsChild(dialog, control) && IsWindowVisible(control) && IsWindowEnabled(control);
    }

    public static IntPtr FindControl(IntPtr dialog, uint pid, int id, bool edit) {
        if (!IsOwnedByProcess(dialog, pid) || !IsWindowVisible(dialog)) return IntPtr.Zero;
        Func<IntPtr, bool> matches = delegate(IntPtr control) {
            if (!VisibleChild(dialog, control, pid) || GetDlgCtrlID(control) != id) return false;
            var kind = new StringBuilder(32);
            GetClassName(control, kind, kind.Capacity);
            return String.Equals(kind.ToString(), edit ? "Edit" : "Button", StringComparison.OrdinalIgnoreCase);
        };
        var direct = GetDlgItem(dialog, id);
        if (matches(direct)) return direct;
        if (!edit) return IntPtr.Zero;

        // Some Common Item Dialog providers host the filename Edit inside a
        // ComboBox, not as an immediate HWND child of the dialog.
        var result = IntPtr.Zero;
        bool ambiguous = false;
        EnumChildWindows(dialog, delegate(IntPtr control, IntPtr arg) {
            if (!matches(control)) return true;
            if (result != IntPtr.Zero) {
                ambiguous = true;
                return false;
            }
            result = control;
            return true;
        }, IntPtr.Zero);
        if (ambiguous) throw new InvalidOperationException("The native file name Edit control is ambiguous.");
        return result;
    }

    private static void VerifyActionTarget(IntPtr parent, uint pid, IntPtr excluded, IntPtr dialog,
        IntPtr control, int id, bool edit) {
        if (control == IntPtr.Zero || Find(parent, pid, excluded) != dialog ||
            FindControl(dialog, pid, id, edit) != control)
            throw new InvalidOperationException("The scoped Windows native control changed before the action.");
    }

    public static bool ActivateButton(IntPtr parent, uint pid, IntPtr excluded, IntPtr dialog, IntPtr control, int id) {
        if (id != 1 && id != 2)
            throw new InvalidOperationException("The scoped Windows button is not an approved chooser control.");
        VerifyActionTarget(parent, pid, excluded, dialog, control, id, false);
        bool foreground = GetForegroundWindow() == dialog;
        UIntPtr result;
        // BM_CLICK, SMTO_BLOCK | SMTO_ABORTIFHUNG. The button may be destroyed
        // during the normal operation, so proof is the app's chooser receipt.
        if (SendMessageTimeout(control, 0x00f5, UIntPtr.Zero, IntPtr.Zero, 3, 3000, out result) == IntPtr.Zero &&
            Find(parent, pid, excluded) == dialog)
            throw new InvalidOperationException("The scoped Windows button rejected or timed out on its native action.");
        return foreground;
    }

    private static string ReadEdit(IntPtr control) {
        const int capacity = 1024;
        IntPtr buffer = Marshal.AllocHGlobal(capacity * 2);
        try {
            UIntPtr read;
            // WM_GETTEXT. Both text messages are system-marshalled across processes.
            if (SendMessageTimeout(control, 0x000d, new UIntPtr(capacity), buffer, 0x23, 3000, out read) == IntPtr.Zero ||
                read.ToUInt64() >= capacity)
                throw new InvalidOperationException("The scoped Windows file name control did not return a bounded value.");
            return Marshal.PtrToStringUni(buffer, (int)read.ToUInt64());
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void SetEdit(IntPtr parent, uint pid, IntPtr excluded, IntPtr dialog, IntPtr control, string value) {
        VerifyActionTarget(parent, pid, excluded, dialog, control, 1001, true);
        string before = ReadEdit(control);
        if (!String.Equals(before, "symind-notes.json", StringComparison.OrdinalIgnoreCase) &&
            !String.Equals(before, "symind-notes", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The scoped Windows file name control did not contain the expected synthetic suggestion.");
        var text = Marshal.StringToHGlobalUni(value);
        try {
            VerifyActionTarget(parent, pid, excluded, dialog, control, 1001, true);
            UIntPtr result;
            if (SendMessageTimeout(control, 0x000c, UIntPtr.Zero, text, 0x23, 3000, out result) == IntPtr.Zero ||
                result == UIntPtr.Zero)
                throw new InvalidOperationException("The scoped Windows file name control refused the synthetic value.");
        } finally { Marshal.FreeHGlobal(text); }
        VerifyActionTarget(parent, pid, excluded, dialog, control, 1001, true);
        if (ReadEdit(control) != value)
            throw new InvalidOperationException("The scoped Windows file name control did not retain the synthetic value.");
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
  if ($Phase -like 'the scoped*') {
    throw "Timed out waiting for $Phase (verified scope evidence: $script:ControlEvidence)."
  }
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

$script:ControlEvidence = 'none'
function Read-Controls([IntPtr]$Parent, [IntPtr]$Window, [IntPtr]$Excluded, $Role) {
  if ((Read-Dialog $Parent $Excluded) -ne $Window) {
    $script:ControlEvidence = 'dialog identity no longer matched'
    return $null
  }
  $edit = $Role -eq 'file name'
  $id = if ($edit) { 1001 } elseif ($Role -eq 'save') { 1 } else { 2 }
  $type = if ($edit) { [System.Windows.Automation.ControlType]::Edit } else { [System.Windows.Automation.ControlType]::Button }
  $usage = if ($edit) { [System.Windows.Automation.ValuePattern]::Pattern } else { [System.Windows.Automation.InvokePattern]::Pattern }
  $control = [SymindChooserWin32]::FindControl($Window, [uint32]$ElectronPid, $id, $edit)
  $native = if ($control -eq [IntPtr]::Zero) { 'not found' } else { 'found; provider unsuitable' }
  try {
    if ($control -ne [IntPtr]::Zero) {
      $direct = [System.Windows.Automation.AutomationElement]::FromHandle($control)
      $candidate = $null
      if ($null -ne $direct -and $direct.Current.ProcessId -eq $ElectronPid -and $direct.Current.IsEnabled -and
          $direct.Current.ControlType -eq $type -and $direct.TryGetCurrentPattern($usage, [ref]$candidate)) {
        $script:ControlEvidence = 'visible native child HWND with required UIA pattern'
        return $direct
      }
    }
    $element = [System.Windows.Automation.AutomationElement]::FromHandle($Window)
    if ($null -eq $element -or $element.Current.ProcessId -ne $ElectronPid) {
      $script:ControlEvidence = "native control $native; dialog UIA provider not bound to test process"
      return $null
    }
    $condition = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
    $items = $element.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    $sameProcess = 0
    $roleMatches = 0
    $usable = @(
      foreach ($item in $items) {
        $current = $item.Current
        if ($current.ProcessId -ne $ElectronPid) { continue }
        $sameProcess++
        $name = ((([string]$current.Name) -replace '&', '').Trim()).TrimEnd(':')
        # Fallback is a unique, semantically named control inside the already
        # verified dialog, not an unscoped AutomationId or a global key press.
        if ($name -ne $Role) { continue }
        $roleMatches++
        if (-not $current.IsEnabled) { continue }
        if ($current.NativeWindowHandle -ne 0) {
          if (-not [SymindChooserWin32]::VisibleChild($Window, [IntPtr]$current.NativeWindowHandle, [uint32]$ElectronPid)) { continue }
        } elseif ($current.IsOffscreen) { continue }
        $pattern = $null
        if ($item.TryGetCurrentPattern($usage, [ref]$pattern)) { $item }
      }
    )
    $script:ControlEvidence = "native control $native; $($items.Count) controls of required type, $sameProcess owned, $roleMatches semantic matches, $($usable.Count) actionable"
    if ($usable.Count -gt 1) { throw "The scoped Windows $Role control is ambiguous." }
    if ($usable.Count -eq 1) { return $usable[0] }
  } catch [System.Windows.Automation.ElementNotAvailableException] {
    $script:ControlEvidence = "native control $native; UIA element was replaced"
    return $null
  }
  return $null
}

function Read-Target([IntPtr]$Parent, [IntPtr]$Window, [IntPtr]$Excluded, $Role) {
  if ((Read-Dialog $Parent $Excluded) -ne $Window) { return $null }
  $edit = $Role -eq 'file name'
  $id = if ($edit) { 1001 } elseif ($Role -eq 'save') { 1 } else { 2 }
  $handle = [SymindChooserWin32]::FindControl($Window, [uint32]$ElectronPid, $id, $edit)
  if ($handle -ne [IntPtr]::Zero) {
    return [PSCustomObject]@{ Handle = $handle; Id = $id; Element = $null }
  }
  $element = Read-Controls $Parent $Window $Excluded $Role
  if ($null -ne $element) { return [PSCustomObject]@{ Handle = [IntPtr]::Zero; Id = $id; Element = $element } }
  return $null
}

function Invoke-Button([IntPtr]$Parent, [IntPtr]$Window, [IntPtr]$Excluded, $Role) {
  $target = Wait-For "the scoped $Role button" { Read-Target $Parent $Window $Excluded $Role }
  if ($target.Handle -ne [IntPtr]::Zero) {
    $foreground = [SymindChooserWin32]::ActivateButton($Parent, [uint32]$ElectronPid, $Excluded, $Window, $target.Handle, $target.Id)
    Write-Output "Scoped $Role activated by verified Win32 Button (owned dialog foreground: $foreground)."
    return
  }
  $button = $target.Element
  if ((Read-Dialog $Parent $Excluded) -ne $Window) { throw 'The verified native chooser changed before invocation.' }
  $pattern = $null
  if (-not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    throw "The scoped Windows $Role button does not support UI Automation Invoke."
  }
  $pattern.Invoke()
  Write-Output "Scoped $Role control matched ($script:ControlEvidence)."
}

try {
  $parent = Wait-For 'the trusted Windows cancellation marker' { Read-Parent 'windows-cancel-ready' }
  $first = Wait-For 'the owned native Windows cancellation dialog' { Read-Dialog $parent ([IntPtr]::Zero) }
  Invoke-Button $parent $first ([IntPtr]::Zero) 'cancel'
  Write-Output 'Invoked Cancel in the verified owned Windows export dialog.'

  $savedParent = Wait-For 'verified cancellation and the Windows save marker' { Read-Parent 'windows-save-ready' }
  if ($savedParent -ne $parent) { throw 'The Windows save phase referred to a different parent.' }
  $second = Wait-For 'the second owned Windows export dialog' { Read-Dialog $parent $first }
  $filename = Wait-For 'the scoped Windows file name input' { Read-Target $parent $second $first 'file name' }
  $target = Join-Path $FixtureRoot 'data\Symind\nativechooser.json'
  if (Test-Path -LiteralPath $target) { throw 'The scoped Windows test export target already exists.' }
  if ($filename.Handle -ne [IntPtr]::Zero) {
    [SymindChooserWin32]::SetEdit($parent, [uint32]$ElectronPid, $first, $second, $filename.Handle, $target)
    Write-Output 'Scoped Win32 Edit retained the exact synthetic file name.'
  } else {
    if ((Read-Dialog $parent $first) -ne $second) { throw 'The verified native chooser changed before entering a file name.' }
    $field = $null
    if (-not $filename.Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$field) -or $field.Current.IsReadOnly) {
      throw 'The scoped Windows file name input does not support editable UI Automation Value.'
    }
    $field.SetValue($target)
    if ($field.Current.Value -cne $target) { throw 'The scoped Windows file name field did not retain the synthetic target.' }
    Write-Output 'Scoped UI Automation Edit retained the exact synthetic file name.'
  }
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
