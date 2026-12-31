// SPDX-License-Identifier: MIT
// Self-contained native Windows desktop daemon for TARS-CONNECT Live HUD.
// Compiles cleanly with built-in .NET Framework 4.x csc.exe (zero external SDK/NuGet).
// Speaks the exact JSON-line stdin/stdout protocol of scripts/desktop-act.ps1 -Mode daemon.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

internal static class TarsDesktopDaemon
{
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const int SW_RESTORE = 9;

    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] private struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] private struct INPUT { public uint type; public INPUTUNION u; }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    private static readonly HashSet<ushort> HeldKeys = new HashSet<ushort>();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
    private static ImageCodecInfo JpegCodec;

    private static readonly Dictionary<string, ushort> VkMap = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
    {
        { "space", 0x20 }, { "enter", 0x0D }, { "esc", 0x1B }, { "tab", 0x09 }, { "backspace", 0x08 }, { "delete", 0x2E },
        { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
        { "pageup", 0x21 }, { "pagedown", 0x22 }, { "home", 0x24 }, { "end", 0x23 },
        { "shift", 0x10 }, { "ctrl", 0x11 }, { "alt", 0x12 },
        { "volume_up", 0xAF }, { "volume_down", 0xAE }, { "volume_mute", 0xAD },
        { "0", 0x30 }, { "1", 0x31 }, { "2", 0x32 }, { "3", 0x33 }, { "4", 0x34 },
        { "5", 0x35 }, { "6", 0x36 }, { "7", 0x37 }, { "8", 0x38 }, { "9", 0x39 },
        { "a", 0x41 }, { "b", 0x42 }, { "c", 0x43 }, { "d", 0x44 }, { "e", 0x45 }, { "f", 0x46 }, { "g", 0x47 },
        { "h", 0x48 }, { "i", 0x49 }, { "j", 0x4A }, { "k", 0x4B }, { "l", 0x4C }, { "m", 0x4D }, { "n", 0x4E },
        { "o", 0x4F }, { "p", 0x50 }, { "q", 0x51 }, { "r", 0x52 }, { "s", 0x53 }, { "t", 0x54 }, { "u", 0x55 },
        { "v", 0x56 }, { "w", 0x57 }, { "x", 0x58 }, { "y", 0x59 }, { "z", 0x5A },
        { "f1", 0x70 }, { "f2", 0x71 }, { "f3", 0x72 }, { "f4", 0x73 }, { "f5", 0x74 }, { "f6", 0x75 },
        { "f7", 0x76 }, { "f8", 0x77 }, { "f9", 0x78 }, { "f10", 0x79 }, { "f11", 0x7A }, { "f12", 0x7B }
    };

    private static readonly Dictionary<string, ushort[]> SafeCombos = new Dictionary<string, ushort[]>(StringComparer.OrdinalIgnoreCase)
    {
        { "ctrl+l", new ushort[] { 0x11, 0x4C } },
        { "ctrl+t", new ushort[] { 0x11, 0x54 } },
        { "ctrl+w", new ushort[] { 0x11, 0x57 } },
        { "ctrl+f", new ushort[] { 0x11, 0x46 } },
        { "ctrl+a", new ushort[] { 0x11, 0x41 } },
        { "ctrl+c", new ushort[] { 0x11, 0x43 } },
        { "ctrl+v", new ushort[] { 0x11, 0x56 } },
        { "ctrl+x", new ushort[] { 0x11, 0x58 } },
        { "ctrl+z", new ushort[] { 0x11, 0x5A } },
        { "ctrl+y", new ushort[] { 0x11, 0x59 } },
        { "ctrl+s", new ushort[] { 0x11, 0x53 } },
        { "ctrl+r", new ushort[] { 0x11, 0x52 } },
        { "ctrl+shift+t", new ushort[] { 0x11, 0x10, 0x54 } },
        { "ctrl+tab", new ushort[] { 0x11, 0x09 } },
        { "ctrl+shift+tab", new ushort[] { 0x11, 0x10, 0x09 } },
        { "alt+left", new ushort[] { 0x12, 0x25 } },
        { "alt+right", new ushort[] { 0x12, 0x27 } },
        { "alt+tab", new ushort[] { 0x12, 0x09 } },
        { "win+d", new ushort[] { 0x5B, 0x44 } },
        { "win+m", new ushort[] { 0x5B, 0x4D } }
    };

    private static readonly HashSet<string> AllowedApps = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "calc.exe", "notepad.exe", "explorer.exe"
    };

    private static readonly HashSet<string> AllowedUris = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "ms-settings:", "ms-settings:sound", "ms-settings:display", "ms-settings:network"
    };

    private static void EnablePerMonitorDpi()
    {
        try
        {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
        }
        catch
        {
            try { SetProcessDPIAware(); } catch { }
        }
    }

    private static bool GetVisibleWindowRect(IntPtr hwnd, out RECT rect)
    {
        if (DwmGetWindowAttribute(hwnd, 9, out rect, Marshal.SizeOf(typeof(RECT))) == 0
            && (rect.Right - rect.Left) > 0 && (rect.Bottom - rect.Top) > 0)
            return true;
        return GetWindowRect(hwnd, out rect);
    }

    private static bool IsTarsOwnWindow(string title)
    {
        if (string.IsNullOrWhiteSpace(title)) return true;
        return title.StartsWith("TARS LIVE", StringComparison.OrdinalIgnoreCase)
            || title.StartsWith("TARS ORB", StringComparison.OrdinalIgnoreCase)
            || title.StartsWith("TARS CAPTION", StringComparison.OrdinalIgnoreCase)
            || title.StartsWith("TARS INPUT", StringComparison.OrdinalIgnoreCase)
            || title.StartsWith("TARS-CONNECT", StringComparison.OrdinalIgnoreCase)
            || title.IndexOf("com.epicgames.eglv2-siw", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static string GetTitle(IntPtr hwnd)
    {
        var sb = new StringBuilder(256);
        GetWindowText(hwnd, sb, 256);
        return sb.ToString();
    }

    private static string GetCls(IntPtr hwnd)
    {
        var sb = new StringBuilder(128);
        GetClassName(hwnd, sb, 128);
        return sb.ToString();
    }

    private static bool BringToFront(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        try
        {
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            IntPtr fg = GetForegroundWindow();
            if (fg == hwnd) return true;
            uint pid1, pid2;
            uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pid1) : 0;
            uint tgtThread = GetWindowThreadProcessId(hwnd, out pid2);
            uint curThread = GetCurrentThreadId();
            bool aFg = false, aTgt = false;
            try
            {
                if (fgThread != 0 && fgThread != curThread) aFg = AttachThreadInput(curThread, fgThread, true);
                if (tgtThread != 0 && tgtThread != curThread) aTgt = AttachThreadInput(curThread, tgtThread, true);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (aFg) AttachThreadInput(curThread, fgThread, false);
                if (aTgt) AttachThreadInput(curThread, tgtThread, false);
            }
            return GetForegroundWindow() == hwnd;
        }
        catch { return false; }
    }

    private static IntPtr FindWindowByHint(string pattern)
    {
        if (string.IsNullOrWhiteSpace(pattern)) return IntPtr.Zero;
        string[] tokens = pattern.ToLowerInvariant().Split(new char[] { '|', ',', ' ' }, StringSplitOptions.RemoveEmptyEntries);
        IntPtr best = IntPtr.Zero;
        int bestScore = 0;
        IntPtr fg = GetForegroundWindow();
        EnumWindows((hWnd, lParam) =>
        {
            if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
            string title = GetTitle(hWnd);
            if (IsTarsOwnWindow(title)) return true;
            string tl = title.ToLowerInvariant();
            int score = 0;
            foreach (string tk in tokens)
                if (tk.Length >= 1 && tl.Contains(tk)) score += 10;
            if (score > 0 && hWnd == fg) score += 3;
            if (score > bestScore) { bestScore = score; best = hWnd; }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    private static bool LastInputBlocked = false;

    private static bool SendMouseAbs(int px, int py, uint flags, int wheelDelta)
    {
        bool posOk = SetCursorPos(px, py);
        var inp = new INPUT { type = INPUT_MOUSE };
        inp.u.mi.mouseData = wheelDelta;
        inp.u.mi.dwFlags = flags;
        uint sent = SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        bool ok = sent > 0 && posOk;
        if (!ok) LastInputBlocked = true;
        return ok;
    }

    private static bool SendVk(ushort vk, bool keyUp)
    {
        var inp = new INPUT { type = INPUT_KEYBOARD };
        inp.u.ki.wVk = vk;
        inp.u.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
        uint sent = SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        if (sent == 0) LastInputBlocked = true;
        return sent > 0;
    }

    private static int ReleaseAllHeldKeys()
    {
        int count = HeldKeys.Count;
        if (count == 0) return 0;
        foreach (ushort vk in new List<ushort>(HeldKeys))
            try { SendVk(vk, true); } catch { }
        HeldKeys.Clear();
        return count;
    }

    private static bool SendUnicodeString(string text)
    {
        if (string.IsNullOrEmpty(text)) return true;
        var list = new List<INPUT>(text.Length * 2);
        foreach (char ch in text)
        {
            var d = new INPUT { type = INPUT_KEYBOARD };
            d.u.ki.wScan = ch;
            d.u.ki.dwFlags = KEYEVENTF_UNICODE;
            list.Add(d);
            var u = new INPUT { type = INPUT_KEYBOARD };
            u.u.ki.wScan = ch;
            u.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            list.Add(u);
        }
        uint sent = SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        if (sent == 0) LastInputBlocked = true;
        return sent > 0;
    }

    private static byte[] SampleGrayscale(int left, int top, int width, int height, int gw, int gh)
    {
        if (width <= 0 || height <= 0) return null;
        using (var src = new Bitmap(width, height, PixelFormat.Format24bppRgb))
        using (var dst = new Bitmap(gw, gh, PixelFormat.Format24bppRgb))
        {
            using (var g = Graphics.FromImage(src))
                g.CopyFromScreen(left, top, 0, 0, new Size(width, height));
            using (var g2 = Graphics.FromImage(dst))
            {
                g2.InterpolationMode = InterpolationMode.Bilinear;
                g2.DrawImage(src, 0, 0, gw, gh);
            }
            var data = dst.LockBits(new Rectangle(0, 0, gw, gh), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int stride = Math.Abs(data.Stride);
                var raw = new byte[stride * gh];
                Marshal.Copy(data.Scan0, raw, 0, raw.Length);
                var outGray = new byte[gw * gh];
                for (int y = 0; y < gh; y++)
                {
                    int row = y * stride;
                    int oRow = y * gw;
                    for (int x = 0; x < gw; x++)
                    {
                        int p = row + x * 3;
                        outGray[oRow + x] = (byte)((raw[p + 2] * 30 + raw[p + 1] * 59 + raw[p] * 11) / 100);
                    }
                }
                return outGray;
            }
            finally { dst.UnlockBits(data); }
        }
    }

    private static double ComputeDiff(byte[] a, byte[] b, int thr)
    {
        if (a == null || b == null || a.Length == 0 || a.Length != b.Length) return 0.0;
        int changed = 0;
        for (int i = 0; i < a.Length; i++)
            if (Math.Abs(a[i] - b[i]) > thr) changed++;
        return Math.Round((double)changed / a.Length, 4);
    }

    private static Dictionary<string, object> GetRectDict(Rectangle r)
    {
        return new Dictionary<string, object>
        {
            { "left", r.Left }, { "top", r.Top }, { "width", r.Width }, { "height", r.Height }
        };
    }

    private static string Str(Dictionary<string, object> req, string k, string def = "")
    {
        object v;
        return req.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : def;
    }

    private static double Num(Dictionary<string, object> req, string k, double def)
    {
        object v;
        if (!req.TryGetValue(k, out v) || v == null) return def;
        double d;
        return double.TryParse(Convert.ToString(v), System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out d) ? d : def;
    }

    private static int Int(Dictionary<string, object> req, string k, int def)
    {
        return (int)Math.Round(Num(req, k, def));
    }

    private static long Long(Dictionary<string, object> req, string k, long def)
    {
        object v;
        if (!req.TryGetValue(k, out v) || v == null) return def;
        long l;
        return long.TryParse(Convert.ToString(v), out l) ? l : def;
    }

    private static bool Bool(Dictionary<string, object> req, string k, bool def = false)
    {
        object v;
        if (!req.TryGetValue(k, out v) || v == null) return def;
        bool b;
        return bool.TryParse(Convert.ToString(v), out b) ? b : def;
    }

    private static Rectangle ResolveCaptureRect(string scope, string windowHint, int screenIndex, out Dictionary<string, object> winInfo, out IntPtr chosenHwnd)
    {
        var vs = SystemInformation.VirtualScreen;
        var screens = Screen.AllScreens;
        winInfo = null;
        chosenHwnd = IntPtr.Zero;

        if (scope == "full") return vs;
        if (scope == "screen")
        {
            if (screenIndex >= 0 && screenIndex < screens.Length) return screens[screenIndex].Bounds;
            return Screen.PrimaryScreen.Bounds;
        }
        IntPtr hwnd = !string.IsNullOrWhiteSpace(windowHint) ? FindWindowByHint(windowHint) : IntPtr.Zero;
        if (hwnd == IntPtr.Zero)
        {
            IntPtr fg = GetForegroundWindow();
            if (fg != IntPtr.Zero && IsWindowVisible(fg) && !IsIconic(fg) && !IsTarsOwnWindow(GetTitle(fg)))
                hwnd = fg;
        }
        if (hwnd == IntPtr.Zero)
        {
            EnumWindows((h, l) =>
            {
                if (!IsWindowVisible(h) || IsIconic(h)) return true;
                if (IsTarsOwnWindow(GetTitle(h))) return true;
                hwnd = h;
                return false;
            }, IntPtr.Zero);
        }
        if (hwnd != IntPtr.Zero)
        {
            RECT wr;
            if (GetVisibleWindowRect(hwnd, out wr))
            {
                int w = wr.Right - wr.Left;
                int h = wr.Bottom - wr.Top;
                if (w > 40 && h > 40)
                {
                    chosenHwnd = hwnd;
                    uint pid;
                    GetWindowThreadProcessId(hwnd, out pid);
                    var r = new Rectangle(wr.Left, wr.Top, w, h);
                    winInfo = new Dictionary<string, object>
                    {
                        { "title", GetTitle(hwnd) },
                        { "className", GetCls(hwnd) },
                        { "processId", (int)pid },
                        { "hwnd", hwnd.ToInt64() },
                        { "rect", GetRectDict(r) }
                    };
                    return r;
                }
            }
        }
        return Screen.PrimaryScreen.Bounds;
    }

    private static List<Dictionary<string, object>> CollectUiaMarks(IntPtr hwnd, Rectangle capRect, Rectangle vs, int maxMarks)
    {
        var marks = new List<Dictionary<string, object>>();
        if (maxMarks <= 0 || hwnd == IntPtr.Zero) return marks;
        try
        {
            var root = AutomationElement.FromHandle(hwnd);
            if (root == null) return marks;
            var cond = new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem)
            );
            var els = root.FindAll(TreeScope.Subtree, cond);
            int id = 1;
            for (int i = 0; i < els.Count && marks.Count < maxMarks; i++)
            {
                try
                {
                    var el = els[i];
                    var cur = el.Current;
                    if (cur.IsOffscreen) continue;
                    var br = cur.BoundingRectangle;
                    if (br.Width < 10 || br.Height < 10 || double.IsInfinity(br.Left) || double.IsNaN(br.Left)) continue;
                    double cxPx = br.Left + br.Width / 2.0;
                    double cyPx = br.Top + br.Height / 2.0;
                    if (cxPx < capRect.Left || cxPx > capRect.Right || cyPx < capRect.Top || cyPx > capRect.Bottom) continue;
                    double nx = (cxPx - capRect.Left) / Math.Max(1.0, capRect.Width);
                    double ny = (cyPx - capRect.Top) / Math.Max(1.0, capRect.Height);
                    double vsX = (cxPx - vs.Left) / Math.Max(1.0, vs.Width);
                    double vsY = (cyPx - vs.Top) / Math.Max(1.0, vs.Height);
                    string typeName = cur.ControlType != null ? cur.ControlType.ProgrammaticName.Replace("ControlType.", "") : "Control";
                    marks.Add(new Dictionary<string, object>
                    {
                        { "id", id++ },
                        { "name", (cur.Name ?? "").Trim() },
                        { "type", typeName },
                        { "isPassword", cur.IsPassword },
                        { "x", Math.Round((br.Left - capRect.Left) / Math.Max(1.0, capRect.Width), 4) },
                        { "y", Math.Round((br.Top - capRect.Top) / Math.Max(1.0, capRect.Height), 4) },
                        { "w", Math.Round(br.Width / Math.Max(1.0, capRect.Width), 4) },
                        { "h", Math.Round(br.Height / Math.Max(1.0, capRect.Height), 4) },
                        { "cx", Math.Round(nx, 4) },
                        { "cy", Math.Round(ny, 4) },
                        { "vsX", Math.Round(Math.Max(0.0, Math.Min(1.0, vsX)), 4) },
                        { "vsY", Math.Round(Math.Max(0.0, Math.Min(1.0, vsY)), 4) },
                        { "px", (int)Math.Round(cxPx) },
                        { "py", (int)Math.Round(cyPx) }
                    });
                }
                catch { }
            }
        }
        catch { }
        return marks;
    }

    private static string EncodeJpegBase64(Bitmap bmp, int quality)
    {
        using (var ms = new MemoryStream())
        using (var ep = new EncoderParameters(1))
        {
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(30, Math.Min(95, quality)));
            bmp.Save(ms, JpegCodec, ep);
            return Convert.ToBase64String(ms.ToArray());
        }
    }

    private static Dictionary<string, object> HandleObserve(Dictionary<string, object> req, string mode)
    {
        var sw = Stopwatch.StartNew();
        var vs = SystemInformation.VirtualScreen;
        string scope = Str(req, "scope", "active");
        string windowHint = Str(req, "windowHint", "");
        int screenIndex = Int(req, "screenIndex", -1);
        int maxWidth = Math.Max(320, Math.Min(1600, Int(req, "maxWidth", 1280)));
        int quality = Math.Max(30, Math.Min(92, Int(req, "quality", 74)));
        int maxMarks = Math.Max(0, Math.Min(60, Int(req, "maxMarks", 24)));
        double lastClickX = Num(req, "lastClickX", -1.0);
        double lastClickY = Num(req, "lastClickY", -1.0);
        double lastClickVsX = Num(req, "lastClickVsX", -1.0);
        double lastClickVsY = Num(req, "lastClickVsY", -1.0);
        double regX = Num(req, "x", -1.0);
        double regY = Num(req, "y", -1.0);
        double regW = Num(req, "toX", 0.0);
        double regH = Num(req, "toY", 0.0);

        Dictionary<string, object> winInfo;
        IntPtr chosenHwnd;
        Rectangle capRect = ResolveCaptureRect(scope, windowHint, screenIndex, out winInfo, out chosenHwnd);
        Rectangle fullRect = capRect;
        bool isRegionZoom = false;
        if (regX >= 0.0 && regY >= 0.0 && regW > 0.05 && regH > 0.05)
        {
            isRegionZoom = true;
            int rl = capRect.Left + (int)Math.Round(regX * capRect.Width);
            int rt = capRect.Top + (int)Math.Round(regY * capRect.Height);
            int rw = Math.Max(32, (int)Math.Round(regW * capRect.Width));
            int rh = Math.Max(32, (int)Math.Round(regH * capRect.Height));
            capRect = new Rectangle(rl, rt, Math.Min(rw, capRect.Right - rl), Math.Min(rh, capRect.Bottom - rt));
        }

        int outW = capRect.Width;
        int outH = capRect.Height;
        if (outW > maxWidth)
        {
            double scale = (double)maxWidth / outW;
            outW = maxWidth;
            outH = Math.Max(1, (int)Math.Round(outH * scale));
        }

        string b64;
        var marks = mode == "observe" ? CollectUiaMarks(chosenHwnd, capRect, vs, maxMarks) : new List<Dictionary<string, object>>();
        using (var fullBmp = new Bitmap(capRect.Width, capRect.Height, PixelFormat.Format24bppRgb))
        {
            using (var g = Graphics.FromImage(fullBmp))
                g.CopyFromScreen(capRect.Left, capRect.Top, 0, 0, new Size(capRect.Width, capRect.Height));
            using (var outBmp = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
            {
                using (var g2 = Graphics.FromImage(outBmp))
                {
                    g2.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g2.DrawImage(fullBmp, 0, 0, outW, outH);
                    if (mode == "observe")
                    {
                        using (var gridPen = new Pen(Color.FromArgb(22, 180, 220, 255), 1f))
                        using (var font = new Font("Consolas", 9f))
                        using (var txtBrush = new SolidBrush(Color.FromArgb(140, 210, 240, 255)))
                        {
                            for (int i = 1; i <= 9; i++)
                            {
                                float gx = outW * i / 10f;
                                float gy = outH * i / 10f;
                                g2.DrawLine(gridPen, gx, 0, gx, outH);
                                g2.DrawLine(gridPen, 0, gy, outW, gy);
                                double lx = isRegionZoom ? ((capRect.Left - fullRect.Left + (capRect.Width * i / 10.0)) / Math.Max(1.0, (double)fullRect.Width)) : (i / 10.0);
                                double ly = isRegionZoom ? ((capRect.Top - fullRect.Top + (capRect.Height * i / 10.0)) / Math.Max(1.0, (double)fullRect.Height)) : (i / 10.0);
                                string lblX = isRegionZoom ? lx.ToString("0.00") : ("0." + i);
                                string lblY = isRegionZoom ? ly.ToString("0.00") : ("0." + i);
                                g2.DrawString(lblX, font, txtBrush, gx + 2, 2);
                                g2.DrawString(lblY, font, txtBrush, 2, gy + 2);
                            }
                        }
                        double drawClickX = -1.0;
                        double drawClickY = -1.0;
                        if (lastClickVsX >= 0.0 && lastClickVsY >= 0.0 && vs.Width > 0 && vs.Height > 0)
                        {
                            double lpx = vs.Left + lastClickVsX * vs.Width;
                            double lpy = vs.Top + lastClickVsY * vs.Height;
                            double projX = (lpx - capRect.Left) / Math.Max(1.0, (double)capRect.Width);
                            double projY = (lpy - capRect.Top) / Math.Max(1.0, (double)capRect.Height);
                            if (projX >= 0.0 && projX <= 1.0 && projY >= 0.0 && projY <= 1.0)
                            {
                                drawClickX = projX;
                                drawClickY = projY;
                            }
                        }
                        else if (lastClickX >= 0.0 && lastClickY >= 0.0)
                        {
                            drawClickX = lastClickX;
                            drawClickY = lastClickY;
                        }
                        if (drawClickX >= 0.0 && drawClickY >= 0.0)
                        {
                            float cx = (float)(drawClickX * outW);
                            float cy = (float)(drawClickY * outH);
                            using (var rp = new Pen(Color.FromArgb(210, 255, 70, 70), 2f))
                            {
                                g2.DrawLine(rp, cx - 10, cy - 10, cx + 10, cy + 10);
                                g2.DrawLine(rp, cx - 10, cy + 10, cx + 10, cy - 10);
                                g2.DrawEllipse(rp, cx - 12, cy - 12, 24, 24);
                            }
                        }
                    }
                }
                b64 = EncodeJpegBase64(outBmp, quality);
            }
        }
        sw.Stop();
        return new Dictionary<string, object>
        {
            { "ok", true },
            { "mode", mode },
            { "scope", scope },
            { "mime", "image/jpeg" },
            { "width", outW },
            { "height", outH },
            { "rect", GetRectDict(capRect) },
            { "fullRect", GetRectDict(fullRect) },
            { "isRegionZoom", isRegionZoom },
            { "vs", GetRectDict(vs) },
            { "window", winInfo },
            { "markCount", marks.Count },
            { "marks", marks },
            { "imageBase64", b64 },
            { "native", true },
            { "captureMs", (int)sw.ElapsedMilliseconds }
        };
    }

    private static Dictionary<string, object> HandleWindows()
    {
        var list = new List<Dictionary<string, object>>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows((hWnd, lParam) =>
        {
            if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
            string title = GetTitle(hWnd);
            if (IsTarsOwnWindow(title)) return true;
            RECT r;
            if (!GetVisibleWindowRect(hWnd, out r)) return true;
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w < 80 || h < 60) return true;
            list.Add(new Dictionary<string, object>
            {
                { "hwnd", hWnd.ToInt64() },
                { "title", title },
                { "foreground", hWnd == fg },
                { "rect", GetRectDict(new Rectangle(r.Left, r.Top, w, h)) }
            });
            return true;
        }, IntPtr.Zero);
        return new Dictionary<string, object> { { "ok", true }, { "windows", list } };
    }

    private static Dictionary<string, object> Dispatch(Dictionary<string, object> req)
    {
        string mode = Str(req, "mode", "").ToLowerInvariant();
        if (mode == "ping")
            return new Dictionary<string, object> { { "ok", true }, { "pong", true }, { "pid", Process.GetCurrentProcess().Id }, { "native", true } };
        if (mode == "click_text")
            return new Dictionary<string, object> { { "ok", false }, { "error", "delegate_winrt_ps" } };
        if (mode == "release_all")
            return new Dictionary<string, object> { { "ok", true }, { "mode", "release_all" }, { "released", ReleaseAllHeldKeys() } };
        if (mode == "windows")
            return HandleWindows();
        if (mode == "observe" || mode == "capture")
            return HandleObserve(req, mode);
        if (mode == "open_app")
        {
            string app = Str(req, "text", "").Trim();
            if (!AllowedApps.Contains(app)) return new Dictionary<string, object> { { "ok", false }, { "error", "shortcut_not_allowed: " + app } };
            Process.Start(new ProcessStartInfo(app) { UseShellExecute = true });
            return new Dictionary<string, object> { { "ok", true }, { "mode", "open_app" }, { "app", app } };
        }
        if (mode == "open_uri")
        {
            string uri = Str(req, "text", "").Trim();
            if (!AllowedUris.Contains(uri)) return new Dictionary<string, object> { { "ok", false }, { "error", "shortcut_not_allowed: " + uri } };
            Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true });
            return new Dictionary<string, object> { { "ok", true }, { "mode", "open_uri" }, { "uri", uri } };
        }
        if (mode == "focus_window")
        {
            var sw = Stopwatch.StartNew();
            long fh = Long(req, "focusHwnd", 0);
            string hint = Str(req, "windowHint", "");
            IntPtr hwnd = fh > 0 ? new IntPtr(fh) : (!string.IsNullOrWhiteSpace(hint) ? FindWindowByHint(hint) : IntPtr.Zero);
            if (hwnd == IntPtr.Zero) return new Dictionary<string, object> { { "ok", false }, { "mode", "focus_window" }, { "error", "window_not_found" } };
            bool ok = BringToFront(hwnd);
            Dictionary<string, object> rectDict = null;
            RECT fwr;
            if (GetVisibleWindowRect(hwnd, out fwr) && (fwr.Right - fwr.Left) > 40 && (fwr.Bottom - fwr.Top) > 40)
                rectDict = GetRectDict(new Rectangle(fwr.Left, fwr.Top, fwr.Right - fwr.Left, fwr.Bottom - fwr.Top));
            var fvs = SystemInformation.VirtualScreen;
            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "mode", "focus_window" },
                { "hwnd", hwnd.ToInt64() },
                { "title", GetTitle(hwnd) },
                { "focused", ok },
                { "rect", rectDict },
                { "vs", GetRectDict(fvs) },
                { "elapsedMs", (int)sw.ElapsedMilliseconds }
            };
        }

        var vs = SystemInformation.VirtualScreen;
        long focusHwnd = Long(req, "focusHwnd", 0);
        bool focusedOk = focusHwnd > 0 ? BringToFront(new IntPtr(focusHwnd)) : true;
        bool isProtectedInteractiveMode =
            mode == "click" || mode == "dclick" || mode == "rclick" ||
            mode == "drag" || mode == "arc" ||
            mode == "key" || mode == "hold_key" || mode == "key_down" ||
            mode == "hotkey" || mode == "type";
        if (focusHwnd > 0 && !focusedOk && isProtectedInteractiveMode)
        {
            IntPtr actualFg = GetForegroundWindow();
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "mode", mode },
                { "error", "focus_window_mismatch" },
                { "focused", false },
                { "expectedHwnd", focusHwnd },
                { "foregroundHwnd", actualFg.ToInt64() },
                { "foregroundTitle", GetTitle(actualFg) }
            };
        }
        bool verifyDiff = Bool(req, "verifyDiff", false);
        bool restoreCursor = Bool(req, "restoreCursor", true);
        int rl = Int(req, "rectLeft", 0);
        int rt = Int(req, "rectTop", 0);
        int rw = Int(req, "rectWidth", 0);
        int rh = Int(req, "rectHeight", 0);
        Rectangle diffRect = (rw > 40 && rh > 40) ? new Rectangle(rl, rt, rw, rh) : vs;
        double nx = Math.Max(0.0, Math.Min(1.0, Num(req, "x", 0.5)));
        double ny = Math.Max(0.0, Math.Min(1.0, Num(req, "y", 0.5)));
        int px = (int)Math.Round(vs.Left + nx * (vs.Width - 1));
        int py = (int)Math.Round(vs.Top + ny * (vs.Height - 1));

        byte[] preFull = verifyDiff ? SampleGrayscale(diffRect.Left, diffRect.Top, diffRect.Width, diffRect.Height, 64, 36) : null;
        byte[] preLocal = (verifyDiff && (mode == "click" || mode == "dclick" || mode == "rclick" || mode == "arc" || mode == "drag"))
            ? SampleGrayscale(Math.Max(vs.Left, px - 80), Math.Max(vs.Top, py - 80), 160, 160, 32, 32)
            : null;

        LastInputBlocked = false;
        Dictionary<string, object> res;
        if (mode == "key" || mode == "hold_key" || mode == "key_down" || mode == "key_up")
        {
            string kn = Str(req, "key", "").Trim().ToLowerInvariant();
            ushort vk;
            if (!VkMap.TryGetValue(kn, out vk)) return new Dictionary<string, object> { { "ok", false }, { "error", "key_not_allowed: " + kn } };
            if (mode == "key_down")
            {
                SendVk(vk, false);
                HeldKeys.Add(vk);
                res = new Dictionary<string, object> { { "ok", true }, { "mode", "key_down" }, { "key", kn }, { "heldCount", HeldKeys.Count }, { "focused", focusedOk } };
            }
            else if (mode == "key_up")
            {
                SendVk(vk, true);
                HeldKeys.Remove(vk);
                res = new Dictionary<string, object> { { "ok", true }, { "mode", "key_up" }, { "key", kn }, { "heldCount", HeldKeys.Count }, { "focused", focusedOk } };
            }
            else
            {
                int holdMs = mode == "hold_key" ? Math.Max(50, Math.Min(2500, Int(req, "scrollDelta", 400))) : 28;
                SendVk(vk, false);
                Thread.Sleep(holdMs);
                SendVk(vk, true);
                res = new Dictionary<string, object> { { "ok", true }, { "mode", mode }, { "key", kn }, { "holdMs", holdMs }, { "focused", focusedOk } };
            }
        }
        else if (mode == "hotkey")
        {
            string cn = Str(req, "combo", "").Trim().ToLowerInvariant().Replace(" ", "");
            ushort[] vks;
            if (!SafeCombos.TryGetValue(cn, out vks)) return new Dictionary<string, object> { { "ok", false }, { "error", "hotkey_not_allowed: " + cn } };
            foreach (ushort v in vks) { SendVk(v, false); Thread.Sleep(10); }
            Thread.Sleep(24);
            for (int i = vks.Length - 1; i >= 0; i--) { SendVk(vks[i], true); Thread.Sleep(8); }
            res = new Dictionary<string, object> { { "ok", true }, { "mode", "hotkey" }, { "combo", cn }, { "focused", focusedOk } };
        }
        else if (mode == "type")
        {
            string txt = Str(req, "text", "");
            if (txt.Length > 240) txt = txt.Substring(0, 240);
            bool submit = Bool(req, "submit", false);
            SendUnicodeString(txt);
            if (submit) { Thread.Sleep(30); SendVk(0x0D, false); Thread.Sleep(20); SendVk(0x0D, true); }
            res = new Dictionary<string, object> { { "ok", true }, { "mode", "type" }, { "length", txt.Length }, { "submit", submit }, { "focused", focusedOk } };
        }
        else if (mode == "scroll")
        {
            int d = Math.Max(-1200, Math.Min(1200, Int(req, "scrollDelta", -480)));
            POINT orig;
            bool hasOrig = GetCursorPos(out orig);
            SendMouseAbs(px, py, MOUSEEVENTF_WHEEL, d);
            if (restoreCursor && hasOrig) { Thread.Sleep(25); SetCursorPos(orig.X, orig.Y); }
            res = new Dictionary<string, object> { { "ok", true }, { "mode", "scroll" }, { "delta", d }, { "restoreCursor", restoreCursor } };
        }
        else if (mode == "move")
        {
            SendMouseAbs(px, py, MOUSEEVENTF_MOVE, 0);
            res = new Dictionary<string, object> { { "ok", true }, { "mode", "move" }, { "x", nx }, { "y", ny }, { "px", px }, { "py", py } };
        }
        else if (mode == "drag")
        {
            double tx = Math.Max(0.0, Math.Min(1.0, Num(req, "toX", 0.5)));
            double ty = Math.Max(0.0, Math.Min(1.0, Num(req, "toY", 0.5)));
            int tpx = (int)Math.Round(vs.Left + tx * (vs.Width - 1));
            int tpy = (int)Math.Round(vs.Top + ty * (vs.Height - 1));
            POINT orig; bool hasOrig = GetCursorPos(out orig);
            SendMouseAbs(px, py, MOUSEEVENTF_MOVE, 0); Thread.Sleep(25);
            SendMouseAbs(px, py, MOUSEEVENTF_LEFTDOWN, 0); Thread.Sleep(40);
            const int steps = 16;
            for (int i = 1; i <= steps; i++)
            {
                double f = i / (double)steps;
                double ease = f * f * (3.0 - 2.0 * f);
                SendMouseAbs((int)Math.Round(px + (tpx - px) * ease), (int)Math.Round(py + (tpy - py) * ease), MOUSEEVENTF_MOVE, 0);
                Thread.Sleep(14);
            }
            Thread.Sleep(35);
            SendMouseAbs(tpx, tpy, MOUSEEVENTF_LEFTUP, 0);
            if (restoreCursor && hasOrig) { Thread.Sleep(40); SetCursorPos(orig.X, orig.Y); }
            res = new Dictionary<string, object> { { "ok", true }, { "mode", "drag" }, { "x", nx }, { "y", ny }, { "toX", tx }, { "toY", ty }, { "px", px }, { "py", py }, { "restoreCursor", restoreCursor } };
        }
        else if (mode == "arc")
        {
            double radNorm = Math.Max(0.015, Math.Min(0.4, Num(req, "toX", 0.06)));
            double startDeg = Num(req, "toY", 0.0);
            double sweepDeg = Math.Max(-360.0, Math.Min(360.0, Num(req, "scrollDelta", 90.0)));
            double rPx = radNorm * diffRect.Height;
            int sx = (int)Math.Round(px + rPx * Math.Cos(startDeg * Math.PI / 180.0));
            int sy = (int)Math.Round(py + rPx * Math.Sin(startDeg * Math.PI / 180.0));
            POINT orig; bool hasOrig = GetCursorPos(out orig);
            SendMouseAbs(sx, sy, MOUSEEVENTF_MOVE, 0); Thread.Sleep(25);
            SendMouseAbs(sx, sy, MOUSEEVENTF_LEFTDOWN, 0); Thread.Sleep(40);
            int steps = Math.Max(10, Math.Min(36, (int)Math.Round(Math.Abs(sweepDeg) / 7.5)));
            int ex = sx, ey = sy;
            for (int i = 1; i <= steps; i++)
            {
                double f = i / (double)steps;
                double ease = f * f * (3.0 - 2.0 * f);
                double rad = (startDeg + sweepDeg * ease) * Math.PI / 180.0;
                ex = (int)Math.Round(px + rPx * Math.Cos(rad));
                ey = (int)Math.Round(py + rPx * Math.Sin(rad));
                SendMouseAbs(ex, ey, MOUSEEVENTF_MOVE, 0);
                Thread.Sleep(15);
            }
            Thread.Sleep(35);
            SendMouseAbs(ex, ey, MOUSEEVENTF_LEFTUP, 0);
            if (restoreCursor && hasOrig) { Thread.Sleep(40); SetCursorPos(orig.X, orig.Y); }
            res = new Dictionary<string, object> { { "ok", true }, { "mode", "arc" }, { "cx", nx }, { "cy", ny }, { "radius", radNorm }, { "startDeg", startDeg }, { "sweepDeg", sweepDeg }, { "restoreCursor", restoreCursor } };
        }
        else if (mode == "click" || mode == "dclick" || mode == "rclick")
        {
            POINT orig; bool hasOrig = GetCursorPos(out orig);
            uint downF = mode == "rclick" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
            uint upF = mode == "rclick" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
            SendMouseAbs(px, py, MOUSEEVENTF_MOVE, 0); Thread.Sleep(25);
            SendMouseAbs(px, py, downF, 0); Thread.Sleep(35);
            SendMouseAbs(px, py, upF, 0);
            if (mode == "dclick")
            {
                Thread.Sleep(45);
                SendMouseAbs(px, py, downF, 0); Thread.Sleep(35);
                SendMouseAbs(px, py, upF, 0);
            }
            if (restoreCursor && hasOrig) { Thread.Sleep(40); SetCursorPos(orig.X, orig.Y); }
            res = new Dictionary<string, object> { { "ok", true }, { "mode", mode }, { "x", nx }, { "y", ny }, { "px", px }, { "py", py }, { "restoreCursor", restoreCursor } };
        }
        else
        {
            return new Dictionary<string, object> { { "ok", false }, { "error", "unknown_mode: " + mode } };
        }

        if (LastInputBlocked && res != null)
        {
            res["ok"] = false;
            res["error"] = "sendinput_blocked_uipi";
        }
        if (verifyDiff && preFull != null)
        {
            Thread.Sleep(220);
            byte[] postFull = SampleGrayscale(diffRect.Left, diffRect.Top, diffRect.Width, diffRect.Height, 64, 36);
            double diffRatio = ComputeDiff(preFull, postFull, 6);
            double localDiff = 0.0;
            if (preLocal != null)
            {
                byte[] postLocal = SampleGrayscale(Math.Max(vs.Left, px - 80), Math.Max(vs.Top, py - 80), 160, 160, 32, 32);
                localDiff = ComputeDiff(preLocal, postLocal, 6);
            }
            res["diffRatio"] = diffRatio;
            res["localDiffRatio"] = localDiff;
            res["changed"] = (diffRatio >= 0.0018 || localDiff >= 0.012);
        }
        return res;
    }

    [STAThread]
    private static int Main()
    {
        EnablePerMonitorDpi();
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = new UTF8Encoding(false);
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
            if (c.MimeType == "image/jpeg") { JpegCodec = c; break; }

        Console.Out.WriteLine("{\"ready\":true,\"pid\":" + Process.GetCurrentProcess().Id + ",\"native\":true}");
        Console.Out.Flush();
        try
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                string trimmed = line.Trim();
                if (trimmed.Length == 0) continue;
                object reqId = null;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(trimmed);
                    if (req == null) continue;
                    req.TryGetValue("id", out reqId);
                    string rm = Str(req, "mode", "").ToLowerInvariant();
                    if (rm == "exit") { ReleaseAllHeldKeys(); break; }
                    var resp = Dispatch(req);
                    resp["id"] = reqId;
                    Console.Out.WriteLine(Json.Serialize(resp));
                    Console.Out.Flush();
                }
                catch (Exception ex)
                {
                    var err = new Dictionary<string, object> { { "id", reqId }, { "ok", false }, { "error", ex.Message } };
                    Console.Out.WriteLine(Json.Serialize(err));
                    Console.Out.Flush();
                }
            }
        }
        finally
        {
            ReleaseAllHeldKeys();
        }
        return 0;
    }
}
