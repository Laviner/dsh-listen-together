<#
.SYNOPSIS
  Holds the default render endpoint in WASAPI exclusive mode for a few seconds.

.DESCRIPTION
  The acceptance tests use this to reproduce a real exclusive-mode conflict:
  while this process holds the endpoint, any shared-mode loopback capture on
  the same device fails exactly as it would when a player takes the device
  exclusively. Prints one JSON line describing the outcome.

.PARAMETER HoldSeconds
  How long to keep the exclusive stream open. Default 8.

.EXAMPLE
  powershell -NoProfile -File test/hold-exclusive.ps1 -HoldSeconds 8
#>
param([int]$HoldSeconds = 8)

$ErrorActionPreference = 'Stop'

$code = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator
{
    // Vtable order must match the COM interface up to the methods used.
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice
{
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    int OpenPropertyStore(int access, out IntPtr store);
    int GetId(out IntPtr id);
    int GetState(out int state);
}

[StructLayout(LayoutKind.Sequential)]
public struct WAVEFORMATEX
{
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
}

[ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient
{
    int Initialize(int shareMode, int streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr format, IntPtr audioSessionGuid);
    int GetBufferSize(out uint frames);
    int GetStreamLatency(out long latency);
    int GetCurrentPadding(out uint padding);
    int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestMatch);
    int GetMixFormat(out IntPtr format);
    int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    int Start();
    int Stop();
    int Reset();
    int SetEventHandle(IntPtr handle);
    int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

public static class ExclusiveHolder
{
    public static string Run(int holdSeconds)
    {
        object clientObj = null;
        object enumeratorObj = null;
        IMMDevice device = null;
        IntPtr format = IntPtr.Zero;
        string stage = "start";
        try
        {
            enumeratorObj = Activator.CreateInstance(
                Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")));
            var enumerator = (IMMDeviceEnumerator)enumeratorObj;
            stage = "endpoint";
            int hrEndpoint = enumerator.GetDefaultAudioEndpoint(0 /*render*/, 0 /*console*/, out device);
            if (hrEndpoint != 0)
            {
                return Error(stage, hrEndpoint);
            }
            stage = "activate";
            Guid iidClient = typeof(IAudioClient).GUID;
            int hrActivate = device.Activate(ref iidClient, 1 /*CLSCTX_INPROC_SERVER*/, IntPtr.Zero, out clientObj);
            if (hrActivate != 0)
            {
                return Error(stage, hrActivate);
            }
            var client = (IAudioClient)clientObj;
            stage = "format";
            // Mix format is often 32-bit float, which many endpoints reject in
            // exclusive mode; 48 kHz stereo 16-bit PCM is universally accepted.
            var wave = new WAVEFORMATEX();
            wave.wFormatTag = 1;
            wave.nChannels = 2;
            wave.nSamplesPerSec = 48000;
            wave.wBitsPerSample = 16;
            wave.nBlockAlign = 4;
            wave.nAvgBytesPerSec = 192000;
            format = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WAVEFORMATEX)));
            Marshal.StructureToPtr(wave, format, false);
            stage = "initialize";
            int hrInit = client.Initialize(1 /*AUDCLNT_SHAREMODE_EXCLUSIVE*/, 0, 1000000, 1000000, format, IntPtr.Zero);
            if (hrInit != 0)
            {
                return Error(stage, hrInit);
            }
            stage = "held";
            Thread.Sleep(holdSeconds * 1000);
            client.Stop();
            return "{\"ok\":true,\"stage\":\"held\",\"seconds\":" + holdSeconds
                + ",\"channels\":" + wave.nChannels + ",\"rate\":" + wave.nSamplesPerSec + "}";
        }
        catch (Exception ex)
        {
            return "{\"ok\":false,\"stage\":\"" + stage + "\",\"error\":\"" + ex.Message.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\",\"hr\":\"" + ex.HResult.ToString("X8") + "\"}";
        }
        finally
        {
            if (format != IntPtr.Zero) Marshal.FreeCoTaskMem(format);
            if (clientObj != null) Marshal.ReleaseComObject(clientObj);
            if (enumeratorObj != null) Marshal.ReleaseComObject(enumeratorObj);
            if (device != null) Marshal.ReleaseComObject(device);
        }
    }

    static string Error(string stage, int hr)
    {
        return "{\"ok\":false,\"stage\":\"" + stage + "\",\"hr\":\"" + hr.ToString("X8") + "\"}";
    }
}
'@

Add-Type -TypeDefinition $code -Language CSharp | Out-Null
Write-Output ([ExclusiveHolder]::Run($HoldSeconds))
