# One helper per browser PID. The caller places windows after state reports alpha zero.
# Run under Windows PowerShell with -Sta and redirected stdin/stdout.
$ErrorActionPreference = 'Stop'

$csharp = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public class WinHelperHost {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    public delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TRANSPARENT = 0x00000020;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_APPWINDOW = 0x00040000;
    public const int WS_EX_LAYERED = 0x00080000;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const uint LWA_ALPHA = 0x00000002;

    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_FRAMECHANGED = 0x0020;

    public const int SW_SHOWNOACTIVATE = 4;


    public const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
    public const uint EVENT_SYSTEM_MINIMIZESTART = 0x0016;
    public const uint EVENT_OBJECT_DESTROY = 0x8001;
    public const uint EVENT_OBJECT_SHOW = 0x8002;
    public const uint WINEVENT_OUTOFCONTEXT = 0x0000;
    public const int OBJID_WINDOW = 0;

    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const ushort VK_MENU = 0x12;

    public static readonly IntPtr HWND_TOP = new IntPtr(0);
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
    [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint pcrKey, out byte pbAlpha, out uint pdwFlags);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
    [DllImport("user32.dll")] public static extern bool UnhookWinEvent(IntPtr hWinEventHook);
    [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    public const uint GA_ROOT = 2;

    [ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ITaskbarList {
        [PreserveSig] int HrInit();
        [PreserveSig] int AddTab(IntPtr hwnd);
        [PreserveSig] int DeleteTab(IntPtr hwnd);
        [PreserveSig] int ActivateTab(IntPtr hwnd);
        [PreserveSig] int SetActiveAlt(IntPtr hwnd);
    }

    [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
    public class TaskbarList {}

    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("kernel32.dll")] private static extern uint GetTickCount();

    private sealed class HiddenStyle {
        public int ExStyle;
        public uint ColorKey, LayerFlags;
        public byte Alpha;
        public bool HasLayerAttributes;
    }

    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private readonly List<IntPtr> hooks = new List<IntPtr>();
    private readonly Dictionary<IntPtr, HiddenStyle> hidden = new Dictionary<IntPtr, HiddenStyle>();
    private readonly HashSet<IntPtr> excluded = new HashSet<IntPtr>();
    private readonly Queue<Dictionary<string, object>> shows = new Queue<Dictionary<string, object>>();
    private Control dispatcher;
    private ITaskbarList taskbar;
    private WinEventDelegate callback;
    private uint pid;
    private IntPtr main, revealed, previousForeground, lastExternalForeground, earlierExternalForeground;
    private bool background = true;
    private System.Windows.Forms.Timer minimizeTimer;

    private static Dictionary<string, object> Data(params object[] values) {
        var result = new Dictionary<string, object>();
        for (int i = 0; i < values.Length; i += 2)
            result.Add((string)values[i], values[i + 1]);
        return result;
    }

    private void Emit(Dictionary<string, object> response) {
        var ascii = new StringBuilder();
        foreach (char ch in json.Serialize(response)) {
            if (ch <= 127) ascii.Append(ch);
            else ascii.Append("\\u").Append(((int)ch).ToString("x4"));
        }
        Console.WriteLine(ascii.ToString());
        Console.Out.Flush();
    }

    public void Run() {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        dispatcher = new Control();
        var handle = dispatcher.Handle;
        callback = OnWinEvent;
        try {
            taskbar = (ITaskbarList)new TaskbarList();
            if (taskbar.HrInit() < 0) taskbar = null;
        } catch (COMException) {
            taskbar = null;
        }

        var input = new Thread(() => {
            try {
                string line;
                while ((line = Console.ReadLine()) != null) {
                    var requestLine = line;
                    if (!(bool)dispatcher.Invoke(new Func<bool>(() => Answer(requestLine)))) break;
                }
            } finally {
                dispatcher.BeginInvoke(new Action(Application.ExitThread));
            }
        });
        input.IsBackground = true;
        input.Start();
        try {
            Application.Run();
        } finally {
            if (minimizeTimer != null) minimizeTimer.Dispose();
            RemoveHooks();
            dispatcher.Dispose();
        }
    }

    private bool Answer(string line) {
        object id = null;
        bool quit = false;
        Dictionary<string, object> result;
        try {
            var request = json.Deserialize<Dictionary<string, object>>(line);
            if (request == null || !request.TryGetValue("id", out id))
                throw new ArgumentException("request id required");
            var cmd = Convert.ToString(request["cmd"]);
            quit = cmd == "quit";
            result = quit ? Data() : Command(cmd, request);
            result["ok"] = true;
        } catch (Exception ex) {
            result = Data("ok", false, "error", ex.Message);
        }
        result["id"] = id;
        Emit(result);
        return !quit;
    }

    private void RemoveHooks() {
        foreach (IntPtr hook in hooks) UnhookWinEvent(hook);
        hooks.Clear();
    }

    private void Hook(uint eventType, uint process) {
        IntPtr hook = SetWinEventHook(eventType, eventType, IntPtr.Zero, callback, process, 0, WINEVENT_OUTOFCONTEXT);
        if (hook == IntPtr.Zero) throw new InvalidOperationException("SetWinEventHook failed: " + eventType);
        hooks.Add(hook);
    }

    private static uint OwnerPid(IntPtr hwnd) {
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        return owner;
    }

    private bool IsManagedWindow(IntPtr hwnd) {
        return pid != 0 && hwnd != IntPtr.Zero && OwnerPid(hwnd) == pid &&
            GetAncestor(hwnd, GA_ROOT) == hwnd;
    }

    private static string ClassName(IntPtr hwnd) {
        var value = new StringBuilder(256);
        GetClassName(hwnd, value, value.Capacity);
        return value.ToString();
    }

    private List<IntPtr> VisibleWindows() {
        var windows = new List<IntPtr>();
        EnumWindows((hwnd, _) => {
            if (IsWindowVisible(hwnd) && IsManagedWindow(hwnd)) windows.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        return windows;
    }

    private void FindMain() {
        if (IsManagedWindow(main) && !excluded.Contains(main)) return;
        main = IntPtr.Zero;
        long largest = 0;
        foreach (IntPtr hwnd in VisibleWindows()) {
            if (excluded.Contains(hwnd) || ClassName(hwnd) != "Chrome_WidgetWin_1" || GetWindow(hwnd, 4) != IntPtr.Zero) continue;
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) continue;
            long area = (long)(rect.Right - rect.Left) * (rect.Bottom - rect.Top);
            if (area > largest) {
                largest = area;
                main = hwnd;
            }
        }
    }

    private bool HideWindow(IntPtr hwnd) {
        if (!IsManagedWindow(hwnd)) return false;
        if (!hidden.ContainsKey(hwnd)) {
            var saved = new HiddenStyle { ExStyle = GetWindowLong(hwnd, GWL_EXSTYLE) };
            saved.HasLayerAttributes = GetLayeredWindowAttributes(hwnd, out saved.ColorKey, out saved.Alpha, out saved.LayerFlags);
            hidden.Add(hwnd, saved);
        }
        int style = GetWindowLong(hwnd, GWL_EXSTYLE);
        style = (style | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & ~WS_EX_APPWINDOW;
        SetWindowLong(hwnd, GWL_EXSTYLE, style);
        bool alpha = SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA);
        if (taskbar != null) taskbar.DeleteTab(hwnd);
        bool positioned = SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        return alpha && positioned;
    }

    private void RevealWindow(IntPtr hwnd) {
        HiddenStyle saved;
        if (hidden.TryGetValue(hwnd, out saved)) {
            SetWindowLong(hwnd, GWL_EXSTYLE, saved.ExStyle);
            if (saved.HasLayerAttributes) SetLayeredWindowAttributes(hwnd, saved.ColorKey, saved.Alpha, saved.LayerFlags);
            hidden.Remove(hwnd);
            if (taskbar != null) taskbar.AddTab(hwnd);
        }
        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    }

    private static bool Activate(IntPtr target, string method) {
        if (target == IntPtr.Zero || !IsWindow(target)) return false;
        if (GetForegroundWindow() == target) return true;
        if (method == "attach") {
            uint owner;
            uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out owner);
            uint currentThread = GetCurrentThreadId();
            bool attached = foregroundThread != 0 && foregroundThread != currentThread &&
                AttachThreadInput(currentThread, foregroundThread, true);
            try {
                SetForegroundWindow(target);
            } finally {
                if (attached) AttachThreadInput(currentThread, foregroundThread, false);
            }
        } else {
            if (method == "alt") {
                var keys = new INPUT[2];
                keys[0].type = keys[1].type = INPUT_KEYBOARD;
                keys[0].u.ki.wVk = keys[1].u.ki.wVk = VK_MENU;
                keys[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
                SendInput(2, keys, Marshal.SizeOf(typeof(INPUT)));
            }
            if (method == "topmost") {
                const uint flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
                if (SetWindowPos(target, HWND_TOPMOST, 0, 0, 0, 0, flags))
                    SetWindowPos(target, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
            }
            SetForegroundWindow(target);
        }
        return GetForegroundWindow() == target;
    }

    private static bool RestoreFocus(IntPtr hwnd) {
        return Activate(hwnd, "setfg") || Activate(hwnd, "attach");
    }

    private List<long> HideManaged(IntPtr active) {
        var failures = new List<long>();
        foreach (IntPtr hwnd in VisibleWindows())
            if ((OwnerChainContains(hwnd, main) || OwnerChainContains(hwnd, active) || ShouldSuppress(hwnd)) &&
                !HideWindow(hwnd)) failures.Add(hwnd.ToInt64());
        return failures;
    }

    private bool OwnerChainContains(IntPtr hwnd, IntPtr target) {
        if (hwnd == IntPtr.Zero || target == IntPtr.Zero) return false;
        IntPtr cur = hwnd;
        for (int i = 0; i < 16 && cur != IntPtr.Zero; i++) {
            if (cur == target) return true;
            IntPtr owner = GetWindow(cur, 4);
            if (owner == cur) break;
            cur = owner;
        }
        return false;
    }

    private bool ShouldSuppress(IntPtr hwnd) {
        if (!background && OwnerChainContains(hwnd, revealed)) return false;
        if (background && OwnerChainContains(hwnd, main)) return true;
        IntPtr cur = hwnd;
        for (int i = 0; i < 16 && cur != IntPtr.Zero; i++) {
            if (excluded.Contains(cur) || hidden.ContainsKey(cur)) return true;
            IntPtr owner = GetWindow(cur, 4);
            if (owner == cur) break;
            cur = owner;
        }
        RECT rect;
        if (GetWindowRect(hwnd, out rect)) {
            var vs = SystemInformation.VirtualScreen;
            bool intersects = rect.Right > vs.Left && rect.Left < vs.Right &&
                              rect.Bottom > vs.Top && rect.Top < vs.Bottom;
            if (!intersects) return true;
        }
        return false;
    }

    private void OnWinEvent(IntPtr hook, uint type, IntPtr hwnd, int obj, int child, uint thread, uint eventTime) {
        if (pid == 0 || hwnd == IntPtr.Zero || obj != OBJID_WINDOW || child != 0) return;
        if (type == EVENT_OBJECT_DESTROY) {
            // The HWND can already be invalid by the time the out-of-context callback runs.
            hidden.Remove(hwnd);
            excluded.Remove(hwnd);
            bool wasMain = (hwnd == main);
            bool wasRevealed = (hwnd == revealed);
            if (wasMain) {
                main = IntPtr.Zero;
                if (wasRevealed) {
                    revealed = IntPtr.Zero;
                    background = true;
                }
                Emit(Data("event", "mainClosed", "pid", pid, "hwnd", hwnd.ToInt64()));
            } else if (wasRevealed) {
                revealed = IntPtr.Zero;
                background = true;
                Emit(Data("event", "revealedClosed", "pid", pid, "hwnd", hwnd.ToInt64()));
            }
            return;
        }
        if (type == EVENT_SYSTEM_FOREGROUND) {
            if (!IsManagedWindow(hwnd)) {
                if (IsWindow(hwnd) && hwnd != lastExternalForeground) {
                    earlierExternalForeground = lastExternalForeground;
                    lastExternalForeground = hwnd;
                }
                return;
            }
            if (!ShouldSuppress(hwnd)) return;
            IntPtr before = (!background && revealed != IntPtr.Zero && IsWindow(revealed))
                ? revealed
                : (IsWindow(lastExternalForeground) ? lastExternalForeground : earlierExternalForeground);
            bool current = GetForegroundWindow() == hwnd;
            if (current && !hidden.ContainsKey(hwnd)) HideWindow(hwnd);
            bool restored = !current ? GetForegroundWindow() == before : RestoreFocus(before);
            IntPtr after = GetForegroundWindow();
            if (after != IntPtr.Zero && !IsManagedWindow(after) && IsWindow(after) && after != lastExternalForeground) {
                earlierExternalForeground = lastExternalForeground;
                lastExternalForeground = after;
            }
            Emit(Data("event", "stoleFocus", "pid", pid, "hwnd", hwnd.ToInt64(),
                "previous", before.ToInt64(), "foreground", after.ToInt64(),
                "restored", restored, "elapsedMs", unchecked(GetTickCount() - eventTime)));
            return;
        }
        if (!IsManagedWindow(hwnd)) return;

        if (type == EVENT_OBJECT_SHOW && IsWindowVisible(hwnd) && ShouldSuppress(hwnd)) {
            RECT rect;
            GetWindowRect(hwnd, out rect);
            bool applied = HideWindow(hwnd);
            if (shows.Count == 64) shows.Dequeue();
            shows.Enqueue(Data("hwnd", hwnd.ToInt64(), "className", ClassName(hwnd),
                "left", rect.Left, "top", rect.Top, "width", rect.Right - rect.Left,
                "height", rect.Bottom - rect.Top, "hidden", applied,
                "elapsedMs", unchecked(GetTickCount() - eventTime)));
        }
        if (type == EVENT_SYSTEM_MINIMIZESTART && hwnd == revealed && !background) {
            IntPtr targetHwnd = hwnd;
            background = true;
            revealed = IntPtr.Zero;
            if (minimizeTimer != null) minimizeTimer.Dispose();
            minimizeTimer = new System.Windows.Forms.Timer { Interval = 100 };
            minimizeTimer.Tick += (sender, args) => {
                minimizeTimer.Stop();
                if (background && IsManagedWindow(targetHwnd)) {
                    HideManaged(targetHwnd);
                    var focused = GetForegroundWindow();
                    if ((focused == IntPtr.Zero || focused == targetHwnd) && previousForeground != IntPtr.Zero)
                        RestoreFocus(previousForeground);
                    if (IsIconic(targetHwnd)) {
                        // Restore rendering without exposing the window.
                        ShowWindow(targetHwnd, SW_SHOWNOACTIVATE);
                        HideWindow(targetHwnd);
                    }
                }
            };
            minimizeTimer.Start();
            Emit(Data("event", "minimized", "pid", pid, "hwnd", targetHwnd.ToInt64()));
        }
    }

    private Dictionary<string, object> Command(string cmd, Dictionary<string, object> request) {
        if (cmd == "manage") {
            uint requested = Convert.ToUInt32(request["pid"]);
            if (requested == 0) throw new ArgumentException("positive pid required");
            using (var process = Process.GetProcessById((int)requested)) {
                if (process.HasExited || !process.ProcessName.Equals("chrome", StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("expected a running Chrome browser pid");
            }
            if (pid != 0 && pid != requested) throw new InvalidOperationException("one Chrome pid per helper");
            if (pid == 0) {
                try {
                    Hook(EVENT_OBJECT_SHOW, requested);
                    Hook(EVENT_OBJECT_DESTROY, requested);
                    Hook(EVENT_SYSTEM_MINIMIZESTART, requested);
                    // Keep the latest external foreground HWND, including when the user changes apps.
                    Hook(EVENT_SYSTEM_FOREGROUND, 0);
                } catch {
                    RemoveHooks();
                    throw;
                }
                pid = requested;
                IntPtr focused = GetForegroundWindow();
                if (!IsManagedWindow(focused)) lastExternalForeground = focused;
            }
            FindMain();
            background = true;
            revealed = IntPtr.Zero;
            return Data("pid", pid, "mainHwnd", main.ToInt64(), "hideFailures", HideManaged(IntPtr.Zero));
        }

        object providedPid;
        if (request.TryGetValue("pid", out providedPid) && Convert.ToUInt32(providedPid) != pid)
            throw new ArgumentException("pid is not managed");

        if (cmd == "state") {
            var windows = new List<Dictionary<string, object>>();
            foreach (IntPtr hwnd in VisibleWindows()) {
                RECT rect;
                GetWindowRect(hwnd, out rect);
                var title = new StringBuilder(512);
                GetWindowText(hwnd, title, title.Capacity);
                int style = GetWindowLong(hwnd, GWL_EXSTYLE);
                uint key, flags;
                byte alpha;
                bool hasAlpha = GetLayeredWindowAttributes(hwnd, out key, out alpha, out flags) && (flags & LWA_ALPHA) != 0;
                windows.Add(Data("hwnd", hwnd.ToInt64(), "className", ClassName(hwnd), "title", title.ToString(),
                    "left", rect.Left, "top", rect.Top, "width", rect.Right - rect.Left, "height", rect.Bottom - rect.Top,
                    "alpha", hasAlpha ? (int)alpha : 255, "exStyle", style,
                    "iconic", IsIconic(hwnd), "excluded", excluded.Contains(hwnd)));
            }
            return Data("pid", pid, "mode", background ? "background" : "foreground", "mainHwnd", main.ToInt64(),
                "revealedHwnd", revealed.ToInt64(), "fgHwnd", GetForegroundWindow().ToInt64(), "windows", windows, "showEvents", shows.ToArray());
        }
        if (pid == 0) throw new InvalidOperationException("manage must be called first");

        if (cmd == "hide") {
            var timer = Stopwatch.StartNew();
            IntPtr focused = GetForegroundWindow();
            IntPtr restore = IsWindow(previousForeground) ? previousForeground : lastExternalForeground;
            if (OwnerChainContains(focused, revealed) && !RestoreFocus(restore) && IsManagedWindow(GetForegroundWindow()))
                Activate(restore, "alt");
            IntPtr previousRevealed = revealed;
            background = true;
            revealed = IntPtr.Zero;
            var failures = HideManaged(previousRevealed);
            return Data("hideFailures", failures, "fgHwnd", GetForegroundWindow().ToInt64(), "elapsedMs", timer.Elapsed.TotalMilliseconds);
        }

        IntPtr target = request.ContainsKey("hwnd") ? new IntPtr(Convert.ToInt64(request["hwnd"])) : IntPtr.Zero;
        if (cmd == "exclude") {
            if (!IsManagedWindow(target)) throw new ArgumentException("HWND is not managed");
            if (target != revealed && !HideWindow(target)) throw new InvalidOperationException("could not hide HWND");
            excluded.Add(target);
            if (target == main) main = IntPtr.Zero;
            return Data("hwnd", target.ToInt64());
        }

        if (cmd == "include") {
            if (!IsManagedWindow(target)) throw new ArgumentException("HWND is not managed");
            excluded.Remove(target);
            RevealWindow(target);
            return Data("hwnd", target.ToInt64());
        }

        if (cmd == "front") {
            bool allowExcluded = request.ContainsKey("allowExcluded") && Convert.ToBoolean(request["allowExcluded"]);
            if (target == IntPtr.Zero) {
                FindMain();
                target = main;
            }
            if (!IsManagedWindow(target) || (!allowExcluded && excluded.Contains(target))) throw new ArgumentException("no eligible main HWND");
            string[] methods = { "setfg", "attach", "alt", "topmost" };
            var attempts = new List<Dictionary<string, object>>();
            IntPtr before = GetForegroundWindow();
            if (!IsManagedWindow(before) && before != IntPtr.Zero) previousForeground = before;
            IntPtr previousRevealed = (!background && revealed != IntPtr.Zero && revealed != target) ? revealed : IntPtr.Zero;
            revealed = target;
            background = false;
            var total = Stopwatch.StartNew();
            RevealWindow(target);
            foreach (string method in methods) {
                var timer = Stopwatch.StartNew();
                bool success = Activate(target, method);
                attempts.Add(Data("method", method, "foregroundOk", success, "elapsedMs", timer.Elapsed.TotalMilliseconds));
                if (success) break;
            }
            if (previousRevealed != IntPtr.Zero) {
                foreach (IntPtr win in VisibleWindows()) {
                    if (win == target) continue;
                    if (win == previousRevealed || OwnerChainContains(win, previousRevealed)) {
                        HideWindow(win);
                    }
                }
            }
            return Data("hwnd", target.ToInt64(), "fgHwnd", GetForegroundWindow().ToInt64(),
                "foregroundOk", GetForegroundWindow() == target, "attempts", attempts, "elapsedMs", total.Elapsed.TotalMilliseconds);
        }
        throw new ArgumentException("unknown command: " + cmd);
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions
(New-Object WinHelperHost).Run()





