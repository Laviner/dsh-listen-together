<#
.SYNOPSIS
  Report the track that is playing right now on Windows 10/11.

.DESCRIPTION
  Two levels, in order: a GlobalSystemMediaTransportControls Playing session,
  then the window title of a process that currently renders audio (WASAPI
  session state Active with a non-zero peak meter). Prints one line of JSON.

  ASCII-only source on purpose: Windows PowerShell 5.1 reads a BOM-less file as
  GBK, and any non-ASCII literal would be mangled. Titles arrive as runtime
  data and leave through a UTF-8 console, so they survive intact. Friendly
  Chinese app names are added by the Node side.

.PARAMETER SelfTest
  Run the title parser and a real 1.8 s tone through the audio-session probe,
  then print a JSON report instead of the track.

.PARAMETER TimeoutMs
  Wall-clock budget hint. The script does not wait on anything long; kept for
  the caller's own bookkeeping.
#>
[CmdletBinding()]
param(
    [switch]$SelfTest,
    [switch]$Probe,
    [switch]$Trace,
    [string]$Tone,
    [int]$TimeoutMs = 800
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$KnownPlayers = @{
    'cloudmusic'      = 'NetEase Cloud Music'
    'qqmusic'         = 'QQ Music'
    'applemusic'      = 'Apple Music'
    'applemusicwin'   = 'Apple Music'
    'spotify'         = 'Spotify'
    'foobar2000'      = 'foobar2000'
    'musicbee'        = 'MusicBee'
    'aimp'            = 'AIMP'
    'wmplayer'        = 'Windows Media Player'
    'potplayermini64' = 'PotPlayer'
}

$AppNameMap = @{
    'cloudmusic.exe' = 'NetEase Cloud Music'
    'qqmusic.exe'    = 'QQ Music'
    'applemusic.exe' = 'Apple Music'
    'spotify.exe'    = 'Spotify'
    'chrome.exe'     = 'Chrome'
    'msedge.exe'     = 'Edge'
    'firefox.exe'    = 'Firefox'
    'brave.exe'      = 'Brave'
    'opera.exe'      = 'Opera'
    'qqbrowser.exe'  = 'QQ Browser'
}

function Write-Payload([object]$Payload) {
    [Console]::Out.WriteLine(($Payload | ConvertTo-Json -Compress -Depth 6))
}

$script:TraceClock = [System.Diagnostics.Stopwatch]::StartNew()
$script:TraceMarks = @()
function Add-Trace([string]$Name) {
    if (-not $Trace) { return }
    $script:TraceMarks += [pscustomobject]@{ name = $Name; ms = [int]$script:TraceClock.ElapsedMilliseconds }
}

function Write-PayloadWithTrace([object]$Payload) {
    if ($Trace) {
        $Payload | Add-Member -NotePropertyName trace -NotePropertyValue (@($script:TraceMarks)) -Force
    }
    Write-Payload $Payload
}

function Split-TrackTitle([string]$RawTitle) {
    $title = $RawTitle.Trim()
    # Elevated consoles prefix the window title; a player running as admin would
    # otherwise leak "Administrator: " into the song name.
    $title = $title -replace '^(\u7BA1\u7406\u5458|Administrator)[:\uFF1A]\s*', ''
    $normalized = $title -replace '\s+[\u2013\u2014]\s+', ' - '
    $parts = @($normalized -split '\s+-\s+' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    if ($parts.Count -eq 0) {
        return [pscustomobject]@{ title = $RawTitle.Trim(); artist = ''; album = ''; parsed = $false }
    }
    return [pscustomobject]@{
        title  = $parts[0]
        artist = if ($parts.Count -gt 1) { $parts[1] } else { '' }
        album  = ''
        parsed = ($parts.Count -gt 1)
    }
}

function Convert-Status([object]$Status) {
    if ($null -eq $Status) { return 'unknown' }
    $text = $Status.ToString()
    if ($text -eq 'Playing') { return 'playing' }
    if ($text -eq 'Paused') { return 'paused' }
    if ($text -eq 'Stopped') { return 'stopped' }
    return $text.ToLowerInvariant()
}

function New-EmptyTrack([string]$Reason) {
    return [pscustomobject]@{
        active                   = $false
        source                   = 'none'
        app                      = $null
        app_id                   = $null
        title                    = $null
        artist                   = $null
        album                    = $null
        status                   = 'stopped'
        position_sec             = $null
        duration_sec             = $null
        confidence               = 'none'
        audio_unavailable_reason = $Reason
    }
}

function Get-SmtcTrack {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
    $script:AsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

    function Await-Op([object]$Operation, [Type]$ResultType) {
        $netTask = $script:AsTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
        $null = $netTask.Wait(-1)
        return $netTask.Result
    }

    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSession, Windows.Media.Control, ContentType = WindowsRuntime]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]

    $manager = Await-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
    Add-Trace 'smtc-init'
    if ($null -eq $manager) { return $null }
    $sessions = @($manager.GetSessions())
    Add-Trace 'smtc-sessions'
    if ($sessions.Count -eq 0) { return $null }

    $chosen = $null
    foreach ($session in $sessions) {
        if ($null -eq $session) { continue }
        try {
            if ((Convert-Status ($session.GetPlaybackInfo()).PlaybackStatus) -eq 'playing') {
                $chosen = $session
                break
            }
        } catch {
            continue
        }
    }
    if ($null -eq $chosen) {
        return [pscustomobject]@{ active = $false; sessions = $sessions.Count; reason = 'no_playing_session' }
    }

    $appId = ''
    try { $appId = [string]$chosen.SourceAppUserModelId } catch { }
    $props = $null
    try { $props = Await-Op ($chosen.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]) } catch { }
    $timeline = $null
    try { $timeline = $chosen.GetTimelineProperties() } catch { }
    $status = 'unknown'
    try { $status = Convert-Status ($chosen.GetPlaybackInfo()).PlaybackStatus } catch { }

    $title = ''
    $artist = ''
    $album = ''
    if ($null -ne $props) {
        if ($null -ne $props.Title) { $title = [string]$props.Title }
        if ($null -ne $props.Artist) { $artist = [string]$props.Artist }
        if ($null -ne $props.AlbumTitle) { $album = [string]$props.AlbumTitle }
    }
    if ([string]::IsNullOrWhiteSpace($title)) {
        $detail = 'props=' + ($null -ne $props).ToString()
        if ($null -ne $props) { $detail += ',titleLen=' + ([string]$props.Title).Length.ToString() + ',artistLen=' + ([string]$props.Artist).Length.ToString() }
        return [pscustomobject]@{ active = $false; sessions = $sessions.Count; reason = ('playing_session_without_title [' + $detail + ']') }
    }

    $position = $null
    $duration = $null
    if ($null -ne $timeline) {
        try {
            $position = [math]::Round([double]$timeline.Position.TotalSeconds, 3)
            $duration = [math]::Round(([double]$timeline.EndTime.TotalSeconds - [double]$timeline.StartTime.TotalSeconds), 3)
            if ($duration -lt 0) { $duration = $null }
        } catch { }
    }

    $leaf = $appId
    if ($leaf.Contains('!')) { $leaf = $leaf.Substring($leaf.LastIndexOf('!') + 1) }
    if ($leaf.Contains('\')) { $leaf = $leaf.Substring($leaf.LastIndexOf('\') + 1) }
    $leafLower = $leaf.ToLowerInvariant()
    $app = if ($AppNameMap.ContainsKey($leafLower)) { $AppNameMap[$leafLower] } else { $leaf }

    return [pscustomobject]@{
        active       = $true
        source       = 'smtc'
        app          = $app
        app_id       = $appId
        title        = $title
        artist       = $artist
        album        = $album
        status       = $status
        position_sec = $position
        duration_sec = $duration
        confidence   = 'high'
    }
}

$AudioProbeSource = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;

public static class AudioProbe
{
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorComObject { }

    private enum EDataFlow { eRender = 0, eCapture = 1, eAll = 2 }
    private enum ERole { eConsole = 0, eMultimedia = 1, eCommunications = 2 }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(EDataFlow dataFlow, int stateMask, out IntPtr devices);
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice device);
        int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        int RegisterEndpointNotificationCallback(IntPtr client);
        int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        int OpenPropertyStore(int stgmAccess, out IntPtr properties);
        int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        int GetState(out int state);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2
    {
        int GetAudioSessionControl(ref Guid audioSessionGuid, int streamFlags, out IntPtr sessionControl);
        int GetSimpleAudioVolume(ref Guid audioSessionGuid, int streamFlags, out IntPtr audioVolume);
        int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
        int RegisterSessionNotification(IntPtr sessionNotification);
        int UnregisterSessionNotification(IntPtr sessionNotification);
        int RegisterDuckNotification(string sessionId, IntPtr duckNotification);
        int UnregisterDuckNotification(IntPtr duckNotification);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator
    {
        int GetCount(out int sessionCount);
        int GetSession(int sessionCount, out IAudioSessionControl session);
    }

    [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl
    {
        int GetState(out int state);
        int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
        int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
        int GetGroupingParam(out Guid groupingParam);
        int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);
        int RegisterAudioSessionNotification(IntPtr client);
        int UnregisterAudioSessionNotification(IntPtr client);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2
    {
        int GetState(out int state);
        int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
        int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
        int GetGroupingParam(out Guid groupingParam);
        int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);
        int RegisterAudioSessionNotification(IntPtr client);
        int UnregisterAudioSessionNotification(IntPtr client);
        int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        int GetProcessId(out uint processId);
        int IsSystemSoundsSession();
        int SetDuckingPreference(bool optOut);
    }

    [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioMeterInformation
    {
        int GetPeakValue(out float peak);
    }

    public static string[] ActiveSessions()
    {
        var found = new List<string>();
        object managerObject = null;
        try
        {
            var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
            IMMDevice device;
            if (enumerator.GetDefaultAudioEndpoint(EDataFlow.eRender, ERole.eConsole, out device) != 0 || device == null)
                return found.ToArray();
            var iid = typeof(IAudioSessionManager2).GUID;
            if (device.Activate(ref iid, 23, IntPtr.Zero, out managerObject) != 0 || managerObject == null)
                return found.ToArray();
            var manager = (IAudioSessionManager2)managerObject;
            IAudioSessionEnumerator sessions;
            if (manager.GetSessionEnumerator(out sessions) != 0 || sessions == null)
                return found.ToArray();
            int count;
            if (sessions.GetCount(out count) != 0)
                return found.ToArray();
            for (int index = 0; index < count; index++)
            {
                IAudioSessionControl control;
                if (sessions.GetSession(index, out control) != 0 || control == null)
                    continue;
                int state;
                if (control.GetState(out state) != 0)
                    continue;
                uint processId = 0;
                string note = "no2";
                var control2 = control as IAudioSessionControl2;
                if (control2 != null)
                {
                    int hr = control2.GetProcessId(out processId);
                    int sysHr = control2.IsSystemSoundsSession();
                    note = "hr" + hr.ToString("X8", System.Globalization.CultureInfo.InvariantCulture) + ",sys" + sysHr.ToString("X8", System.Globalization.CultureInfo.InvariantCulture);
                }
                float peak = 0f;
                var meter = control as IAudioMeterInformation;
                if (meter != null)
                    meter.GetPeakValue(out peak);
                found.Add(processId.ToString() + "|" + peak.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture) + "|" + state.ToString() + "|" + note);
            }
        }
        catch
        {
            return new string[0];
        }
        finally
        {
            if (managerObject != null && Marshal.IsComObject(managerObject))
                Marshal.ReleaseComObject(managerObject);
        }
        return found.ToArray();
    }

    public static void WriteTone(string path, int milliseconds, double amplitude)
    {
        const int sampleRate = 44100;
        int frames = sampleRate * milliseconds / 1000;
        using (var stream = new FileStream(path, FileMode.Create, FileAccess.Write))
        using (var writer = new BinaryWriter(stream))
        {
            int dataBytes = frames * 2;
            writer.Write(new char[] { 'R', 'I', 'F', 'F' });
            writer.Write(36 + dataBytes);
            writer.Write(new char[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' });
            writer.Write(16);
            writer.Write((short)1);
            writer.Write((short)1);
            writer.Write(sampleRate);
            writer.Write(sampleRate * 2);
            writer.Write((short)2);
            writer.Write((short)16);
            writer.Write(new char[] { 'd', 'a', 't', 'a' });
            writer.Write(dataBytes);
            for (int index = 0; index < frames; index++)
            {
                double value = Math.Sin(2 * Math.PI * 440 * index / sampleRate) * amplitude;
                writer.Write((short)(value * short.MaxValue));
            }
        }
    }
}
'@

function Get-AudioProbeType {
    if ($null -ne $script:AudioProbeType) { return $script:AudioProbeType }
    # Compiling the probe costs ~100 ms per run, so the DLL is cached under
    # %TEMP% and keyed by a hash of the source. A cold cache compiles once.
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($AudioProbeSource))
        $hash = ([System.BitConverter]::ToString($hashBytes)).Replace('-', '').Substring(0, 16)
    } finally {
        $sha.Dispose()
    }
    $cacheDir = Join-Path $env:TEMP 'dsh-listen-together'
    $cache = Join-Path $cacheDir ('AudioProbe-' + $hash + '.dll')
    $assembly = $null
    if (Test-Path -LiteralPath $cache) {
        try { $assembly = [System.Reflection.Assembly]::LoadFile($cache) } catch { $assembly = $null }
    }
    if ($null -eq $assembly) {
        New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null
        try {
            Add-Type -TypeDefinition $AudioProbeSource -Language CSharp -OutputAssembly $cache -ErrorAction Stop | Out-Null
            $assembly = [System.Reflection.Assembly]::LoadFile($cache)
        } catch {
            Add-Type -TypeDefinition $AudioProbeSource -Language CSharp -ErrorAction Stop | Out-Null
        }
    }
    if ($null -ne $assembly) {
        $compiledType = $assembly.GetType('AudioProbe')
        if ($null -ne $compiledType) {
            $script:AudioProbeType = $compiledType
            Add-Trace 'csharp'
            return $compiledType
        }
    }
    # Add-Type loads the type into a dynamic assembly; resolving it by the
    # [AudioProbe] literal fails inside the same PowerShell 5.1 script, so scan
    # the loaded assemblies and hand back the Type object.
    foreach ($loadedAssembly in [System.AppDomain]::CurrentDomain.GetAssemblies()) {
        $found = $loadedAssembly.GetType('AudioProbe', $false)
        if ($null -ne $found) {
            $script:AudioProbeType = $found
            Add-Trace 'csharp'
            return $found
        }
    }
    throw 'AudioProbe type was compiled but cannot be found in the loaded assemblies'
}

function Get-AudioSessions {
    $probeType = Get-AudioProbeType
    $entries = @($probeType.GetMethod('ActiveSessions').Invoke($null, @()))
    $result = @()
    foreach ($entry in $entries) {
        $parts = $entry.Split('|')
        $result += [pscustomobject]@{
            pid   = [int]$parts[0]
            peak  = [double]::Parse($parts[1], [System.Globalization.CultureInfo]::InvariantCulture)
            state = if ($parts.Count -gt 2) { [int]$parts[2] } else { -1 }
            note  = if ($parts.Count -gt 3) { $parts[3] } else { '' }
        }
    }
    return $result
}

function Get-WindowTrack([object[]]$AudioSessions) {
    $audiblePids = @{}
    foreach ($session in $AudioSessions) {
        if ($session.state -ne 1) { continue }
        if ($session.pid -gt 0) { $audiblePids[$session.pid] = $session.peak }
    }
    if ($audiblePids.Count -eq 0) { return $null }

    $candidates = @()
    # Fetching every process costs ~100 ms; the audible pids are the only ones
    # that can win, so look those up directly.
    foreach ($targetPid in @($audiblePids.Keys)) {
        $process = $null
        try { $process = [System.Diagnostics.Process]::GetProcessById([int]$targetPid) } catch { continue }
        $rawTitle = ''
        try { $rawTitle = [string]$process.MainWindowTitle } catch { continue }
        if ([string]::IsNullOrWhiteSpace($rawTitle)) { continue }
        $name = $process.ProcessName.ToLowerInvariant()
        $isKnown = $KnownPlayers.ContainsKey($name)
        $parsed = Split-TrackTitle $rawTitle
        if (-not $isKnown -and -not $parsed.parsed) { continue }
        # PS 5.1 has no parenthesized if-expression, so the score is summed here.
        $score = 0
        if ($isKnown) { $score += 2 }
        if ($parsed.parsed) { $score += 1 }
        $candidates += [pscustomobject]@{
            process = $process
            name    = $name
            title   = $parsed.title
            artist  = $parsed.artist
            album   = $parsed.album
            parsed  = $parsed.parsed
            peak    = $audiblePids[$process.Id]
            score   = $score
        }
    }
    if ($candidates.Count -eq 0) { return $null }

    $best = @($candidates | Sort-Object -Property @{ Expression = 'score'; Descending = $true }, @{ Expression = 'peak'; Descending = $true })[0]
    if ([string]::IsNullOrWhiteSpace($best.title)) { return $null }
    $app = if ($KnownPlayers.ContainsKey($best.name)) { $KnownPlayers[$best.name] } else { $best.process.ProcessName }
    return [pscustomobject]@{
        active                   = $true
        source                   = 'window'
        app                      = $app
        app_id                   = $best.process.Id.ToString()
        title                    = $best.title
        artist                   = $best.artist
        album                    = $best.album
        status                   = 'playing'
        position_sec             = $null
        duration_sec             = $null
        confidence               = if ($best.parsed) { 'medium' } else { 'low' }
        audio_unavailable_reason = $null
    }
}

function Invoke-SelfTest {
    $cases = @(
        @{ input = 'Sunny - Jay Chou'; expectTitle = 'Sunny'; expectArtist = 'Jay Chou' },
        @{ input = 'Nocturne - Jay Chou - November Chopin'; expectTitle = 'Nocturne'; expectArtist = 'Jay Chou' },
        @{ input = 'Shape of You - Ed Sheeran - Divide'; expectTitle = 'Shape of You'; expectArtist = 'Ed Sheeran' },
        @{ input = 'Solo Title Only'; expectTitle = 'Solo Title Only'; expectArtist = '' }
    )
    $parseResults = @()
    foreach ($case in $cases) {
        $parsed = Split-TrackTitle $case.input
        $parseResults += [pscustomobject]@{
            input  = $case.input
            title  = $parsed.title
            artist = $parsed.artist
            ok     = ($parsed.title -eq $case.expectTitle -and $parsed.artist -eq $case.expectArtist)
        }
    }

    $tonePath = Join-Path $env:TEMP ('listen-together-selftest-' + [guid]::NewGuid().ToString('N') + '.wav')
    $audioReport = [pscustomobject]@{ played = $false; detectedSelf = $false; sessions = 0; details = @(); error = $null }
    try {
        $probeType = Get-AudioProbeType
        $toneArgs = [object[]]@([string]$tonePath, [int]1800, [double]0.4)
        $probeType.GetMethod('WriteTone').Invoke($null, $toneArgs) | Out-Null
        $player = New-Object System.Media.SoundPlayer $tonePath
        $player.Play()
        Start-Sleep -Milliseconds 500
        $sessions = @(Get-AudioSessions)
        $audioReport.sessions = $sessions.Count
        $audioReport.details = @($sessions | ForEach-Object { "$($_.pid)@$($_.peak):$($_.note)" })
        $audioReport.detectedSelf = [bool](@($sessions | Where-Object { $_.pid -eq $PID }).Count)
        $player.Stop()
        $audioReport.played = $true
    } catch {
        $audioReport.error = $_.Exception.Message
    } finally {
        if ([System.IO.File]::Exists($tonePath)) { [System.IO.File]::Delete($tonePath) }
    }

    Write-Payload ([pscustomobject]@{
        selftest  = $true
        parse     = @($parseResults)
        parseOk   = [bool](($parseResults | Where-Object { -not $_.ok }).Count -eq 0)
        audio     = $audioReport
        psVersion = $PSVersionTable.PSVersion.ToString()
    })
}

if ($SelfTest) {
    Invoke-SelfTest
    exit 0
}

if ($Tone) {
    $toneType = Get-AudioProbeType
    $toneArgs = [object[]]@([string]$Tone, [int]4000, [double]0.4)
    $toneType.GetMethod('WriteTone').Invoke($null, $toneArgs) | Out-Null
    Write-Payload ([pscustomobject]@{ tone = $Tone; ok = [System.IO.File]::Exists($Tone) })
    exit 0
}

if ($Probe) {
    $probeSessions = @(Get-AudioSessions)
    $probeWindows = @{}
    foreach ($process in Get-Process -ErrorAction SilentlyContinue) {
        if ([string]::IsNullOrWhiteSpace($process.MainWindowTitle)) { continue }
        if ($probeWindows.ContainsKey($process.Id)) { continue }
        $probeWindows[$process.Id] = [string]$process.MainWindowTitle
    }
    Write-Payload ([pscustomobject]@{
        sessions = @($probeSessions | ForEach-Object { [pscustomobject]@{ pid = $_.pid; peak = $_.peak; note = $_.note } })
        windows  = @($probeSessions | ForEach-Object {
            [pscustomobject]@{ pid = $_.pid; peak = $_.peak; title = if ($probeWindows.ContainsKey([int]$_.pid)) { $probeWindows[[int]$_.pid] } else { $null } }
        })
        selfPid  = $PID
    })
    exit 0
}

$track = $null
$smtcNote = $null
try {
    $smtcResult = Get-SmtcTrack
    if ($null -ne $smtcResult -and $smtcResult.active) {
        $track = $smtcResult
    } elseif ($null -ne $smtcResult -and $smtcResult.reason) {
        $smtcNote = $smtcResult.reason
    }
} catch {
    $smtcNote = 'smtc_error'
}
Add-Trace 'smtc-done'

if ($null -eq $track) {
    try {
        Add-Trace 'probe-begin'
        $sessions = @(Get-AudioSessions | Where-Object { $_.state -eq 1 })
        Add-Trace 'probe-done'
        if ($sessions.Count -gt 0) {
            $track = Get-WindowTrack $sessions
            Add-Trace 'window-done'
            if ($null -eq $track -and $null -eq $smtcNote) { $smtcNote = 'no_audible_window' }
        } elseif ($null -eq $smtcNote) {
            $smtcNote = 'no_active_audio_session'
        }
    } catch {
        if ($null -eq $smtcNote) { $smtcNote = 'audio_probe_error: ' + $_.Exception.Message }
    }
}

Add-Trace 'write'
if ($null -eq $track) {
    Write-PayloadWithTrace (New-EmptyTrack $smtcNote)
    exit 0
}

Write-PayloadWithTrace $track
exit 0
