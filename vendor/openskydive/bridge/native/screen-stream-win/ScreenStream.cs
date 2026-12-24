// openskydive-screen-stream (Windows): a continuous capture of one screen region into named shared memory.
//
// The Windows counterpart of bridge/native/screen-stream (macOS, ScreenCaptureKit). The reader is
// bridge/openskydive_bridge/screen_stream.py; the arguments, handshake and shared-memory layout (version 1) are the
// macOS helper's, so the layout below must match both.
//
// Capture: Windows.Graphics.Capture of the display that holds the region (the display's pixels, so a window that
// comes over the region shows), the region cut out on the GPU into a staging texture and copied into a slot. The
// D3D11 and WGC interop follows the openJiuwen computer-use driver's capture worker
// (os_adapter/windows/Workers/Capture/Program.cs, Apache-2.0).
//
// Protocol:
//   * The parent passes a mapping name with --shm (Local\...). The helper creates the named file mapping (default
//     security: this user), writes the header, starts the capture, then prints exactly one JSON line on stdout
//     ("ready").
//   * After that, stdout carries one 8-byte little-endian sequence number per published frame, written by a thread
//     of its own, so a reader that does not drain the pipe never stalls the capture (notifications coalesce).
//   * Frames go round-robin into `slots` buffers guarded by a per-slot sequence lock (generation odd while writing).
//     The header's latest_seq names the newest complete frame. Each slot carries the frame's capture time
//     (Direct3D11CaptureFrame.SystemRelativeTime), its arrival and publication, and the tracked window's place.
//   * Times are QueryPerformanceCounter nanoseconds (Python's time.perf_counter_ns on Windows).
//   * With --track-window the helper reads that window's place every 50 ms (DWM frame bounds, physical pixels) and
//     its state: on screen, not on screen (minimized, hidden, cloaked: another virtual desktop) or gone.
//   * Positions are physical pixels of the virtual screen (the helper is per-monitor DPI aware); --scale is 1 only.
//   * Windows draws its capture border around the display while the stream runs; it is left on.
//   * No app in front and no confirmations (the header's front and confirm blocks stay 0): WGC has no idle callback.
//   * On failure it prints one JSON line {"error": kind, "message": ...} on stderr and exits:
//     2 usage, 4 stream stopped, 5 system.
//   * It exits on stdin EOF (the parent closed it or died), or a broken stdout.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;

namespace OpenSkydive.ScreenStream
{
    // MARK: layout (must match screen_stream.py and the macOS helper)
    static class H
    {
        internal const uint Magic = 0x5353534F;  // "OSSS"
        internal const uint Version = 2;
        internal const uint FourCCBGRA = 0x42475241;
        internal const int SlotTable = 512, SlotMeta = 96, Page = 16384;
        internal const int magic = 0, version = 4, width = 8, height = 12, bytesPerRow = 16, pixelFormat = 20;
        internal const int slotCount = 24, displayID = 28, slotOffset = 32, slotStride = 40;
        internal const int regionX = 48, regionY = 56, regionW = 64, regionH = 72, scaleX = 80, scaleY = 88;
        internal const int latestSeq = 96, framesSeen = 104, helperPID = 112, windowID = 116, mode = 120;
        internal const int windowSeq = 128, winX = 136, winY = 144, winW = 152, winH = 160, winState = 168, winCheckedNS = 176;
        // per-slot meta
        internal const int sGen = 0, sSeq = 8, sDisplayNS = 16, sPublishNS = 24, sArrivalNS = 32, sPtsNS = 40;
        internal const int sWinX = 48, sWinY = 56, sWinW = 64, sWinH = 72, sWinState = 80;
        internal const long WinNone = 0, WinOnScreen = 1, WinOffScreen = 2, WinGone = 3;
    }

    static class Native
    {
        [StructLayout(LayoutKind.Sequential)]
        internal struct RECT { internal int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        internal struct POINT { internal int X, Y; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        internal struct MONITORINFO
        {
            internal int cbSize;
            internal RECT rcMonitor, rcWork;
            internal uint dwFlags;
        }

        internal delegate bool EnumWindowsProc(IntPtr h, IntPtr lParam);
        internal delegate bool MonitorEnumProc(IntPtr monitor, IntPtr dc, ref RECT rect, IntPtr data);

        [DllImport("user32.dll")] internal static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll")] internal static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
        [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr h, out RECT rect);
        [DllImport("user32.dll")] internal static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] internal static extern IntPtr GetWindowLongPtr(IntPtr h, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowTextW(IntPtr h, StringBuilder text, int max);
        [DllImport("user32.dll")] internal static extern int GetWindowTextLengthW(IntPtr h);
        [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] internal static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern bool GetMonitorInfoW(IntPtr monitor, ref MONITORINFO info);
        [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT rect, int size);
        [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern IntPtr CreateFileMappingW(IntPtr file, IntPtr security, uint protect, uint sizeHigh, uint sizeLow, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern IntPtr MapViewOfFile(IntPtr mapping, uint access, uint offsetHigh, uint offsetLow, UIntPtr bytes);
        [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")] internal static extern void Copy(IntPtr dst, IntPtr src, UIntPtr bytes);
        [DllImport("kernel32.dll", EntryPoint = "RtlFillMemory")] internal static extern void Fill(IntPtr dst, UIntPtr bytes, byte value);
        [DllImport("d3d11.dll")]
        internal static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr levels, uint count, uint version, out IntPtr device, out int level, out IntPtr context);
        [DllImport("d3d11.dll")] internal static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr device);

        internal const int DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14;
        internal const int GWL_EXSTYLE = -20;
        internal const long WS_EX_TOOLWINDOW = 0x80;
        internal const uint GW_OWNER = 4;

        // A window's place: its DWM frame bounds (what is drawn, physical pixels), else its window rectangle.
        internal static bool Bounds(IntPtr h, out RECT r)
        {
            if (DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT))) == 0 && r.Right > r.Left)
                return true;
            return GetWindowRect(h, out r);
        }

        internal static bool Cloaked(IntPtr h)
        {
            int cloaked;
            return DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0;
        }

        internal static long State(IntPtr h)
        {
            if (!IsWindow(h)) return H.WinGone;
            if (IsIconic(h) || !IsWindowVisible(h) || Cloaked(h)) return H.WinOffScreen;
            return H.WinOnScreen;
        }
    }

    // D3D11 calls by vtable slot (no projection of ID3D11Device / ID3D11DeviceContext in .NET Framework).
    static class D3D
    {
        [StructLayout(LayoutKind.Sequential)]
        internal struct TEXTURE2D_DESC
        {
            internal uint Width, Height, MipLevels, ArraySize;
            internal int Format;
            internal uint SampleCount, SampleQuality;
            internal int Usage;
            internal uint BindFlags, CPUAccessFlags, MiscFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct BOX { internal uint Left, Top, Front, Right, Bottom, Back; }

        [StructLayout(LayoutKind.Sequential)]
        internal struct MAPPED { internal IntPtr Data; internal uint RowPitch, DepthPitch; }

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        internal delegate int CreateTexture2D(IntPtr self, ref TEXTURE2D_DESC desc, IntPtr initial, out IntPtr texture);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        internal delegate int Map(IntPtr self, IntPtr resource, uint sub, int type, uint flags, out MAPPED mapped);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        internal delegate void Unmap(IntPtr self, IntPtr resource, uint sub);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        internal delegate void CopySubresourceRegion(IntPtr self, IntPtr dst, uint dstSub, uint x, uint y, uint z, IntPtr src, uint srcSub, ref BOX box);

        // ID3D11Device: CreateTexture2D is slot 5. ID3D11DeviceContext: Map 14, Unmap 15, CopySubresourceRegion 46.
        internal const int SlotCreateTexture2D = 5, SlotMap = 14, SlotUnmap = 15, SlotCopySubresourceRegion = 46;
        internal const int DXGI_FORMAT_B8G8R8A8_UNORM = 87, USAGE_STAGING = 3, MAP_READ = 1;
        internal const uint CPU_ACCESS_READ = 0x20000;
        internal static readonly Guid IID_Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
        internal static readonly Guid IID_DXGIDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");

        internal static T Slot<T>(IntPtr obj, int index) where T : class
        {
            IntPtr vtable = Marshal.ReadIntPtr(obj);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtable, index * IntPtr.Size), typeof(T));
        }
    }

    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ICaptureItemInterop
    {
        IntPtr CreateForWindow(IntPtr window, ref Guid iid);
        IntPtr CreateForMonitor(IntPtr monitor, ref Guid iid);
    }

    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDxgiInterfaceAccess
    {
        IntPtr GetInterface(ref Guid iid);
    }

    static class Clock
    {
        static readonly long Frequency = Stopwatch.Frequency;

        // QueryPerformanceCounter in nanoseconds, as CPython's time.perf_counter_ns on Windows (no overflow).
        internal static long Now()
        {
            long t = Stopwatch.GetTimestamp();
            return t / Frequency * 1000000000L + t % Frequency * 1000000000L / Frequency;
        }
    }

    // The window's app as the driver (computer-use 8f79c0b, NativeWindowApplication) names it: the window's
    // AppUserModelID, and the Start menu's name for that ID when Start has one. Chrome gives each profile and each
    // app window its own ID ("Chrome.<profile>.Default"), and without a Start entry the driver names the app by it.
    static class AppId
    {
        [StructLayout(LayoutKind.Sequential)]
        struct PropertyKey { internal Guid Format; internal uint Id; }

        [StructLayout(LayoutKind.Explicit, Size = 24)]
        struct PropertyValue { [FieldOffset(0)] internal ushort Type; [FieldOffset(8)] internal IntPtr String; }

        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface PropertyStore
        {
            [PreserveSig] int GetCount(out uint count);
            [PreserveSig] int GetAt(uint index, out PropertyKey key);
            [PreserveSig] int GetValue(ref PropertyKey key, out PropertyValue value);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface ShellItem
        {
            [PreserveSig] int BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr value);
            [PreserveSig] int GetParent(out ShellItem parent);
            [PreserveSig] int GetDisplayName(uint kind, out IntPtr value);
        }

        [DllImport("shell32.dll", ExactSpelling = true)]
        static extern int SHGetPropertyStoreForWindow(IntPtr handle, ref Guid iid, out PropertyStore store);
        [DllImport("ole32.dll", ExactSpelling = true)]
        static extern int PropVariantClear(ref PropertyValue value);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern int SHCreateItemInKnownFolder(ref Guid folder, uint flags, string name, ref Guid iid, out ShellItem item);

        // PKEY_AppUserModel_ID; null when the window has none.
        internal static string Of(IntPtr window)
        {
            var iid = typeof(PropertyStore).GUID;
            PropertyStore store;
            if (SHGetPropertyStoreForWindow(window, ref iid, out store) < 0 || store == null) return null;
            var key = new PropertyKey { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 };
            var value = new PropertyValue();
            try
            {
                if (store.GetValue(ref key, out value) < 0 || value.Type != 31) return null;  // VT_LPWSTR
                var id = Marshal.PtrToStringUni(value.String);
                return String.IsNullOrWhiteSpace(id) || id.Length > 128 ? null : id;
            }
            finally
            {
                PropVariantClear(ref value);
                Marshal.ReleaseComObject(store);
            }
        }

        // The Start menu's (AppsFolder) name for the ID, or null.
        internal static string StartName(string id)
        {
            if (String.IsNullOrWhiteSpace(id) || id.Length > 128 || id.IndexOfAny(new[] { '\\', '/', ':' }) >= 0) return null;
            var folder = new Guid("1E87508D-89C2-42F0-8A7E-645A0F50CA58");
            var iid = typeof(ShellItem).GUID;
            ShellItem item;
            if (SHCreateItemInKnownFolder(ref folder, 0, id, ref iid, out item) < 0 || item == null) return null;
            IntPtr value = IntPtr.Zero;
            try { return item.GetDisplayName(0, out value) < 0 ? null : Marshal.PtrToStringUni(value); }
            finally
            {
                Marshal.FreeCoTaskMem(value);
                Marshal.ReleaseComObject(item);
            }
        }
    }

    sealed class Slots
    {
        internal readonly IntPtr Base;
        internal readonly long Size;
        internal readonly string Name;
        internal readonly int Width, Height, BytesPerRow, Count, SlotOffset, SlotStride;
        readonly object windowLock = new object();
        long winX, winY, winW, winH, winState;  // the tracked window's latest place (pixels) and state
        long seq;
        long pending;  // the newest seq not yet notified
        readonly AutoResetEvent notify = new AutoResetEvent(false);
        Stream stdout;

        internal Slots(string name, int width, int height, int count, double[] region, uint windowID)
        {
            Name = name;
            Width = width;
            Height = height;
            BytesPerRow = width * 4;
            Count = count;
            SlotOffset = H.Page;
            SlotStride = (int)(((long)BytesPerRow * height + H.Page - 1) / H.Page * H.Page);
            Size = SlotOffset + (long)SlotStride * count;
            IntPtr mapping = Native.CreateFileMappingW(new IntPtr(-1), IntPtr.Zero, 0x04 /* PAGE_READWRITE */,
                (uint)(Size >> 32), (uint)(Size & 0xFFFFFFFF), name);
            int error = Marshal.GetLastWin32Error();
            if (mapping == IntPtr.Zero) Program.Fail(5, "shm", "CreateFileMapping(" + name + ") failed: " + error);
            if (error == 183 /* ERROR_ALREADY_EXISTS */) Program.Fail(5, "shm", "shared memory " + name + " already exists");
            Base = Native.MapViewOfFile(mapping, 0x0002 | 0x0004 /* FILE_MAP_WRITE | FILE_MAP_READ */, 0, 0, new UIntPtr((ulong)Size));
            if (Base == IntPtr.Zero) Program.Fail(5, "shm", "MapViewOfFile failed: " + Marshal.GetLastWin32Error());
            // The mapping handle stays open for the life of the process: the reader opens it by name.
            Put32(H.magic, H.Magic);
            Put32(H.version, H.Version);
            Put32(H.width, (uint)width);
            Put32(H.height, (uint)height);
            Put32(H.bytesPerRow, (uint)BytesPerRow);
            Put32(H.pixelFormat, H.FourCCBGRA);
            Put32(H.slotCount, (uint)count);
            Put32(H.displayID, 0);
            Put64(H.slotOffset, SlotOffset);
            Put64(H.slotStride, SlotStride);
            PutF(H.regionX, region[0]);
            PutF(H.regionY, region[1]);
            PutF(H.regionW, region[2]);
            PutF(H.regionH, region[3]);
            PutF(H.scaleX, width / region[2]);
            PutF(H.scaleY, height / region[3]);
            Put32(H.helperPID, (uint)Process.GetCurrentProcess().Id);
            Put32(H.windowID, windowID);
            Put32(H.mode, 0);  // region
            Thread.MemoryBarrier();
        }

        void Put32(int off, uint v) { Marshal.WriteInt32(Base, off, unchecked((int)v)); }
        void Put64(int off, long v) { Marshal.WriteInt64(Base, off, v); }
        void PutF(int off, double v) { Put64(off, BitConverter.DoubleToInt64Bits(v)); }
        long Get64(int off) { return Marshal.ReadInt64(Base, off); }

        internal void SetWindow(Native.RECT r, long state)
        {
            lock (windowLock)
            {
                winX = r.Left; winY = r.Top; winW = r.Right - r.Left; winH = r.Bottom - r.Top; winState = state;
                long g = Get64(H.windowSeq);
                Put64(H.windowSeq, g + 1);  // odd: being written
                Thread.MemoryBarrier();
                PutF(H.winX, winX);
                PutF(H.winY, winY);
                PutF(H.winW, winW);
                PutF(H.winH, winH);
                Put64(H.winState, state);
                Put64(H.winCheckedNS, Clock.Now());
                Thread.MemoryBarrier();
                Put64(H.windowSeq, g + 2);
            }
        }

        internal delegate void Fill(IntPtr dst);

        // Publish one frame; `fill` writes Height rows of BytesPerRow bytes. Called from the capture thread only.
        internal void Publish(long captureNS, long arrivalNS, long ptsNS, long framesSeen, Fill fill)
        {
            long x, y, w, h, s;
            lock (windowLock) { x = winX; y = winY; w = winW; h = winH; s = winState; }
            seq += 1;
            int slot = (int)((seq - 1) % Count);
            int meta = H.SlotTable + slot * H.SlotMeta;
            long gen = Get64(meta + H.sGen);
            Put64(meta + H.sGen, gen + 1);  // odd: the slot is being written
            Thread.MemoryBarrier();
            fill(new IntPtr(Base.ToInt64() + SlotOffset + (long)slot * SlotStride));
            Put64(meta + H.sSeq, seq);
            Put64(meta + H.sDisplayNS, captureNS);
            Put64(meta + H.sArrivalNS, arrivalNS);
            Put64(meta + H.sPtsNS, ptsNS);
            PutF(meta + H.sWinX, x);
            PutF(meta + H.sWinY, y);
            PutF(meta + H.sWinW, w);
            PutF(meta + H.sWinH, h);
            Put64(meta + H.sWinState, s);
            Put64(meta + H.sPublishNS, Clock.Now());
            Thread.MemoryBarrier();
            Put64(meta + H.sGen, gen + 2);  // even: the slot is stable
            Put64(H.framesSeen, framesSeen);
            Thread.MemoryBarrier();
            Put64(H.latestSeq, seq);
            Interlocked.Exchange(ref pending, seq);
            notify.Set();
        }

        // After the ready line: one thread writes the newest seq for each wake-up (they coalesce while it blocks).
        internal void StartNotifying(Stream output)
        {
            stdout = output;
            var t = new Thread(() =>
            {
                var bytes = new byte[8];
                long sent = 0;
                while (true)
                {
                    notify.WaitOne();
                    long now = Interlocked.Read(ref pending);
                    if (now == sent) continue;
                    sent = now;
                    for (int i = 0; i < 8; i++) bytes[i] = (byte)(now >> (8 * i));
                    try
                    {
                        stdout.Write(bytes, 0, 8);
                        stdout.Flush();
                    }
                    catch (IOException) { Program.Exit(0); }  // the reader is gone
                    catch (ObjectDisposedException) { Program.Exit(0); }
                }
            });
            t.IsBackground = true;
            t.Name = "notify";
            t.Start();
        }
    }

    sealed class Options
    {
        internal string Shm = "";
        internal double[] Rect;
        internal long TrackWindow;
        internal int Fps = 60, SlotCount = 3;
        internal bool Cursor, ListWindows, ListDisplays;
        internal int[] Synthetic;
    }

    static class Program
    {
        static readonly object exitLock = new object();

        internal static void Fail(int code, string kind, string message)
        {
            lock (exitLock)
            {
                var line = new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "error", kind }, { "message", message } });
                try
                {
                    var err = Console.OpenStandardError();
                    var bytes = Encoding.UTF8.GetBytes(line + "\n");
                    err.Write(bytes, 0, bytes.Length);
                    err.Flush();
                }
                catch (IOException) { }
                Environment.Exit(code);
            }
        }

        internal static void Exit(int code)
        {
            lock (exitLock) { Environment.Exit(code); }
        }

        static Options Parse(string[] args)
        {
            var o = new Options();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                Func<string> next = () =>
                {
                    if (i + 1 >= args.Length) Fail(2, "usage", "missing value for " + a);
                    return args[++i];
                };
                switch (a)
                {
                    case "--shm": o.Shm = next(); break;
                    case "--rect":
                        {
                            var parts = next().Split(',');
                            var r = new double[4];
                            if (parts.Length != 4) Fail(2, "usage", "--rect wants x,y,w,h");
                            for (int k = 0; k < 4; k++)
                                if (!double.TryParse(parts[k], NumberStyles.Float, CultureInfo.InvariantCulture, out r[k]))
                                    Fail(2, "usage", "--rect wants x,y,w,h");
                            if (r[2] <= 0 || r[3] <= 0) Fail(2, "usage", "--rect wants x,y,w,h");
                            o.Rect = r;
                            break;
                        }
                    case "--track-window":
                        if (!long.TryParse(next(), out o.TrackWindow)) Fail(2, "usage", "--track-window wants a window handle");
                        break;
                    case "--window":
                        Fail(2, "usage", "the Windows screen stream captures a region only (--rect, with --track-window)");
                        break;
                    case "--fps": int.TryParse(next(), out o.Fps); break;
                    case "--slots": int.TryParse(next(), out o.SlotCount); break;
                    case "--scale":
                        {
                            double s;
                            if (!double.TryParse(next(), NumberStyles.Float, CultureInfo.InvariantCulture, out s) || Math.Abs(s - 1) > 1e-3)
                                Fail(2, "usage", "--scale must be 1 on Windows: frames are at the screen's pixels");
                            break;
                        }
                    case "--cursor": o.Cursor = true; break;
                    case "--front-own": next(); break;  // macOS only; the reader asks the system for the app in front
                    case "--synthetic":
                        {
                            var p = next().Split('x');
                            int w, h;
                            if (p.Length != 2 || !int.TryParse(p[0], out w) || !int.TryParse(p[1], out h) || w <= 0 || h <= 0)
                                Fail(2, "usage", "--synthetic wants WxH");
                            o.Synthetic = new[] { int.Parse(p[0]), int.Parse(p[1]) };
                            break;
                        }
                    case "--list-windows": o.ListWindows = true; break;
                    case "--list-displays": o.ListDisplays = true; break;
                    default: Fail(2, "usage", "unknown argument " + a); break;
                }
            }
            if (!o.ListWindows && !o.ListDisplays)
            {
                if (o.Shm.Length == 0) Fail(2, "usage", "--shm is required");
                if (o.Fps < 1 || o.Fps > 240) Fail(2, "usage", "--fps must be 1...240");
                if (o.SlotCount < 2 || o.SlotCount > 8) Fail(2, "usage", "--slots must be 2...8");
                if (o.Rect == null && o.Synthetic == null) Fail(2, "usage", "give --rect");
            }
            return o;
        }

        // MARK: listings (no capture)

        static string Exe(uint pid)
        {
            IntPtr h = Native.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var name = new StringBuilder(1024);
                int size = name.Capacity;
                return Native.QueryFullProcessImageNameW(h, 0, name, ref size) ? name.ToString(0, size) : null;
            }
            finally { Native.CloseHandle(h); }
        }

        // The app's names: the program's description and product (the names people and Start know it by) and its
        // file name without .exe. The first is the window's "app".
        static List<string> Names(uint pid)
        {
            var names = new List<string>();
            string path = Exe(pid);
            if (path == null) return names;
            try
            {
                var info = FileVersionInfo.GetVersionInfo(path);
                foreach (var n in new[] { info.FileDescription, info.ProductName })
                    if (!String.IsNullOrWhiteSpace(n) && !names.Contains(n.Trim())) names.Add(n.Trim());
            }
            catch (Exception) { }
            string file = Path.GetFileNameWithoutExtension(path);
            if (!String.IsNullOrEmpty(file) && !names.Contains(file)) names.Add(file);
            return names;
        }

        // The process's names, then the window's AppUserModelID and its Start menu name (as the driver names the app),
        // when they are not among them already. The process's first name stays the window's "app".
        static List<string> WithAppId(List<string> process, IntPtr window, Dictionary<string, string> startNames)
        {
            string id = AppId.Of(window);
            if (id == null) return process;
            string start;
            if (!startNames.TryGetValue(id, out start)) startNames[id] = start = AppId.StartName(id);
            var n = new List<string>(process);
            foreach (var name in new[] { id, start })
                if (!String.IsNullOrWhiteSpace(name) && !n.Contains(name.Trim())) n.Add(name.Trim());
            return n;
        }

        static object ListWindows()
        {
            var list = new List<object>();
            var names = new Dictionary<uint, List<string>>();
            var startNames = new Dictionary<string, string>();
            Native.EnumWindows((h, _) =>
            {
                if (!Native.IsWindowVisible(h)) return true;
                Native.RECT r;
                if (!Native.Bounds(h, out r) || r.Right <= r.Left || r.Bottom <= r.Top) return true;
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                List<string> n;
                if (!names.TryGetValue(pid, out n)) names[pid] = n = Names(pid);
                n = WithAppId(n, h, startNames);
                var title = new StringBuilder(Native.GetWindowTextLengthW(h) + 1);
                Native.GetWindowTextW(h, title, title.Capacity);
                long ex = Native.GetWindowLongPtr(h, Native.GWL_EXSTYLE).ToInt64();
                bool normal = Native.GetWindow(h, Native.GW_OWNER) == IntPtr.Zero && (ex & Native.WS_EX_TOOLWINDOW) == 0;
                list.Add(new Dictionary<string, object> {
                    { "id", h.ToInt64() }, { "pid", pid }, { "app", n.Count > 0 ? n[0] : "" }, { "names", n },
                    { "title", title.ToString() }, { "layer", normal ? 0 : 1 },
                    { "on_screen", !Native.IsIconic(h) && !Native.Cloaked(h) },
                    { "x", r.Left }, { "y", r.Top }, { "width", r.Right - r.Left }, { "height", r.Bottom - r.Top },
                });
                return true;
            }, IntPtr.Zero);
            return list;
        }

        static object ListDisplays()
        {
            var list = new List<object>();
            int index = 0;
            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr m, IntPtr dc, ref Native.RECT _, IntPtr d) =>
            {
                var info = new Native.MONITORINFO();
                info.cbSize = Marshal.SizeOf(typeof(Native.MONITORINFO));
                if (Native.GetMonitorInfoW(m, ref info))
                {
                    var r = info.rcMonitor;
                    list.Add(new Dictionary<string, object> {
                        { "id", index }, { "main", (info.dwFlags & 1) != 0 },
                        { "x", r.Left }, { "y", r.Top }, { "width", r.Right - r.Left }, { "height", r.Bottom - r.Top },
                        { "pixel_width", r.Right - r.Left }, { "pixel_height", r.Bottom - r.Top },
                    });
                }
                index++;
                return true;
            }, IntPtr.Zero);
            return list;
        }

        static void PrintJson(object value)
        {
            var serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = int.MaxValue;
            var bytes = Encoding.UTF8.GetBytes(serializer.Serialize(value) + "\n");
            var output = Console.OpenStandardOutput();
            output.Write(bytes, 0, bytes.Length);
            output.Flush();
        }

        // MARK: lifetime

        static void WatchStdin()
        {
            var t = new Thread(() =>
            {
                var input = Console.OpenStandardInput();
                var buffer = new byte[256];
                try { while (input.Read(buffer, 0, buffer.Length) > 0) { } }
                catch (IOException) { }
                Exit(0);
            });
            t.IsBackground = true;
            t.Name = "stdin";
            t.Start();
        }

        static void TrackWindow(IntPtr window, Slots slots)
        {
            Action read = () =>
            {
                Native.RECT r;
                long state = Native.State(window);
                if (state == H.WinGone || !Native.Bounds(window, out r)) r = new Native.RECT();
                slots.SetWindow(r, state);
            };
            read();
            var t = new Thread(() =>
            {
                while (true)
                {
                    Thread.Sleep(50);
                    read();
                }
            });
            t.IsBackground = true;
            t.Name = "window";
            t.Start();
        }

        static void AnnounceReady(Slots slots, Options o, string source, long window)
        {
            var line = new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
                { "ready", true }, { "shm", slots.Name }, { "size", slots.Size }, { "width", slots.Width },
                { "height", slots.Height }, { "pid", Process.GetCurrentProcess().Id }, { "display", 0 },
                { "fps", o.Fps }, { "source", source }, { "mode", "region" }, { "window", window },
                { "capture_time", true },
            });
            var output = Console.OpenStandardOutput();
            var bytes = Encoding.UTF8.GetBytes(line + "\n");
            output.Write(bytes, 0, bytes.Length);
            output.Flush();
            slots.StartNotifying(output);
        }

        // MARK: synthetic frames (tests: no capture)

        static void RunSynthetic(Options o)
        {
            int w = o.Synthetic[0], h = o.Synthetic[1];
            double[] region = o.Rect ?? new double[] { 0, 0, w, h };
            var slots = new Slots(o.Shm, w, h, o.SlotCount, region, (uint)o.TrackWindow);
            if (o.TrackWindow != 0) TrackWindow(new IntPtr(o.TrackWindow), slots);
            AnnounceReady(slots, o, "synthetic", o.TrackWindow);
            long n = 0;
            var period = TimeSpan.FromTicks(TimeSpan.TicksPerSecond / o.Fps);
            while (true)
            {
                n++;
                byte v = (byte)(n & 0xFF);
                long t = Clock.Now();
                slots.Publish(t, t, t, n, dst => Native.Fill(dst, new UIntPtr((ulong)slots.BytesPerRow * (ulong)slots.Height), v));
                Thread.Sleep(period);
            }
        }

        // MARK: capture

        static IntPtr nativeDevice, context;

        static IDirect3DDevice Device()
        {
            IntPtr dxgi = IntPtr.Zero, inspectable = IntPtr.Zero;
            int level;
            // Hardware, else WARP; BGRA support (0x20).
            int hr = Native.D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out nativeDevice, out level, out context);
            if (hr < 0)
                hr = Native.D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out nativeDevice, out level, out context);
            Marshal.ThrowExceptionForHR(hr);
            try
            {
                Guid iid = D3D.IID_DXGIDevice;
                Marshal.ThrowExceptionForHR(Marshal.QueryInterface(nativeDevice, ref iid, out dxgi));
                Marshal.ThrowExceptionForHR(Native.CreateDirect3D11DeviceFromDXGIDevice(dxgi, out inspectable));
                return (IDirect3DDevice)Marshal.GetObjectForIUnknown(inspectable);
            }
            finally
            {
                if (inspectable != IntPtr.Zero) Marshal.Release(inspectable);
                if (dxgi != IntPtr.Zero) Marshal.Release(dxgi);
            }
        }

        static GraphicsCaptureItem MonitorItem(IntPtr monitor)
        {
            var iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");  // IGraphicsCaptureItem
            var factory = (ICaptureItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
            IntPtr pointer = factory.CreateForMonitor(monitor, ref iid);
            try { return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(pointer); }
            finally { Marshal.Release(pointer); }
        }

        static void RunCapture(Options o)
        {
            if (!GraphicsCaptureSession.IsSupported())
                Fail(5, "system", "Windows.Graphics.Capture is not available here (Windows 10 2004 or later is needed)");
            int x = (int)Math.Round(o.Rect[0]), y = (int)Math.Round(o.Rect[1]);
            int w = (int)Math.Round(o.Rect[2]), h = (int)Math.Round(o.Rect[3]);
            var centre = new Native.POINT { X = x + w / 2, Y = y + h / 2 };
            IntPtr monitor = Native.MonitorFromPoint(centre, 0 /* MONITOR_DEFAULTTONULL */);
            var info = new Native.MONITORINFO();
            info.cbSize = Marshal.SizeOf(typeof(Native.MONITORINFO));
            if (monitor == IntPtr.Zero || !Native.GetMonitorInfoW(monitor, ref info))
                Fail(2, "usage", "rect " + x + "," + y + "," + w + "," + h + " is not inside any display");
            var m = info.rcMonitor;
            if (x < m.Left || y < m.Top || x + w > m.Right || y + h > m.Bottom)
                Fail(2, "usage", "rect " + x + "," + y + "," + w + "," + h + " is not inside one display (" +
                     m.Left + "," + m.Top + "," + (m.Right - m.Left) + "," + (m.Bottom - m.Top) + ")");

            IDirect3DDevice device = Device();
            var item = MonitorItem(monitor);
            var size = item.Size;
            if (size.Width != m.Right - m.Left || size.Height != m.Bottom - m.Top)
                Fail(5, "system", "the display's capture is " + size.Width + "x" + size.Height + ", not its " +
                     (m.Right - m.Left) + "x" + (m.Bottom - m.Top) + " pixels");

            var desc = new D3D.TEXTURE2D_DESC {
                Width = (uint)w, Height = (uint)h, MipLevels = 1, ArraySize = 1, Format = D3D.DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleCount = 1, SampleQuality = 0, Usage = D3D.USAGE_STAGING, BindFlags = 0,
                CPUAccessFlags = D3D.CPU_ACCESS_READ, MiscFlags = 0,
            };
            IntPtr staging;
            Marshal.ThrowExceptionForHR(D3D.Slot<D3D.CreateTexture2D>(nativeDevice, D3D.SlotCreateTexture2D)(nativeDevice, ref desc, IntPtr.Zero, out staging));
            var copy = D3D.Slot<D3D.CopySubresourceRegion>(context, D3D.SlotCopySubresourceRegion);
            var map = D3D.Slot<D3D.Map>(context, D3D.SlotMap);
            var unmap = D3D.Slot<D3D.Unmap>(context, D3D.SlotUnmap);
            var box = new D3D.BOX {
                Left = (uint)(x - m.Left), Top = (uint)(y - m.Top), Front = 0,
                Right = (uint)(x - m.Left + w), Bottom = (uint)(y - m.Top + h), Back = 1,
            };

            var region = new double[] { x, y, w, h };
            var slots = new Slots(o.Shm, w, h, o.SlotCount, region, (uint)o.TrackWindow);
            if (o.TrackWindow != 0) TrackWindow(new IntPtr(o.TrackWindow), slots);

            var arrived = new AutoResetEvent(false);
            var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size);
            var session = pool.CreateCaptureSession(item);
            if (Windows.Foundation.Metadata.ApiInformation.IsPropertyPresent("Windows.Graphics.Capture.GraphicsCaptureSession", "IsCursorCaptureEnabled"))
                session.IsCursorCaptureEnabled = o.Cursor;
            // The system's capture border stays (as in the driver): it shows the person that the screen is being read.
            pool.FrameArrived += (p, a) => arrived.Set();
            item.Closed += (i, a) => Fail(4, "stream", "the display's capture ended (display removed or changed)");
            session.StartCapture();
            AnnounceReady(slots, o, "windows.graphics.capture", o.TrackWindow);

            long seen = 0;
            var textureIID = D3D.IID_Texture2D;
            while (true)
            {
                arrived.WaitOne(250);
                Direct3D11CaptureFrame frame = null, older;
                try
                {
                    // The newest frame only: older ones waiting in the pool are dropped.
                    while ((older = pool.TryGetNextFrame()) != null)
                    {
                        if (frame != null) frame.Dispose();
                        frame = older;
                    }
                    if (frame == null) continue;
                    long arrival = Clock.Now();
                    seen++;
                    if (frame.ContentSize.Width != size.Width || frame.ContentSize.Height != size.Height)
                        Fail(4, "stream", "the display changed size during the stream");
                    long capture = frame.SystemRelativeTime.Ticks * 100;  // QPC time in 100 ns units
                    // Measured on Windows 11 over Remote Desktop: about 23 ms after arrival, so not when the pixels were
                    // read (most likely the compositor's target time). A frame is never published as newer than its
                    // arrival: a later capture time would make it look fresher than it is.
                    capture = Math.Min(capture, arrival);
                    var access = (IDxgiInterfaceAccess)(object)frame.Surface;
                    IntPtr texture = access.GetInterface(ref textureIID);
                    try
                    {
                        copy(context, staging, 0, 0, 0, 0, texture, 0, ref box);
                    }
                    finally { Marshal.Release(texture); }
                    D3D.MAPPED mapped;
                    Marshal.ThrowExceptionForHR(map(context, staging, 0, D3D.MAP_READ, 0, out mapped));
                    try
                    {
                        slots.Publish(capture, arrival, capture, seen, dst =>
                        {
                            if (mapped.RowPitch == slots.BytesPerRow)
                                Native.Copy(dst, mapped.Data, new UIntPtr((ulong)slots.BytesPerRow * (ulong)slots.Height));
                            else
                                for (int row = 0; row < slots.Height; row++)
                                    Native.Copy(dst + row * slots.BytesPerRow, mapped.Data + (int)(row * mapped.RowPitch),
                                                new UIntPtr((ulong)slots.BytesPerRow));
                        });
                    }
                    finally { unmap(context, staging, 0); }
                }
                catch (Exception error)
                {
                    Fail(4, "stream", "capture failed: " + error.GetType().Name + ": " + error.Message);
                }
                finally
                {
                    if (frame != null) frame.Dispose();
                }
            }
        }

        // Shell properties and Start menu names require STA. Keep capture on the MTA.
        static object ShellWindows()
        {
            object result = null;
            Exception failure = null;
            var thread = new System.Threading.Thread(() => {
                try { result = ListWindows(); }
                catch (Exception error) { failure = error; }
            });
            thread.SetApartmentState(System.Threading.ApartmentState.STA);
            thread.Start();
            thread.Join();
            if (failure != null) throw failure;
            return result;
        }

        [MTAThread]
        static int Main(string[] args)
        {
            Native.SetProcessDpiAwarenessContext(new IntPtr(-4));  // per-monitor v2: positions are physical pixels
            var o = Parse(args);
            if (o.ListWindows) { PrintJson(ShellWindows()); return 0; }
            if (o.ListDisplays) { PrintJson(ListDisplays()); return 0; }
            WatchStdin();
            try
            {
                if (o.Synthetic != null) RunSynthetic(o);
                else RunCapture(o);
            }
            catch (Exception error)
            {
                Fail(5, "system", error.GetType().Name + ": " + error.Message);
            }
            return 0;
        }
    }
}
