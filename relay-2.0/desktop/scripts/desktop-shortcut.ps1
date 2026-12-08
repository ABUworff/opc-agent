param([string]$Name = 'Relay')

# Always point the desktop shortcut at the newest packaged build.
# electron-builder rewrites release\win-unpacked on every package run,
# so this stable path keeps the shortcut on the latest exe.
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'release\win-unpacked\Relay.exe'

if (-not (Test-Path $target)) {
  Write-Error "No packaged exe found at $target. Run npm run dist first."
  exit 1
}

$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop "$Name.lnk"

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($lnk)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = Split-Path -Parent $target
$shortcut.IconLocation = "$target,0"
$shortcut.Description = 'Relay - always opens the latest build'
$shortcut.Save()

Write-Output "Shortcut: $lnk"
Write-Output "Target:   $target"
