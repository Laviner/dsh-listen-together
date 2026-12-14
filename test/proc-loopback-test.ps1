$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

[ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAgileObject { }

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IActivateAudioInterfaceCompletionHandler {
    [PreserveSig] int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IActivateAudioInterfaceAsyncOperation {
    [PreserveSig] int GetActivateResult(out int hr, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioClient {
    [PreserveSig] int Initialize(int shareMode, uint flags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint frames);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    [PreserveSig] int GetMixFormat(out IntPtr format);
    [PreserveSig] int GetDevicePeriod(out long def, out long min);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr handle);
    [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioCaptureClient {
    [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    [PreserveSig] int ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
}

[ClassInterface(ClassInterfaceType.None)]
public sealed class CompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject {
    public ManualResetEvent Done = new ManualResetEvent(false);
    public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op) { Done.Set(); return 0; }
}

public static class ProcLoop {
    const string PATH = "VAD\\Process_Loopback";
    [DllImport("Mmdevapi.dll", ExactSpelling = true)]
    static extern int ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid riid, IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation op);

    public static string Run(uint pid, int channels, int seconds, int mode, int bits) {
        IntPtr parms = Marshal.AllocHGlobal(12);
        IntPtr pv = Marshal.AllocHGlobal(8 + 2 * IntPtr.Size);
        IAudioClient client = null;
        try {
            Marshal.WriteInt32(parms, 0, 1);
            Marshal.WriteInt32(parms, 4, (int)pid);
            Marshal.WriteInt32(parms, 8, mode); // 0 include tree, 1 exclude tree
            for (int i = 0; i < 8 + 2 * IntPtr.Size; i++) Marshal.WriteByte(pv, i, 0);
            Marshal.WriteInt16(pv, 0, 65);
            Marshal.WriteInt32(pv, 8, 12);
            Marshal.WriteIntPtr(pv, 8 + IntPtr.Size, parms);
            var h = new CompletionHandler();
            IActivateAudioInterfaceAsyncOperation op;
            Guid iid = typeof(IAudioClient).GUID;
            int hr = ActivateAudioInterfaceAsync(PATH, ref iid, pv, h, out op);
            if (hr != 0) return "activate-call hr=" + hr.ToString("X8");
            if (!h.Done.WaitOne(5000)) return "activate-timeout";
            int res; object iface;
            op.GetActivateResult(out res, out iface);
            if (res != 0) return "activate-result hr=" + res.ToString("X8");
            client = (IAudioClient)iface;
            IntPtr fmt = Marshal.AllocHGlobal(18);
            try {
                int bytes = bits / 8;
                if (bits == 32) Marshal.WriteInt16(fmt, 0, 3); else Marshal.WriteInt16(fmt, 0, 1);
                Marshal.WriteInt16(fmt, 2, (short)channels);
                Marshal.WriteInt32(fmt, 4, 48000);
                Marshal.WriteInt32(fmt, 8, 48000 * channels * bytes);
                Marshal.WriteInt16(fmt, 12, (short)(channels * bytes));
                Marshal.WriteInt16(fmt, 14, (short)bits);
                Marshal.WriteInt16(fmt, 16, 0);
                const uint LOOPBACK = 0x00020000, EVENTCALLBACK = 0x00040000, AUTOCONVERTPCM = 0x80000000;
                hr = client.Initialize(0, LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM, 200000, 0, fmt, IntPtr.Zero);
                if (hr != 0) return "init hr=" + hr.ToString("X8") + " ch=" + channels;
            } finally { Marshal.FreeHGlobal(fmt); }
            var ev = new ManualResetEvent(false);
            hr = client.SetEventHandle(ev.SafeWaitHandle.DangerousGetHandle());
            if (hr != 0) return "setevent hr=" + hr.ToString("X8");
            Guid capIid = typeof(IAudioCaptureClient).GUID;
            object svc;
            hr = client.GetService(ref capIid, out svc);
            if (hr != 0) return "service hr=" + hr.ToString("X8");
            var cap = (IAudioCaptureClient)svc;
            hr = client.Start();
            if (hr != 0) return "start hr=" + hr.ToString("X8");
            double peak = 0; long frames = 0;
            int packets = 0;
            var deadline = DateTime.UtcNow.AddSeconds(seconds);
            while (DateTime.UtcNow < deadline) {
                ev.WaitOne(100);
                uint packet;
                while (cap.GetNextPacketSize(out packet) == 0 && packet > 0) {
                    IntPtr data; uint n; uint flags; ulong dp, qp;
                    hr = cap.GetBuffer(out data, out n, out flags, out dp, out qp);
                    if (hr != 0) break;
                    if (n > 0 && (flags & 2) == 0) {
                        frames += n;
                        packets++;
                        if (bits == 32) { float[] fb = new float[n * channels]; Marshal.Copy(data, fb, 0, fb.Length); for (int k = 0; k < fb.Length; k++) { double v = Math.Abs(fb[k]); if (v > peak) peak = v; } }
                        else { short[] buf = new short[n * channels]; Marshal.Copy(data, buf, 0, buf.Length); for (int k = 0; k < buf.Length; k++) { double v = Math.Abs(buf[k]) / 32768.0; if (v > peak) peak = v; } }
                    }
                    cap.ReleaseBuffer(n);
                }
            }
            client.Stop();
            return "ok ch=" + channels + " frames=" + frames + " packets=" + packets + " peak=" + peak.ToString("F4");
        } finally {
            if (client != null) try { Marshal.ReleaseComObject(client); } catch (Exception) { }
            Marshal.FreeHGlobal(pv); Marshal.FreeHGlobal(parms);
        }
    }
}
'@
Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Threading
$targetPid = [int]$args[0]
$ch = [int]$args[1]
$sec = [int]$args[2]
$mode = if ($args.Count -gt 3) { [int]$args[3] } else { 0 }
$bits = if ($args.Count -gt 4) { [int]$args[4] } else { 16 }
[ProcLoop]::Run([uint32]$targetPid, $ch, $sec, $mode, $bits)
