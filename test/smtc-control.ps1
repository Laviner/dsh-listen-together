param(
    [ValidateSet('status', 'pause', 'play')]
    [string]$Action = 'status',
    [string]$Match = 'AppleMusic'
)
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await-Op([object]$Operation, [Type]$ResultType) {
    $task = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    $null = $task.Wait(-1)
    return $task.Result
}
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSession, Windows.Media.Control, ContentType = WindowsRuntime]
$manager = Await-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$report = @()
foreach ($session in @($manager.GetSessions())) {
    if ($null -eq $session) { continue }
    $appId = ''
    try { $appId = [string]$session.SourceAppUserModelId } catch { }
    $status = 'unknown'
    try { $status = $session.GetPlaybackInfo().PlaybackStatus.ToString() } catch { }
    $changed = $null
    if ($Action -ne 'status' -and $appId -like ('*' + $Match + '*')) {
        try {
            if ($Action -eq 'pause') { $changed = Await-Op ($session.TryPauseAsync()) ([bool]) }
            elseif ($Action -eq 'play') { $changed = Await-Op ($session.TryPlayAsync()) ([bool]) }
        } catch { $changed = $null }
    }
    $report += [pscustomobject]@{ app_id = $appId; status = $status; changed = $changed }
}
[pscustomobject]@{ action = $Action; matched = $Match; sessions = $report } | ConvertTo-Json -Depth 4 -Compress
