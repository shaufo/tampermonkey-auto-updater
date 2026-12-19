using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace TampermonkeyUpdateHelper
{
    internal static class Program
    {
        private const string Version = "1.3.0";
        private const string TampermonkeyId = "dhdgffkkebhmkfjojejmpbldmpobfkfo";
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        private static readonly string LogDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "TampermonkeyUpdateHelper");
        private static readonly string LogFile = Path.Combine(LogDirectory, "helper.log");
        private static readonly object LogLock = new object();

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extraInfo);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hwnd);

        private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

        [DllImport("kernel32.dll")]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct PROCESSENTRY32W
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        private const uint TH32CS_SNAPPROCESS = 0x00000002;
        private const uint GA_ROOT = 2;

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                if (args.Length > 0 && args[0] == "--version")
                {
                    Console.WriteLine(Version);
                    return 0;
                }
                if (args.Length > 0 && args[0] == "--probe")
                {
                    string info;
                    AutomationElement root = GetForegroundChromeRoot(out info);
                    var result = new Dictionary<string, object>();
                    result["ok"] = true;
                    result["version"] = Version;
                    result["foreground"] = info;
                    result["isChrome"] = root != null;
                    result["isDashboard"] = root != null && FindScriptTable(root, 1) != null;
                    result["isUpdatePrompt"] = root != null && FindUpdatePrompt(root, 1) != null;
                    Console.WriteLine(Json.Serialize(result));
                    return 0;
                }

                Log("host started pid=" + System.Diagnostics.Process.GetCurrentProcess().Id);
                Stream input = Console.OpenStandardInput();
                Stream output = Console.OpenStandardOutput();

                while (true)
                {
                    byte[] lengthBytes = ReadExact(input, 4);
                    if (lengthBytes == null)
                    {
                        break;
                    }
                    int length = BitConverter.ToInt32(lengthBytes, 0);
                    if (length <= 0 || length > 16 * 1024 * 1024)
                    {
                        Log("invalid message length " + length);
                        break;
                    }
                    byte[] body = ReadExact(input, length);
                    if (body == null)
                    {
                        break;
                    }
                    string text = Encoding.UTF8.GetString(body);
                    Dictionary<string, object> response;
                    string id = "";
                    string command = "";
                    try
                    {
                        Dictionary<string, object> request = Json.Deserialize<Dictionary<string, object>>(text);
                        if (request.ContainsKey("id"))
                        {
                            id = Convert.ToString(request["id"]);
                        }
                        if (request.ContainsKey("cmd"))
                        {
                            command = Convert.ToString(request["cmd"]);
                        }
                        Log("request " + command + " id=" + id);
                        response = Handle(request, command);
                    }
                    catch (Exception ex)
                    {
                        response = Error("BAD_REQUEST", ex.Message);
                        Log("request error: " + ex);
                    }
                    response["id"] = id;
                    string serialized = Json.Serialize(response);
                    byte[] payload = Encoding.UTF8.GetBytes(serialized);
                    byte[] lengthOut = BitConverter.GetBytes(payload.Length);
                    output.Write(lengthOut, 0, lengthOut.Length);
                    output.Write(payload, 0, payload.Length);
                    output.Flush();
                    Log("response " + command + " ok=" + (response.ContainsKey("ok") ? Convert.ToString(response["ok"]) : "?") +
                        (response.ContainsKey("code") ? " code=" + Convert.ToString(response["code"]) : ""));
                }
                Log("host exit");
                return 0;
            }
            catch (Exception ex)
            {
                Log("FATAL " + ex);
                return 1;
            }
        }

        private static byte[] ReadExact(Stream stream, int count)
        {
            byte[] buffer = new byte[count];
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0)
                {
                    return null;
                }
                offset += read;
            }
            return buffer;
        }

        private static Dictionary<string, object> Handle(Dictionary<string, object> request, string command)
        {
            switch (command)
            {
                case "ping":
                    return Ping();
                case "check_all":
                    return CheckAll();
                case "confirm_ask":
                    return ConfirmAsk(request);
                case "read_versions":
                    return ReadVersions();
                case "get_foreground":
                    return GetForegroundInfo();
                case "restore_foreground":
                    return RestoreForegroundCommand(request);
                default:
                    return Error("UNKNOWN_COMMAND", "Unknown command: " + command);
            }
        }

        private static Dictionary<string, object> Ok()
        {
            var result = new Dictionary<string, object>();
            result["ok"] = true;
            return result;
        }

        private static Dictionary<string, object> Error(string code, string message)
        {
            var result = new Dictionary<string, object>();
            result["ok"] = false;
            result["code"] = code;
            result["message"] = message;
            return result;
        }

        private static Dictionary<string, object> Ping()
        {
            var result = Ok();
            result["version"] = Version;
            result["parentChromePid"] = GetChromeParentPid();
            return result;
        }

        private static Dictionary<string, object> GetForegroundInfo()
        {
            var result = Ok();
            IntPtr hwnd = GetForegroundWindow();
            result["hwnd"] = hwnd.ToInt64().ToString();
            uint processId;
            GetWindowThreadProcessId(hwnd, out processId);
            result["pid"] = processId.ToString();
            return result;
        }

        private static Dictionary<string, object> RestoreForegroundCommand(Dictionary<string, object> request)
        {
            string raw = request.ContainsKey("hwnd") ? Convert.ToString(request["hwnd"]) : "";
            long value;
            if (!long.TryParse(raw, out value) || value == 0)
            {
                return Error("BAD_REQUEST", "A non-zero foreground window handle is required.");
            }
            IntPtr target = new IntPtr(value);
            if (!IsWindow(target))
            {
                return Error("RESTORE_FOREGROUND_FAILED", "The previously active window no longer exists.");
            }
            for (int attempt = 0; attempt < 3; attempt++)
            {
                if (attempt > 0)
                {
                    TapAlt();
                }
                SetForegroundWindow(target);
                Thread.Sleep(60);
                if (GetForegroundWindow() == target)
                {
                    var restored = Ok();
                    restored["hwnd"] = target.ToInt64().ToString();
                    return restored;
                }
            }
            return Error("RESTORE_FOREGROUND_FAILED",
                "Windows did not return activation to the previous foreground window. current=" +
                GetForegroundWindow().ToInt64());
        }

        private static Dictionary<string, object> CheckAll()
        {
            string info;
            AutomationElement root = GetWorkerChromeRoot("dashboard", out info);
            if (root == null)
            {
                return Error("NO_WORKER_WINDOW", "The minimised Tampermonkey worker window is not available. " + info);
            }

            AutomationElement table = FindScriptTable(root, 15);
            if (table == null)
            {
                return Error("NOT_DASHBOARD", "The minimised worker window is not showing the Tampermonkey installed-scripts dashboard. " + info);
            }

            List<Dictionary<string, object>> before = ReadRows(table);
            var unavailable = new List<Dictionary<string, object>>();
            if (before.Count == 0)
            {
                var empty = Ok();
                empty["scripts"] = before;
                empty["triggered"] = 0;
                empty["unavailable"] = unavailable;
                empty["partial"] = false;
                return empty;
            }

            // Invoke each script row's own "last updated" control. This is a
            // per-script update check inside Tampermonkey, so it works while
            // its window is minimised and does not depend on the multi-select
            // toolbar or its popup dropdown.
            int triggered = 0;
            bool dashboardLost = false;
            for (int i = 0; i < before.Count; i++)
            {
                string scriptName = Convert.ToString(before[i]["name"]) ?? "";
                string scriptVersion = Convert.ToString(before[i]["version"]) ?? "";
                if (dashboardLost)
                {
                    AddUnavailable(unavailable, scriptName, scriptVersion, "dashboard-unavailable");
                    continue;
                }

                AutomationElement row = null;
                AutomationElement trigger = null;
                for (int attempt = 0; attempt < 6 && row == null; attempt++)
                {
                    root = GetWorkerChromeRoot("dashboard", out info);
                    if (root == null)
                    {
                        Thread.Sleep(150);
                        continue;
                    }
                    table = FindScriptTable(root, 1);
                    if (table == null)
                    {
                        Thread.Sleep(150);
                        continue;
                    }
                    row = FindScriptRow(table, scriptName, scriptVersion);
                }

                if (row == null)
                {
                    // If Tampermonkey changed the page mid-run, leave this and
                    // the remaining scripts marked as not triggered rather than
                    // misreporting them as up to date.
                    dashboardLost = true;
                    AddUnavailable(unavailable, scriptName, scriptVersion, "row-unavailable");
                    continue;
                }

                trigger = FindLastUpdatedTrigger(row);
                if (trigger == null)
                {
                    AddUnavailable(unavailable, scriptName, scriptVersion, "update-check-unavailable");
                    continue;
                }

                object invokePattern;
                if (!trigger.TryGetCurrentPattern(InvokePattern.Pattern, out invokePattern))
                {
                    AddUnavailable(unavailable, scriptName, scriptVersion, "update-check-unavailable");
                    continue;
                }

                IntPtr previousForeground = GetForegroundWindow();
                try
                {
                    ((InvokePattern)invokePattern).Invoke();
                    triggered++;
                    Log("check_all invoked update check for '" + scriptName + "' v" + scriptVersion);
                }
                catch (Exception ex)
                {
                    AddUnavailable(unavailable, scriptName, scriptVersion, "invoke-failed: " + ex.Message);
                    Log("check_all row invoke failed for '" + scriptName + "': " + ex.Message);
                }
                finally
                {
                    // Invoking an element on the minimised worker briefly moves
                    // focus to a hidden render widget; put the user's previous
                    // foreground window straight back. Skip the round-trip when
                    // Windows did not actually change the foreground window.
                    Thread.Sleep(40);
                    if (GetForegroundWindow() != previousForeground)
                    {
                        RestoreForeground(previousForeground);
                    }
                }
                Thread.Sleep(60);
            }

            var result = Ok();
            result["scripts"] = before;
            result["triggered"] = triggered;
            result["unavailable"] = unavailable;
            result["partial"] = unavailable.Count > 0;
            Log("check_all finished: scripts=" + before.Count + " triggered=" + triggered +
                " unavailable=" + unavailable.Count);
            return result;
        }

        private static Dictionary<string, object> ReadVersions()
        {
            string info;
            AutomationElement root = GetWorkerChromeRoot("dashboard", out info);
            if (root == null)
            {
                return Error("NOT_DASHBOARD", "The minimised Tampermonkey worker window is not available. " + info);
            }
            AutomationElement table = FindScriptTable(root, 15);
            if (table == null)
            {
                return Error("NOT_DASHBOARD", "The minimised worker window is not showing the Tampermonkey installed-scripts dashboard. " + info);
            }
            var result = Ok();
            result["scripts"] = ReadRows(table);
            Log("read_versions returned " + ((List<Dictionary<string, object>>)result["scripts"]).Count + " scripts hwnd info=" + info);
            return result;
        }

        private static Dictionary<string, object> ConfirmAsk(Dictionary<string, object> request)
        {
            bool protectModified = false;
            if (request.ContainsKey("protectModified") && request["protectModified"] != null)
            {
                try
                {
                    protectModified = Convert.ToBoolean(request["protectModified"]);
                }
                catch
                {
                    protectModified = false;
                }
            }

            string info;
            AutomationElement root = GetWorkerChromeRoot("prompt", out info);
            if (root == null)
            {
                Log("confirm_ask no prompt root: " + info);
                return Error("NOT_UPDATE_PROMPT", "The minimised Tampermonkey worker window is not showing an update confirmation page. " + info);
            }

            AutomationElement document = FindUpdatePrompt(root, 20);
            if (document == null)
            {
                Log("confirm_ask prompt root did not expose prompt document: " + info);
                return Error("NOT_UPDATE_PROMPT", "The minimised worker window is not showing a Tampermonkey update confirmation page. " + info);
            }

            string scriptName = ExtractScriptName(document);
            string documentText = CollectText(document);
            bool modifiedWarning = IsLocalModifiedWarning(documentText);
            if (protectModified && modifiedWarning)
            {
                Log("confirm_ask skipped: local modification warning");
                var skipped = Error("LOCAL_MODIFIED", "Tampermonkey reports that this script was modified locally.");
                skipped["scriptName"] = scriptName;
                return skipped;
            }

            AutomationElement confirm = FindConfirmButton(document);
            if (confirm == null)
            {
                var noButton = Error("NO_CONFIRM_BUTTON", "No Update confirmation button was found.");
                noButton["scriptName"] = scriptName;
                return noButton;
            }

            object invokePattern;
            if (!confirm.TryGetCurrentPattern(InvokePattern.Pattern, out invokePattern))
            {
                var noPattern = Error("NO_INVOKE_PATTERN", "The Update button does not support Invoke.");
                noPattern["scriptName"] = scriptName;
                return noPattern;
            }

            string buttonName = SafeName(confirm);
            string title = SafeName(document);
            IntPtr previousForeground = GetForegroundWindow();
            try
            {
                ((InvokePattern)invokePattern).Invoke();
                Thread.Sleep(80);
            }
            catch (Exception ex)
            {
                var failed = Error("CONFIRM_FAILED", "Invoke on the Update button failed: " + ex.Message);
                failed["scriptName"] = scriptName;
                return failed;
            }
            finally
            {
                RestoreForeground(previousForeground);
            }
            Log("confirm_ask clicked '" + buttonName + "' on '" + title + "' modifiedWarning=" + modifiedWarning);
            var result = Ok();
            result["action"] = buttonName;
            result["title"] = title;
            result["scriptName"] = scriptName;
            result["modifiedWarning"] = modifiedWarning;
            return result;
        }

        private static void AddUnavailable(List<Dictionary<string, object>> list, string name, string version, string reason)
        {
            var item = new Dictionary<string, object>();
            item["name"] = name ?? "";
            item["version"] = version ?? "";
            item["reason"] = reason ?? "unavailable";
            list.Add(item);
        }

        private static AutomationElement FindScriptRow(AutomationElement table, string scriptName, string scriptVersion)
        {
            var nameOnly = new List<AutomationElement>();
            foreach (AutomationElement row in FindScriptRows(table))
            {
                string rowName = "";
                string rowVersion = "";
                try
                {
                    AutomationElementCollection all = row.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                    foreach (AutomationElement element in all)
                    {
                        string className = SafeClassName(element);
                        if (className.StartsWith("script_name", StringComparison.Ordinal))
                        {
                            rowName = SafeName(element);
                        }
                        else if (className.StartsWith("script_version", StringComparison.Ordinal))
                        {
                            rowVersion = SafeName(element);
                        }
                    }
                }
                catch (Exception ex)
                {
                    Log("FindScriptRow read error: " + ex.Message);
                    continue;
                }
                if (rowName == scriptName && rowVersion == scriptVersion)
                {
                    return row;
                }
                if (rowName == scriptName)
                {
                    nameOnly.Add(row);
                }
            }
            if (nameOnly.Count == 1)
            {
                return nameOnly[0];
            }
            return null;
        }

        private static AutomationElement FindLastUpdatedTrigger(AutomationElement row)
        {
            AutomationElement fallback = null;
            try
            {
                AutomationElementCollection all = row.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                foreach (AutomationElement element in all)
                {
                    string automationId = "";
                    try
                    {
                        automationId = element.Current.AutomationId ?? "";
                    }
                    catch
                    {
                        continue;
                    }
                    if (automationId.IndexOf("last_updated", StringComparison.OrdinalIgnoreCase) < 0)
                    {
                        continue;
                    }
                    object pattern;
                    if (!element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
                    {
                        continue;
                    }
                    if (SafeClassName(element).IndexOf("clickable", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        return element;
                    }
                    if (fallback == null)
                    {
                        fallback = element;
                    }
                }
            }
            catch (Exception ex)
            {
                Log("FindLastUpdatedTrigger failed: " + ex.Message);
            }
            return fallback;
        }

        private static void RestoreForeground(IntPtr previousForeground)
        {
            if (previousForeground == IntPtr.Zero)
            {
                return;
            }
            for (int attempt = 0; attempt < 3; attempt++)
            {
                if (GetForegroundWindow() == previousForeground)
                {
                    return;
                }
                if (attempt > 0)
                {
                    // Chrome was briefly active for warm-up. Windows may
                    // refuse to return activation to another app; one Alt
                    // tap unlocks SetForegroundWindow for this process.
                    TapAlt();
                }
                SetForegroundWindow(previousForeground);
                Thread.Sleep(40);
            }
            if (GetForegroundWindow() != previousForeground)
            {
                Log("foreground restore failed: current=" + GetForegroundWindow().ToInt64() +
                    " expected=" + previousForeground.ToInt64());
            }
        }

        private static void TapAlt()
        {
            keybd_event(0x12, 0, 0, UIntPtr.Zero);
            keybd_event(0x12, 0, 2, UIntPtr.Zero);
        }

        private static uint GetChromeParentPid()
        {
            IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1))
            {
                return 0;
            }
            try
            {
                var parents = new Dictionary<uint, uint>();
                var names = new Dictionary<uint, string>();
                PROCESSENTRY32W entry = new PROCESSENTRY32W();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snapshot, ref entry))
                {
                    do
                    {
                        parents[entry.th32ProcessID] = entry.th32ParentProcessID;
                        names[entry.th32ProcessID] = entry.szExeFile ?? "";
                        entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                    }
                    while (Process32NextW(snapshot, ref entry));
                }

                uint current = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
                for (int depth = 0; depth < 5; depth++)
                {
                    uint parent;
                    if (!parents.TryGetValue(current, out parent))
                    {
                        break;
                    }
                    string parentName;
                    names.TryGetValue(parent, out parentName);
                    if (!string.IsNullOrEmpty(parentName) &&
                        string.Equals(parentName, "chrome.exe", StringComparison.OrdinalIgnoreCase))
                    {
                        return parent;
                    }
                    current = parent;
                }
            }
            catch (Exception ex)
            {
                Log("GetChromeParentPid failed: " + ex.Message);
            }
            finally
            {
                CloseHandle(snapshot);
            }
            return 0;
        }

        private static string GetExtensionPageUrl(AutomationElement root)
        {
            try
            {
                AutomationElementCollection edits = root.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
                foreach (AutomationElement edit in edits)
                {
                    object pattern;
                    if (!edit.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                    {
                        continue;
                    }
                    string value = ((ValuePattern)pattern).Current.Value ?? "";
                    if (value.StartsWith("chrome-extension://", StringComparison.OrdinalIgnoreCase))
                    {
                        return value;
                    }
                }
            }
            catch (Exception ex)
            {
                Log("GetExtensionPageUrl failed: " + ex.Message);
            }
            return "";
        }

        private static AutomationElement GetWorkerChromeRoot(string kind, out string info)
        {
            info = "";
            uint chromePid = GetChromeParentPid();
            var hwnds = new List<IntPtr>();
            EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hwnd) || !IsIconic(hwnd))
                {
                    return true;
                }
                if (chromePid != 0)
                {
                    uint windowPid;
                    GetWindowThreadProcessId(hwnd, out windowPid);
                    if (windowPid != chromePid)
                    {
                        return true;
                    }
                }
                hwnds.Add(hwnd);
                return true;
            }, IntPtr.Zero);

            var matches = new List<AutomationElement>();
            var urlMatches = new List<AutomationElement>();
            var details = new List<string>();
            foreach (IntPtr hwnd in hwnds)
            {
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(hwnd);
                    if (!string.Equals(SafeClassName(root), "Chrome_WidgetWin_1", StringComparison.Ordinal))
                    {
                        continue;
                    }
                    string title = SafeName(root);
                    string url = GetExtensionPageUrl(root);
                    bool hasContent = false;
                    if (kind == "dashboard")
                    {
                        hasContent = FindScriptTable(root, 1) != null;
                    }
                    else
                    {
                        hasContent = FindUpdatePrompt(root, 1) != null;
                    }
                    details.Add("hwnd=" + hwnd.ToInt64() + " title=" + title + " url=" + url + " content=" + hasContent);
                    if (!hasContent)
                    {
                        continue;
                    }

                    bool urlMatch = false;
                    string expected = "chrome-extension://" + TampermonkeyId +
                        (kind == "dashboard" ? "/options.html" : "/ask.html");
                    if (!string.IsNullOrEmpty(url))
                    {
                        urlMatch = url.IndexOf(expected, StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                    matches.Add(root);
                    if (urlMatch)
                    {
                        urlMatches.Add(root);
                    }
                    details.Add("hwnd=" + hwnd.ToInt64() + " title=" + title + " url=" + url + " urlMatch=" + urlMatch);
                }
                catch (Exception ex)
                {
                    details.Add("hwnd=" + hwnd.ToInt64() + " error=" + ex.Message);
                }
            }

            string summary = "kind=" + kind + " parentPid=" + chromePid + " minimizedWindows=" + hwnds.Count;
            if (details.Count > 0)
            {
                summary += " candidates=[" + string.Join("; ", details.ToArray()) + "]";
            }
            info = summary;
            if (urlMatches.Count > 0)
            {
                return urlMatches[0];
            }
            if (matches.Count == 1)
            {
                return matches[0];
            }
            if (matches.Count > 1)
            {
                Log("GetWorkerChromeRoot found ambiguous candidates: " + summary);
            }
            return null;
        }

        private static AutomationElement GetForegroundChromeRoot(out string info)
        {
            info = "";
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero)
            {
                info = "No foreground window.";
                return null;
            }
            try
            {
                IntPtr rootHwnd = GetAncestor(hwnd, GA_ROOT);
                if (rootHwnd != IntPtr.Zero)
                {
                    hwnd = rootHwnd;
                }
                AutomationElement element = AutomationElement.FromHandle(hwnd);
                string className = SafeClassName(element);
                string title = SafeName(element);
                info = "class=" + className + " title=" + title + " hwnd=" + hwnd.ToInt64();
                if (!string.Equals(className, "Chrome_WidgetWin_1", StringComparison.Ordinal))
                {
                    info = "Not a Chrome window (" + info + ")";
                    return null;
                }
                return element;
            }
            catch (Exception ex)
            {
                info = "Could not read foreground window: " + ex.Message;
                return null;
            }
        }

        private static string SafeClassName(AutomationElement element)
        {
            try
            {
                return element.Current.ClassName ?? "";
            }
            catch
            {
                return "";
            }
        }

        private static string SafeName(AutomationElement element)
        {
            try
            {
                return element.Current.Name ?? "";
            }
            catch
            {
                return "";
            }
        }

        private static AutomationElement FindScriptTable(AutomationElement root, int attempts)
        {
            for (int attempt = 0; attempt < attempts; attempt++)
            {
                try
                {
                    AutomationElementCollection tables = root.FindAll(
                        TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Table));
                    foreach (AutomationElement table in tables)
                    {
                        string className = SafeClassName(table);
                        if (className.StartsWith("scripttable", StringComparison.OrdinalIgnoreCase))
                        {
                            return table;
                        }
                    }
                }
                catch (ElementNotAvailableException)
                {
                    return null;
                }
                catch (Exception ex)
                {
                    Log("FindScriptTable attempt error: " + ex.Message);
                }
                Thread.Sleep(200);
            }
            return null;
        }

        private static List<Dictionary<string, object>> ReadRows(AutomationElement table)
        {
            var rows = new List<Dictionary<string, object>>();
            string pendingName = null;
            AutomationElementCollection all;
            try
            {
                all = table.FindAll(TreeScope.Descendants, Condition.TrueCondition);
            }
            catch (Exception ex)
            {
                Log("ReadRows failed: " + ex.Message);
                return rows;
            }
            foreach (AutomationElement element in all)
            {
                string className = SafeClassName(element);
                string name = SafeName(element);
                if (className.StartsWith("script_name", StringComparison.Ordinal))
                {
                    pendingName = name;
                }
                else if (className.StartsWith("script_version", StringComparison.Ordinal))
                {
                    var row = new Dictionary<string, object>();
                    row["name"] = pendingName ?? "";
                    row["version"] = name;
                    rows.Add(row);
                    pendingName = null;
                }
            }
            return rows;
        }

        private static List<AutomationElement> FindScriptRows(AutomationElement table)
        {
            var rows = new List<AutomationElement>();
            try
            {
                AutomationElementCollection all = table.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                foreach (AutomationElement element in all)
                {
                    string className = SafeClassName(element);
                    if (className.StartsWith("scripttr", StringComparison.OrdinalIgnoreCase) &&
                        className.IndexOf("multiselectreplaced", StringComparison.OrdinalIgnoreCase) < 0)
                    {
                        rows.Add(element);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("FindScriptRows failed: " + ex.Message);
            }
            return rows;
        }

        private static AutomationElement FindCheckBoxInRow(AutomationElement row)
        {
            try
            {
                return row.FindFirst(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox));
            }
            catch
            {
                return null;
            }
        }

        private static ToggleState? GetToggleState(AutomationElement checkBox)
        {
            if (checkBox == null)
            {
                return null;
            }
            try
            {
                object pattern;
                if (checkBox.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
                {
                    return ((TogglePattern)pattern).Current.ToggleState;
                }
            }
            catch (Exception ex)
            {
                Log("GetToggleState failed: " + ex.Message);
            }
            return null;
        }

        private static bool Toggle(AutomationElement checkBox)
        {
            try
            {
                object pattern;
                if (checkBox.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
                {
                    ((TogglePattern)pattern).Toggle();
                    return true;
                }
            }
            catch (Exception ex)
            {
                Log("Toggle failed: " + ex.Message);
            }
            return false;
        }

        private static int CountSelected(AutomationElement table, out int total, out List<AutomationElement> offRows)
        {
            List<AutomationElement> rows = FindScriptRows(table);
            total = rows.Count;
            offRows = new List<AutomationElement>();
            int on = 0;
            foreach (AutomationElement row in rows)
            {
                AutomationElement checkBox = FindCheckBoxInRow(row);
                ToggleState? state = GetToggleState(checkBox);
                if (state == ToggleState.On)
                {
                    on++;
                }
                else
                {
                    offRows.Add(row);
                }
            }
            return on;
        }

        private static int EnsureAllSelected(AutomationElement root, int expectedCount, out string error)
        {
            error = null;
            AutomationElement table = FindScriptTable(root, 5);
            if (table == null)
            {
                error = "Dashboard table not found.";
                return -1;
            }

            int total;
            List<AutomationElement> offRows;
            int on = CountSelected(table, out total, out offRows);
            if (total == 0)
            {
                error = "No script rows found.";
                return -1;
            }
            if (on == total)
            {
                return total;
            }

            // Selecting the first row switches Tampermonkey into multi-select mode and
            // exposes the header checkbox, which selects/deselects every row at once.
            AutomationElement firstOff = offRows[0];
            AutomationElement firstCheckBox = FindCheckBoxInRow(firstOff);
            if (firstCheckBox != null && Toggle(firstCheckBox))
            {
                Thread.Sleep(450);
            }

            table = FindScriptTable(root, 5);
            if (table == null)
            {
                error = "Dashboard table disappeared after selecting a script.";
                return -1;
            }
            on = CountSelected(table, out total, out offRows);
            if (on == total)
            {
                return total;
            }

            // Try the header checkbox (inside the multiselectrow DataItem).
            AutomationElement header = FindHeaderCheckBox(table);
            if (header != null)
            {
                ToggleState? state = GetToggleState(header);
                if (state != ToggleState.On)
                {
                    if (Toggle(header))
                    {
                        Thread.Sleep(450);
                    }
                }
                else if (state == ToggleState.On)
                {
                    // Header says all are on but a row disagrees; reset and retry once.
                    if (Toggle(header))
                    {
                        Thread.Sleep(350);
                    }
                    header = FindHeaderCheckBox(FindScriptTable(root, 5));
                    if (header != null && GetToggleState(header) != ToggleState.On)
                    {
                        Toggle(header);
                        Thread.Sleep(450);
                    }
                }

                table = FindScriptTable(root, 5);
                if (table != null)
                {
                    on = CountSelected(table, out total, out offRows);
                    if (on == total)
                    {
                        return total;
                    }
                }
            }

            // Fallback: toggle remaining rows one at a time, re-querying after each click.
            for (int pass = 0; pass < 500; pass++)
            {
                table = FindScriptTable(root, 3);
                if (table == null)
                {
                    error = "Dashboard table disappeared while selecting scripts.";
                    return -1;
                }
                on = CountSelected(table, out total, out offRows);
                if (on == total)
                {
                    return total;
                }
                if (offRows.Count == 0)
                {
                    break;
                }
                AutomationElement checkBox = FindCheckBoxInRow(offRows[0]);
                if (checkBox == null || !Toggle(checkBox))
                {
                    error = "Could not toggle a script selection checkbox.";
                    return -1;
                }
                Thread.Sleep(300);
            }

            table = FindScriptTable(root, 3);
            if (table != null)
            {
                on = CountSelected(table, out total, out offRows);
                if (on == total)
                {
                    return total;
                }
            }
            error = "Not all scripts could be selected (" + on + "/" + total + ").";
            return -1;
        }

        private static AutomationElement FindHeaderCheckBox(AutomationElement table)
        {
            try
            {
                AutomationElementCollection all = table.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                foreach (AutomationElement element in all)
                {
                    string className = SafeClassName(element);
                    if (className.StartsWith("multiselectrow", StringComparison.OrdinalIgnoreCase))
                    {
                        AutomationElement checkBox = element.FindFirst(
                            TreeScope.Descendants,
                            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox));
                        if (checkBox != null)
                        {
                            return checkBox;
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                Log("FindHeaderCheckBox failed: " + ex.Message);
            }
            return null;
        }

        private static bool SelectTriggerUpdate(AutomationElement root, AutomationElement table, out string error)
        {
            error = null;
            string[] wanted = new string[] { "触发一次更新", "觸發一次更新", "Trigger Update", "Trigger update", "Trigger update once" };

            List<AutomationElement> combos = new List<AutomationElement>();
            try
            {
                AutomationElementCollection found = table.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox));
                foreach (AutomationElement combo in found)
                {
                    combos.Add(combo);
                }
            }
            catch (Exception ex)
            {
                error = "Could not read the action dropdown: " + ex.Message;
                return false;
            }

            // The action dropdown is the left-most combo box in the toolbar (the other is the filter mode).
            combos = combos.OrderBy(c => SafeRectX(c)).ToList();
            if (combos.Count == 0)
            {
                error = "No action dropdown was found in the multi-select toolbar.";
                return false;
            }

            foreach (AutomationElement combo in combos)
            {
                try
                {
                    object expandPattern;
                    if (!combo.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out expandPattern))
                    {
                        continue;
                    }
                    var expand = (ExpandCollapsePattern)expandPattern;
                    expand.Expand();
                    Thread.Sleep(450);

                    AutomationElement item = FindActionItem(root, wanted);
                    if (item == null)
                    {
                        try { expand.Collapse(); } catch { }
                        Thread.Sleep(150);
                        continue;
                    }

                    object selectPattern;
                    if (!item.TryGetCurrentPattern(SelectionItemPattern.Pattern, out selectPattern))
                    {
                        try { expand.Collapse(); } catch { }
                        continue;
                    }
                    ((SelectionItemPattern)selectPattern).Select();
                    Thread.Sleep(500);

                    string selectedValue = "";
                    try
                    {
                        object valuePattern;
                        if (combo.TryGetCurrentPattern(ValuePattern.Pattern, out valuePattern))
                        {
                            selectedValue = ((ValuePattern)valuePattern).Current.Value ?? "";
                        }
                    }
                    catch
                    {
                        selectedValue = "";
                    }
                    if (wanted.Any(w => selectedValue.IndexOf(w, StringComparison.OrdinalIgnoreCase) >= 0) ||
                        wanted.Any(w => SafeName(item).IndexOf(w, StringComparison.OrdinalIgnoreCase) >= 0))
                    {
                        Log("Selected action value='" + selectedValue + "'");
                        return true;
                    }
                    try { expand.Collapse(); } catch { }
                    Thread.Sleep(150);
                }
                catch (Exception ex)
                {
                    Log("Action combo attempt failed: " + ex.Message);
                    try
                    {
                        object expandPattern;
                        if (combo.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out expandPattern))
                        {
                            ((ExpandCollapsePattern)expandPattern).Collapse();
                        }
                    }
                    catch { }
                }
            }

            error = "The trigger-update action was not found in the action dropdown.";
            return false;
        }

        private static double SafeRectX(AutomationElement element)
        {
            try
            {
                return element.Current.BoundingRectangle.X;
            }
            catch
            {
                return double.MaxValue;
            }
        }

        private static AutomationElement FindActionItem(AutomationElement root, string[] wanted)
        {
            try
            {
                AutomationElementCollection items = root.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
                foreach (AutomationElement item in items)
                {
                    string name = SafeName(item);
                    if (wanted.Any(w => string.Equals(name.Trim(), w, StringComparison.OrdinalIgnoreCase)))
                    {
                        return item;
                    }
                }
            }
            catch (Exception ex)
            {
                Log("FindActionItem failed: " + ex.Message);
            }
            return null;
        }

        private static bool InvokeStart(AutomationElement root, out string error)
        {
            error = null;
            for (int attempt = 0; attempt < 20; attempt++)
            {
                AutomationElement button = null;
                try
                {
                    AutomationElementCollection buttons = root.FindAll(
                        TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                    foreach (AutomationElement candidate in buttons)
                    {
                        string className = SafeClassName(candidate);
                        string name = SafeName(candidate);
                        if (className.StartsWith("action_button", StringComparison.OrdinalIgnoreCase) &&
                            (name == "开始" || string.Equals(name, "Start", StringComparison.OrdinalIgnoreCase)))
                        {
                            button = candidate;
                            break;
                        }
                    }
                }
                catch (Exception ex)
                {
                    Log("InvokeStart lookup error: " + ex.Message);
                }

                if (button != null)
                {
                    try
                    {
                        if (button.Current.IsEnabled)
                        {
                            object invokePattern;
                            if (button.TryGetCurrentPattern(InvokePattern.Pattern, out invokePattern))
                            {
                                ((InvokePattern)invokePattern).Invoke();
                                Thread.Sleep(250);
                                Log("InvokeStart clicked '" + SafeName(button) + "'");
                                return true;
                            }
                            error = "The Start button does not support Invoke.";
                            return false;
                        }
                    }
                    catch (Exception ex)
                    {
                        Log("InvokeStart attempt error: " + ex.Message);
                    }
                }
                Thread.Sleep(150);
            }
            error = "The Start button did not become enabled.";
            return false;
        }

        private static AutomationElement FindUpdatePrompt(AutomationElement root, int attempts)
        {
            for (int attempt = 0; attempt < attempts; attempt++)
            {
                try
                {
                    AutomationElementCollection documents = root.FindAll(
                        TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
                    foreach (AutomationElement document in documents)
                    {
                        // A normal update prompt offers "Update" plus "Disable Updates".
                        // Tampermonkey omits "Disable Updates" when the script was edited
                        // locally and labels the confirm button "Overwrite" instead.
                        if (FindConfirmButton(document) != null &&
                            (HasDisableUpdateButton(document) || IsLocalModifiedWarning(CollectText(document))))
                        {
                            return document;
                        }
                    }
                }
                catch (ElementNotAvailableException)
                {
                    return null;
                }
                catch (Exception ex)
                {
                    Log("FindUpdatePrompt attempt error: " + ex.Message);
                }
                Thread.Sleep(150);
            }
            return null;
        }

        private static AutomationElement FindConfirmButton(AutomationElement document)
        {
            try
            {
                AutomationElementCollection buttons = document.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                foreach (AutomationElement button in buttons)
                {
                    string className = SafeClassName(button).Trim();
                    string name = SafeName(button).Trim();
                    if (string.Equals(className, "button install", StringComparison.OrdinalIgnoreCase) &&
                        (name == "更新" || string.Equals(name, "Update", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(name, "Overwrite", StringComparison.OrdinalIgnoreCase) ||
                         name == "覆盖" || name == "覆蓋"))
                    {
                        return button;
                    }
                }
            }
            catch (Exception ex)
            {
                Log("FindConfirmButton failed: " + ex.Message);
            }
            return null;
        }

        private static bool HasDisableUpdateButton(AutomationElement document)
        {
            try
            {
                AutomationElementCollection buttons = document.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                foreach (AutomationElement button in buttons)
                {
                    string className = SafeClassName(button);
                    if (className.IndexOf("disable_update", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        return true;
                    }
                }
            }
            catch
            {
                // ignore
            }
            return false;
        }

        private static string CollectText(AutomationElement document)
        {
            var builder = new StringBuilder();
            try
            {
                AutomationElementCollection all = document.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                foreach (AutomationElement element in all)
                {
                    string name = SafeName(element);
                    if (name.Length > 0)
                    {
                        builder.AppendLine(name);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("CollectText failed: " + ex.Message);
            }
            return builder.ToString();
        }

        private static bool IsLocalModifiedWarning(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return false;
            }
            if (text.IndexOf("modified locally", StringComparison.OrdinalIgnoreCase) >= 0 ||
                text.IndexOf("overwrite your changes", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
            // Chinese locales in some Tampermonkey versions fall back to English for this
            // warning, but accept localized wording as well.
            bool mentionsLocal = text.IndexOf("本地", StringComparison.Ordinal) >= 0 ||
                                 text.IndexOf("本機", StringComparison.Ordinal) >= 0;
            bool mentionsOverwrite = text.IndexOf("覆盖", StringComparison.Ordinal) >= 0 ||
                                     text.IndexOf("覆蓋", StringComparison.Ordinal) >= 0;
            bool mentionsModified = text.IndexOf("修改", StringComparison.Ordinal) >= 0;
            return mentionsLocal && mentionsOverwrite && mentionsModified;
        }

        private static string ExtractScriptName(AutomationElement document)
        {
            try
            {
                AutomationElementCollection all = document.FindAll(TreeScope.Descendants, Condition.TrueCondition);
                foreach (AutomationElement element in all)
                {
                    if (string.Equals(SafeClassName(element), "td_content", StringComparison.OrdinalIgnoreCase))
                    {
                        string heading = SafeName(element);
                        if (!string.IsNullOrEmpty(heading))
                        {
                            return CleanScriptHeading(heading);
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                Log("ExtractScriptName failed: " + ex.Message);
            }
            return "";
        }

        private static string CleanScriptHeading(string text)
        {
            string value = (text ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
            int authorIndex = value.IndexOf(" 作者", StringComparison.Ordinal);
            if (authorIndex < 0)
            {
                authorIndex = value.IndexOf(" Author", StringComparison.Ordinal);
            }
            if (authorIndex > 0)
            {
                value = value.Substring(0, authorIndex).Trim();
            }
            Match match = Regex.Match(value, @"^(.*?)\s*v\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.\-]+)?$");
            if (match.Success && match.Groups[1].Value.Trim().Length > 0)
            {
                return match.Groups[1].Value.Trim();
            }
            return value;
        }

        private static void Log(string line)
        {
            try
            {
                lock (LogLock)
                {
                    Directory.CreateDirectory(LogDirectory);
                    if (File.Exists(LogFile))
                    {
                        var info = new FileInfo(LogFile);
                        if (info.Length > 2 * 1024 * 1024)
                        {
                            string old = LogFile + ".old";
                            if (File.Exists(old))
                            {
                                File.Delete(old);
                            }
                            File.Move(LogFile, old);
                        }
                    }
                    File.AppendAllText(LogFile,
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + line + Environment.NewLine,
                        new UTF8Encoding(false));
                }
            }
            catch
            {
                // Logging must never break the native messaging protocol.
            }
        }
    }
}
