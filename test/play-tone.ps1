param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Title,
    [int]$Seconds = 25
)
$ErrorActionPreference = 'Stop'
# A hidden console has no MainWindowTitle. The fallback under test reads
# Process.MainWindowTitle, so this player shows an off-screen window instead:
# visible to the window manager, invisible to the user, no taskbar entry.
$safeTitle = $Title.Replace("'", "''")
$code = @"
Add-Type -AssemblyName PresentationCore,WindowsBase,System.Windows.Forms,System.Drawing
`$form = New-Object System.Windows.Forms.Form
`$form.Text = '$safeTitle'
`$form.ShowInTaskbar = `$true
`$form.StartPosition = 'Manual'
`$form.Location = New-Object System.Drawing.Point(-30000, -30000)
`$form.Width = 240
`$form.Height = 120
`$form.Show()
`$mp = New-Object System.Windows.Media.MediaPlayer
`$mp.Open([uri]'$Path')
`$mp.Volume = 1.0
`$mp.Play()
Start-Sleep -Seconds $Seconds
`$form.Close()
"@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
$child = Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList '-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $encoded -PassThru
Write-Output $child.Id
