param(
  [int]$TargetPid,
  [int]$Seconds = 8,
  [string]$OutPath = "$env:TEMP\lt-procraw.pcm"
)
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.IO;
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
public static class ProcDump {
    const string PATH = "VAD\\Process_Loopback";
    [DllImport("Mmdevapi.dll", ExactSpelling = true)]
    static extern int ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid riid, IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation op);

    public static string Run(uint pid, int seconds, string outPath) {
        IntPtr parms = Marshal.AllocHGlobal(12);
        IntPtr pv = Marshal.AllocHGlobal(8 + 2 * IntPtr.Size);
        IAudioClient client = null;
        try {
            Marshal.WriteInt32(parms, 0, 1);
            Marshal.WriteInt32(parms, 4, (int)pid);
            Marshal.WriteInt32(parms, 8, 0);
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
                Marshal.WriteInt16(fmt, 0, 1);
                Marshal.WriteInt16(fmt, 2, 2);
                Marshal.WriteInt32(fmt, 4, 48000);
                Marshal.WriteInt32(fmt, 8, 48000 * 4);
                Marshal.WriteInt16(fmt, 12, 4);
                Marshal.WriteInt16(fmt, 14, 16);
                Marshal.WriteInt16(fmt, 16, 0);
                const uint LOOPBACK = 0x00020000, EVENTCALLBACK = 0x00040000, AUTOCONVERTPCM = 0x80000000;
                hr = client.Initialize(0, LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM, 200000, 0, fmt, IntPtr.Zero);
                if (hr != 0) return "init hr=" + hr.ToString("X8");
            } finally { Marshal.FreeHGlobal(fmt); }
            var ev = new ManualResetEvent(false);
            hr = client.SetEventHandle(ev.SafeWaitHandle.DangerousGetHandle());
            if (hr != 0) return "setevent hr=" + hr.ToString("X8");
            Guid capIid = typeof(IAudioCaptureClient).GUID;
            object svc; hr = client.GetService(ref capIid, out svc);
            if (hr != 0) return "service hr=" + hr.ToString("X8");
            var cap = (IAudioCaptureClient)svc;
            hr = client.Start();
            if (hr != 0) return "start hr=" + hr.ToString("X8");
            long frames = 0; double peak = 0;
            using (var fs = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.Read)) {
                var end = DateTime.UtcNow.AddSeconds(seconds);
                byte[] scratch = new byte[1 << 16];
                while (DateTime.UtcNow < end) {
                    ev.WaitOne(100);
                    uint packet;
                    while (cap.GetNextPacketSize(out packet) == 0 && packet > 0) {
                        IntPtr data; uint n; uint flags; ulong dp, qp;
                        hr = cap.GetBuffer(out data, out n, out flags, out dp, out qp);
                        if (hr != 0) break;
                        if (n > 0) {
                            int bytes = (int)n * 4;
                            if (scratch.Length < bytes) scratch = new byte[bytes];
                            if ((flags & 2) != 0) Array.Clear(scratch, 0, bytes);
                            else Marshal.Copy(data, scratch, 0, bytes);
                            fs.Write(scratch, 0, bytes);
                            frames += n;
                            short[] s = new short[n * 2];
                            Buffer.BlockCopy(scratch, 0, s, 0, bytes);
                            for (int k = 0; k < s.Length; k++) { double v = Math.Abs(s[k]) / 32768.0; if (v > peak) peak = v; }
                        }
                        cap.ReleaseBuffer(n);
                    }
                }
            }
            client.Stop();
            return "ok frames=" + frames + " peak=" + peak.ToString("F4") + " file=" + outPath;
        } finally {
            if (client != null) try { Marshal.ReleaseComObject(client); } catch (Exception) { }
            Marshal.FreeHGlobal(pv); Marshal.FreeHGlobal(parms);
        }
    }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
[ProcDump]::Run([uint32]$TargetPid, $Seconds, $OutPath)
