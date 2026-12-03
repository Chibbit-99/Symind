// This script is a fixed host asset. A small trusted dialog request arrives as
// UTF-8 JSON over stdin; none of its values are interpolated as PowerShell.
export const WINDOWS_ARCHIVE_DIALOG = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Microsoft.PowerShell.Utility\Add-Type -AssemblyName System.Windows.Forms
$request = Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$homeFolder = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if ([string]::IsNullOrWhiteSpace($homeFolder) -or -not [IO.Directory]::Exists($homeFolder)) { exit 2 }

$dialog = $null
$selected = $null
try {
  switch ($request.mode) {
    'folder' {
      $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
      $dialog.Description = $request.title + [Environment]::NewLine + $request.detail
      $dialog.SelectedPath = $homeFolder
      $dialog.ShowNewFolderButton = $false
      break
    }
    'open' {
      $dialog = New-Object System.Windows.Forms.OpenFileDialog
      $dialog.CheckFileExists = $true
      $dialog.Multiselect = $false
      break
    }
    'save' {
      $dialog = New-Object System.Windows.Forms.SaveFileDialog
      $dialog.AddExtension = $true
      $dialog.DefaultExt = $request.extensions[0]
      $dialog.FileName = $request.suggestedName
      $dialog.CreatePrompt = $false
      $dialog.OverwritePrompt = $false
      break
    }
    default { exit 2 }
  }

  if ($request.mode -ne 'folder') {
    $dialog.Title = $request.title
    $dialog.InitialDirectory = $homeFolder
    $dialog.CheckPathExists = $true
    $dialog.RestoreDirectory = $true
    $patterns = ($request.extensions | ForEach-Object { '*.' + $_ }) -join ';'
    $dialog.Filter = 'Symind files (' + $patterns + ')|' + $patterns
  }

  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    if ($request.mode -eq 'folder') { $selected = $dialog.SelectedPath }
    else { $selected = $dialog.FileName }
  }
  if ($null -eq $selected) { [Console]::WriteLine('null') }
  else { [Console]::WriteLine((Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject $selected -Compress)) }
} finally {
  if ($null -ne $dialog) { $dialog.Dispose() }
}
`;
