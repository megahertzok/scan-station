<#
  Scan Station helper for the Zebra DS3678 imager (Windows).

  What it does
    - Talks to the scanner through Zebra's CoreScanner driver (installed with the Zebra Scanner SDK or 123Scan).
    - Keeps the scanner in video mode and streams what it sees to the web page while the trigger is held
      (or continuously, after the page's Start live view).
    - Serves the Scan Station web page at http://localhost:8737/ so the page and the helper share one origin.

  Requirements
    - Windows PowerShell 5 or later.
    - Zebra CoreScanner driver, which provides Interop.CoreScanner.dll
      (normally in C:\Program Files\Zebra Technologies\Barcode Scanners\Common\).
    - The scanner set to "USB SNAPI with Imaging" host mode (scan that barcode in the DS36X8 Product Reference Guide,
      or set it in 123Scan). In that mode it no longer types scans into other programs.

  Run
    Double-click Start-ScanStation.cmd, or:  powershell -ExecutionPolicy Bypass -File ScanStationHelper.ps1
    Options:  -Port 8737   -AllowOrigin https://your-hosted-copy.example.com   -NoBrowser

    If this script sits in the scan-station folder (helper\ScanStationHelper.ps1), it also serves the page at
    http://localhost:8737/. On its own it works with the GitHub Pages copy at https://megahertzok.github.io/scan-station/
#>
param(
  [int]$Port = 8737,
  [string]$AllowOrigin = "https://megahertzok.github.io",
  [switch]$NoBrowser
)
$ErrorActionPreference = "Stop"

# ---------- find Zebra's COM interop assembly ----------
$dll = "C:\Program Files\Zebra Technologies\Barcode Scanners\Common\Interop.CoreScanner.dll"
if (-not (Test-Path $dll)) {
  $found = Get-ChildItem -Path "C:\Program Files\Zebra Technologies", "C:\Program Files (x86)\Zebra Technologies" `
            -Recurse -Filter "Interop.CoreScanner.dll" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $dll = $found.FullName }
  else {
    Write-Host ""
    Write-Host "Can't find Interop.CoreScanner.dll." -ForegroundColor Red
    Write-Host "Install the Zebra CoreScanner driver (it comes with the Zebra Scanner SDK for Windows), then run this again."
    Read-Host "Press Enter to close"
    exit 1
  }
}
Write-Host "Using $dll"
$asm = [Reflection.Assembly]::LoadFrom($dll)

# Zebra's interop assembly names its namespace and COM class differently between SDK versions,
# so look them up instead of assuming the names used in Zebra's sample projects.
try { $types = $asm.GetTypes() } catch [Reflection.ReflectionTypeLoadException] { $types = $_.Exception.Types | Where-Object { $_ } }
$coreType = $types | Where-Object { $_.IsClass -and $_.Name -eq "CCoreScannerClass" } | Select-Object -First 1
if (-not $coreType) { $coreType = $types | Where-Object { $_.Name -eq "CCoreScanner" } | Select-Object -First 1 }
if (-not $coreType) { $coreType = $types | Where-Object { $_.IsClass -and $_.Name -like "*CoreScanner*" -and $_.GetEvent("ImageEvent") } | Select-Object -First 1 }
if (-not $coreType) {
  Write-Host "Couldn't find the CoreScanner class in $dll. Types it contains:" -ForegroundColor Red
  $types | Where-Object { $_.IsPublic } | ForEach-Object { Write-Host ("  " + $_.FullName) }
  Read-Host "Press Enter to close"
  exit 1
}
Write-Host ("CoreScanner class: " + $coreType.FullName)

# Windows PowerShell compiles this with the C# 5 compiler: no string interpolation, no ?. operator.
$source = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Linq.Expressions;
using System.Reflection;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using __CS_NS__;

namespace ScanStation
{
    public static class Server
    {
        const int OPC_REGISTER_FOR_EVENTS = 1001;
        const int OPC_PULL_TRIGGER = 2011;
        const int OPC_RELEASE_TRIGGER = 2012;
        const int OPC_CAPTURE_IMAGE = 3000;     // picture mode: each trigger pull takes one picture
        const int OPC_CAPTURE_VIDEO = 4000;     // video mode: frames stream while the trigger is held
        const int EVT_BARCODE = 1, EVT_IMAGE = 2, EVT_VIDEO = 4;
        static long lastFrameTicks = 0;         // when the last video frame arrived
        static long lastSentTicks = 0;
        static long lastLiveTicks = 0;          // last "live on" request from the page
        static int listenPort = 0;
        static volatile bool reentered = true;  // re-entered video mode since frames stopped
        static volatile bool liveHeld = false;  // the page asked us to hold the trigger (continuous live view)

        static __CS_TYPE__ cs;
        static volatile int scannerId = -1;
        static string scannerModel = "";
        static string status = "Starting";
        static string webRoot;
        static string allowOrigin = "";
        static byte[] lastImage;
        static string lastMime = "image/jpeg";
        static TcpListener listener;
        static volatile bool running;
        static readonly object clientsLock = new object();
        static readonly List<NetworkStream> clients = new List<NetworkStream>();
        static readonly object comLock = new object();

        public static void Log(string s) { Console.WriteLine(DateTime.Now.ToString("HH:mm:ss") + "  " + s); }

        public static void Start(int port, string root, string origin)
        {
            webRoot = string.IsNullOrEmpty(root) ? null : Path.GetFullPath(root).TrimEnd('\\') + "\\";
            allowOrigin = origin ?? "";
            running = true;
            Thread st = new Thread(ScannerThread);
            st.IsBackground = true;
            st.SetApartmentState(ApartmentState.MTA);   // CoreScanner events arrive without a message loop on an MTA thread
            st.Start();
            listener = new TcpListener(IPAddress.Loopback, port);
            listenPort = port;
            try { listener.Start(); }
            catch (SocketException) { throw new InvalidOperationException("Port " + port + " is already in use. Scan Station may already be running: look for another helper window, or start this one with -Port 8738."); }
            Thread ht = new Thread(AcceptLoop); ht.IsBackground = true; ht.Start();
            Thread pt = new Thread(PingLoop); pt.IsBackground = true; pt.Start();
            Log("Scan Station is running at http://localhost:" + port + "/  (Ctrl+C or close this window to stop)");
        }

        public static void Stop()
        {
            running = false;
            try { listener.Stop(); } catch { }
            try { if (cs != null) { int st; cs.Close(0, out st); } } catch { }
        }

        // ------------------------------------------------------------ scanner
        static void ScannerThread()
        {
            try
            {
                cs = new __CS_TYPE__();
                short[] types = new short[] { 1 };   // all scanner types
                int st;
                cs.Open(0, types, 1, out st);
                if (st != 0) { SetStatus("The CoreScanner driver didn't start (error " + st + "). Reinstall the Zebra CoreScanner driver."); return; }
                Hook(cs, "ImageEvent", OnImage);
                Hook(cs, "BarcodeEvent", OnBarcode);
                Hook(cs, "VideoEvent", OnVideo);
                string inXml = "<inArgs><cmdArgs><arg-int>3</arg-int><arg-int>" + EVT_BARCODE + "," + EVT_IMAGE + "," + EVT_VIDEO + "</arg-int></cmdArgs></inArgs>";
                string outXml;
                cs.ExecCommand(OPC_REGISTER_FOR_EVENTS, ref inXml, out outXml, out st);
                if (st != 0) Log("RegisterForEvents returned " + st);
                int tick = 0;
                while (running)
                {
                    // The page repeats "live on" every few seconds. If that stops (tab closed, PC asleep), let go of the trigger.
                    if (liveHeld && DateTime.UtcNow.Ticks - lastLiveTicks > TimeSpan.TicksPerSecond * 12)
                    {
                        liveHeld = false;
                        try { Exec(OPC_RELEASE_TRIGGER); } catch { }
                        Log("Live view stopped: the page is no longer asking for it.");
                    }
                    if (tick++ % 8 == 0) { try { FindScanner(); } catch (Exception e) { Log("Scanner check failed: " + e.Message); } }
                    // When the trigger is released the scanner drops back to barcode mode. Once frames stop, put it back in video mode.
                    if (!reentered && scannerId >= 0 && DateTime.UtcNow.Ticks - lastFrameTicks > TimeSpan.TicksPerMillisecond * 800)
                    {
                        reentered = true;
                        try { EnterVideoMode(false); if (liveHeld) Exec(OPC_PULL_TRIGGER); } catch { }
                    }
                    Thread.Sleep(500);
                }
            }
            catch (Exception e)
            {
                SetStatus("Couldn't open the CoreScanner driver: " + e.Message);
            }
        }

        /* Attach a handler to a COM event without depending on the exact parameter types,
           which differ between versions of Zebra's interop assembly. The handler gets the arguments as object[]. */
        static void Hook(object target, string name, Action<object[]> handler)
        {
            Type t = typeof(__CS_TYPE__);
            EventInfo ei = t.GetEvent(name);
            if (ei == null) foreach (Type i in t.GetInterfaces()) { ei = i.GetEvent(name); if (ei != null) break; }
            if (ei == null) { Log("This CoreScanner version has no " + name + " event."); return; }
            Type dt = ei.EventHandlerType;
            ParameterInfo[] ps = dt.GetMethod("Invoke").GetParameters();
            ParameterExpression[] pars = ps.Select(p => Expression.Parameter(p.ParameterType, p.Name)).ToArray();
            Expression args = Expression.NewArrayInit(typeof(object), pars.Select(p => (Expression)Expression.Convert(p, typeof(object))));
            LambdaExpression lambda = Expression.Lambda(dt, Expression.Invoke(Expression.Constant(handler), args), pars);
            ei.AddEventHandler(target, lambda.Compile());
            Log("Listening for " + name + " (" + string.Join(", ", ps.Select(p => p.ParameterType.Name).ToArray()) + ")");
        }

        static string Rx(string s, string pattern, string fallback)
        {
            Match m = Regex.Match(s, pattern, RegexOptions.Singleline);
            return m.Success ? m.Groups[1].Value.Trim() : fallback;
        }

        static void FindScanner()
        {
            short n; int[] ids = new int[255]; string xml; int st;
            lock (comLock) { cs.GetScanners(out n, ids, out xml, out st); }
            if (st != 0 || n == 0 || xml == null)
            {
                if (scannerId != -1 || status == "Starting") { scannerId = -1; SetStatus("No Zebra scanner found. Plug in the scanner or its cradle."); }
                return;
            }
            string otherMode = null;
            foreach (Match m in Regex.Matches(xml, "<scanner type=\"([^\"]+)\">(.*?)</scanner>", RegexOptions.Singleline))
            {
                string type = m.Groups[1].Value, body = m.Groups[2].Value;
                string model = Rx(body, "<modelnumber>([^<]*)</modelnumber>", "Zebra scanner");
                int id = int.Parse(Rx(body, "<scannerID>(\\d+)</scannerID>", "-1"));
                if (model.StartsWith("CR", StringComparison.OrdinalIgnoreCase)) continue;    // the cradle itself
                if (type == "SNAPI")
                {
                    if (scannerId != id)
                    {
                        scannerId = id; scannerModel = model;
                        Log("Found " + model + " (scanner ID " + id + ") in SNAPI mode");
                        EnterVideoMode(true);
                    }
                    return;
                }
                otherMode = model + " is in " + type + " mode. Switch it to \"USB SNAPI with Imaging\" to take pictures.";
            }
            if (otherMode != null && (scannerId != -1 || status != otherMode)) { scannerId = -1; SetStatus(otherMode); }
        }

        static int Exec(int opcode)
        {
            if (scannerId < 0) return -1;
            string inXml = "<inArgs><scannerID>" + scannerId + "</scannerID></inArgs>";
            string outXml; int st;
            lock (comLock) { cs.ExecCommand(opcode, ref inXml, out outXml, out st); }
            return st;
        }

        static void EnterVideoMode(bool announce)
        {
            int st = Exec(OPC_CAPTURE_VIDEO);
            if (st != 0) SetStatus("The scanner didn't switch to video mode (error " + st + ").");
            else if (announce) SetStatus("Ready: " + scannerModel + ". Hold the trigger, or press Start live view, to stream what the scanner sees.");
        }

        /* Continuous live view: hold the trigger for the page. The page repeats on=1 every few seconds as a keep-alive. */
        public static bool SetLive(bool on, out string message)
        {
            if (scannerId < 0) { message = status; return false; }
            liveHeld = on; lastLiveTicks = DateTime.UtcNow.Ticks;
            int st = 0;
            if (on)
            {
                bool flowing = DateTime.UtcNow.Ticks - lastFrameTicks < TimeSpan.TicksPerMillisecond * 1500;
                if (!flowing) { EnterVideoMode(false); st = Exec(OPC_PULL_TRIGGER); }
            }
            else st = Exec(OPC_RELEASE_TRIGGER);
            message = st == 0 ? (on ? "Live view on" : "Live view off") : "The scanner refused the trigger command (error " + st + ").";
            return st == 0;
        }

        static byte[] FindBytes(object[] args)
        {
            foreach (object o in args)
            {
                byte[] b = o as byte[];
                if (b != null && b.Length > 100) return b;
                Array a = o as Array;
                if (a != null && a.Length > 100) { b = new byte[a.Length]; try { Array.Copy(a, b, a.Length); return b; } catch { } }
            }
            return null;
        }

        // VideoEvent(eventType, size, frameData, scannerData): one JPEG frame
        static void OnVideo(object[] args)
        {
            try
            {
                lastFrameTicks = DateTime.UtcNow.Ticks; reentered = false;
                if (lastFrameTicks - lastSentTicks < TimeSpan.TicksPerMillisecond * 60) return;   // about 15 frames a second at most
                byte[] bytes = FindBytes(args);
                if (bytes == null) return;
                lock (clientsLock) { if (clients.Count == 0) return; }
                lastSentTicks = lastFrameTicks;
                string mime = bytes.Length > 1 && bytes[0] == 0x42 && bytes[1] == 0x4D ? "image/bmp" : "image/jpeg";
                Broadcast("{\"type\":\"frame\",\"mime\":\"" + mime + "\",\"data\":\"" + Convert.ToBase64String(bytes) + "\"}");
            }
            catch (Exception e) { Log("Video error: " + e.Message); }
        }

        public static bool PullTrigger(out string message)
        {
            if (scannerId < 0) { message = status; return false; }
            int st = Exec(OPC_PULL_TRIGGER);
            Thread.Sleep(700);
            Exec(OPC_RELEASE_TRIGGER);
            message = st == 0 ? "Taking a picture" : "The scanner refused the trigger command (error " + st + ").";
            return st == 0;
        }

        // ImageEvent(eventType, size, imageFormat, imageData, scannerData)
        static void OnImage(object[] args)
        {
            try
            {
                int eventType = Convert.ToInt32(args[0]);
                int imageFormat = args.Length > 2 ? Convert.ToInt32(args[2]) : 1;
                object sfImageData = args.Length > 3 ? args[3] : null;
                if (eventType != 1) return;     // 1 = image complete
                byte[] bytes = sfImageData as byte[];
                if (bytes == null)
                {
                    Array a = sfImageData as Array;
                    if (a == null) return;
                    bytes = new byte[a.Length];
                    Array.Copy(a, bytes, a.Length);
                }
                string mime = imageFormat == 3 ? "image/bmp" : imageFormat == 4 ? "image/tiff" : "image/jpeg";
                lastImage = bytes; lastMime = mime;
                Log("Picture received: " + (bytes.Length / 1024) + " KB " + mime);
                Broadcast("{\"type\":\"image\",\"mime\":\"" + mime + "\",\"data\":\"" + Convert.ToBase64String(bytes) + "\"}");
                if (mime == "image/tiff") SetStatus("The scanner sends TIFF pictures, which browsers can't open. Set its image format to JPEG in 123Scan.");
            }
            catch (Exception e) { Log("Picture error: " + e.Message); }
            // The scanner drops back to barcode mode after a picture; put it back in picture mode.
            ThreadPool.QueueUserWorkItem(delegate { Thread.Sleep(300); try { EnterVideoMode(false); } catch { } });
        }

        // BarcodeEvent(eventType, scanDataXml)
        static void OnBarcode(object[] args)
        {
            try
            {
                string scanData = Convert.ToString(args[args.Length - 1]);
                string label = Rx(scanData, "<datalabel>([^<]*)</datalabel>", "");
                StringBuilder sb = new StringBuilder();
                foreach (string part in label.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries))
                    sb.Append((char)Convert.ToInt32(part, 16));
                if (sb.Length > 0) { Log("Barcode: " + sb); Broadcast("{\"type\":\"barcode\",\"text\":" + Json(sb.ToString()) + "}"); }
            }
            catch (Exception e) { Log("Barcode error: " + e.Message); }
        }

        static void SetStatus(string s)
        {
            status = s; Log(s);
            Broadcast("{\"type\":\"status\",\"text\":" + Json(s) + "}");
        }

        // ------------------------------------------------------------ http
        static string Json(string s)
        {
            StringBuilder sb = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        static void Broadcast(string json)
        {
            byte[] data = Encoding.UTF8.GetBytes("data: " + json + "\n\n");
            lock (clientsLock)
            {
                for (int i = clients.Count - 1; i >= 0; i--)
                {
                    try { clients[i].Write(data, 0, data.Length); clients[i].Flush(); }
                    catch { try { clients[i].Close(); } catch { } clients.RemoveAt(i); }
                }
            }
        }

        static void PingLoop()
        {
            byte[] ping = Encoding.ASCII.GetBytes(": ping\n\n");
            while (running)
            {
                Thread.Sleep(15000);
                lock (clientsLock)
                {
                    for (int i = clients.Count - 1; i >= 0; i--)
                    {
                        try { clients[i].Write(ping, 0, ping.Length); }
                        catch { try { clients[i].Close(); } catch { } clients.RemoveAt(i); }
                    }
                }
            }
        }

        static void AcceptLoop()
        {
            while (running)
            {
                try { TcpClient c = listener.AcceptTcpClient(); ThreadPool.QueueUserWorkItem(Handle, c); }
                catch { if (!running) return; }
            }
        }

        static string ReadHead(NetworkStream s)
        {
            StringBuilder sb = new StringBuilder();
            int b, len = 0;
            while (len < 16384 && (b = s.ReadByte()) >= 0)
            {
                sb.Append((char)b); len++;
                if (len >= 4 && sb[len - 1] == '\n' && sb[len - 2] == '\r' && sb[len - 3] == '\n' && sb[len - 4] == '\r') break;
            }
            return sb.ToString();
        }

        static string CorsHeaders(string origin)
        {
            if (string.IsNullOrEmpty(origin) || allowOrigin.Length == 0) return "";
            if (!string.Equals(origin.TrimEnd('/'), allowOrigin.TrimEnd('/'), StringComparison.OrdinalIgnoreCase)) return "";
            return "Access-Control-Allow-Origin: " + origin + "\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                   "Access-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Private-Network: true\r\nVary: Origin\r\n";
        }

        static void Send(NetworkStream s, string code, string type, byte[] body, string extra)
        {
            string head = "HTTP/1.1 " + code + "\r\nContent-Type: " + type + "\r\nContent-Length: " + body.Length +
                          "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n" + extra + "\r\n";
            byte[] h = Encoding.ASCII.GetBytes(head);
            s.Write(h, 0, h.Length); s.Write(body, 0, body.Length); s.Flush();
        }

        static readonly string[] PageFiles = { "index.html", "app.js", "decoder-worker.js", "sw.js", "manifest.webmanifest" };
        static readonly Regex SafePath = new Regex("^(vendor|icons|layouts)/[A-Za-z0-9_./-]+$");
        static bool IsPageFile(string rel)
        {
            if (Array.IndexOf(PageFiles, rel) >= 0) return true;
            return SafePath.IsMatch(rel) && rel.IndexOf("..") < 0 && !rel.EndsWith(".md", StringComparison.OrdinalIgnoreCase);
        }

        static readonly Dictionary<string, string> Mime = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
            { ".html", "text/html; charset=utf-8" }, { ".js", "text/javascript; charset=utf-8" }, { ".css", "text/css; charset=utf-8" },
            { ".wasm", "application/wasm" }, { ".png", "image/png" }, { ".jpg", "image/jpeg" }, { ".svg", "image/svg+xml" },
            { ".json", "application/json" }, { ".txt", "text/plain; charset=utf-8" }, { ".ico", "image/x-icon" },
            { ".woff2", "font/woff2" }, { ".webmanifest", "application/manifest+json" } };

        static void Handle(object o)
        {
            TcpClient c = (TcpClient)o;
            c.SendTimeout = 5000;   // a stuck browser tab must not block the video stream for everyone else
            bool keepOpen = false;
            try
            {
                NetworkStream s = c.GetStream();
                string head = ReadHead(s);
                string[] lines = head.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                string[] first = lines[0].Split(' ');
                if (first.Length < 2) return;
                string method = first[0], path = first[1];
                string query = "";
                int q = path.IndexOf('?'); if (q >= 0) { query = path.Substring(q + 1); path = path.Substring(0, q); }
                path = Uri.UnescapeDataString(path);
                string origin = "";
                foreach (string l in lines) if (l.StartsWith("Origin:", StringComparison.OrdinalIgnoreCase)) origin = l.Substring(7).Trim();
                string host = "";
                foreach (string l in lines) if (l.StartsWith("Host:", StringComparison.OrdinalIgnoreCase)) host = l.Substring(5).Trim().ToLowerInvariant();
                if (host != "localhost:" + listenPort && host != "127.0.0.1:" + listenPort)
                {   // reached under another name: refuse (protects against DNS rebinding)
                    Send(s, "403 Forbidden", "text/plain", Encoding.UTF8.GetBytes("Open http://localhost:" + listenPort + "/ instead."), "");
                    return;
                }
                string cors = CorsHeaders(origin);
                if (origin.Length > 0 && cors.Length == 0 && !origin.StartsWith("http://localhost:") && !origin.StartsWith("http://127.0.0.1:"))
                {   // another website is calling: refuse
                    Send(s, "403 Forbidden", "text/plain", Encoding.UTF8.GetBytes("Origin not allowed. Start the helper with -AllowOrigin " + origin), "");
                    return;
                }

                if (method == "OPTIONS") { Send(s, "204 No Content", "text/plain", new byte[0], cors); return; }

                if (path == "/events")
                {
                    string h = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n" + cors + "\r\n";
                    byte[] hb = Encoding.ASCII.GetBytes(h + "retry: 3000\n\ndata: {\"type\":\"status\",\"text\":" + Json(status) + "}\n\n");
                    s.Write(hb, 0, hb.Length); s.Flush();
                    lock (clientsLock) clients.Add(s);
                    keepOpen = true;
                    return;
                }
                if (path == "/status")
                {
                    string j = "{\"helper\":true,\"scanner\":" + (scannerId >= 0 ? Json(scannerModel) : "null") + ",\"status\":" + Json(status) + "}";
                    Send(s, "200 OK", "application/json", Encoding.UTF8.GetBytes(j), cors); return;
                }
                if (path == "/live" && method == "POST")
                {
                    string msg; bool ok = SetLive(query.Contains("on=1"), out msg);
                    Send(s, "200 OK", "application/json", Encoding.UTF8.GetBytes("{\"ok\":" + (ok ? "true" : "false") + ",\"message\":" + Json(msg) + "}"), cors); return;
                }
                if (path == "/capture" && method == "POST")
                {
                    string msg; bool ok = PullTrigger(out msg);
                    Send(s, "200 OK", "application/json", Encoding.UTF8.GetBytes("{\"ok\":" + (ok ? "true" : "false") + ",\"message\":" + Json(msg) + "}"), cors); return;
                }
                if (path == "/last-image")
                {
                    if (lastImage == null) Send(s, "404 Not Found", "text/plain", Encoding.UTF8.GetBytes("No picture yet"), cors);
                    else Send(s, "200 OK", lastMime, lastImage, cors);
                    return;
                }

                // static files: only the page's own files (and its vendor, icons and layouts folders), and only when the helper sits in the scan-station folder
                string rel = path == "/" ? "index.html" : path.TrimStart('/');
                if (webRoot == null || !IsPageFile(rel))
                { Send(s, "404 Not Found", "text/plain", Encoding.UTF8.GetBytes("Not found"), ""); return; }
                string full = Path.Combine(webRoot, rel.Replace('/', '\\'));
                if (!File.Exists(full)) { Send(s, "404 Not Found", "text/plain", Encoding.UTF8.GetBytes("Not found"), ""); return; }
                byte[] body = File.ReadAllBytes(full);
                string ext = Path.GetExtension(full);
                if (ext.Equals(".html", StringComparison.OrdinalIgnoreCase) && !Encoding.UTF8.GetString(body, 0, Math.Min(body.Length, 64)).TrimStart().StartsWith("<!doctype", StringComparison.OrdinalIgnoreCase))
                {   // the page is written as a fragment; give it a document shell
                    string shell = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><style>body{margin:0}[hidden]{display:none!important}</style></head><body>";
                    body = Encoding.UTF8.GetBytes(shell + Encoding.UTF8.GetString(body) + "</body></html>");
                }
                string type; if (!Mime.TryGetValue(ext, out type)) type = "application/octet-stream";
                Send(s, "200 OK", type, body, "");
            }
            catch { }
            finally { if (!keepOpen) { try { c.Close(); } catch { } } }
        }
    }
}
'@

if ($coreType.Namespace) { $source = $source.Replace("__CS_NS__", $coreType.Namespace) } else { $source = $source.Replace("using __CS_NS__;", "") }
$source = $source.Replace("__CS_TYPE__", $coreType.Name)
Add-Type -TypeDefinition $source -ReferencedAssemblies @($asm.Location, "System.Xml", "System.Core") -Language CSharp

# Serve the page too, but only if this script is inside the scan-station folder next to index.html and app.js.
$webRoot = $null
foreach ($dir in @((Split-Path -Parent $PSScriptRoot), $PSScriptRoot)) {
  if ((Test-Path (Join-Path $dir "index.html")) -and (Test-Path (Join-Path $dir "app.js")) -and (Test-Path (Join-Path $dir "decoder-worker.js"))) { $webRoot = $dir; break }
}
try { [ScanStation.Server]::Start($Port, $webRoot, $AllowOrigin) }
catch {
  Write-Host ""
  $err = $_.Exception; if ($err.InnerException) { $err = $err.InnerException }
  Write-Host $err.Message -ForegroundColor Red
  Read-Host "Press Enter to close"
  exit 1
}
if ($webRoot) { $pageUrl = "http://localhost:$Port/#imager" }
else {
  $pageUrl = "https://megahertzok.github.io/scan-station/#imager"
  Write-Host "The page files aren't next to this script, so use the online copy: $pageUrl"
  Write-Host "Choose Zebra SNAPI imager as the Source there, leave the address blank (or http://localhost:$Port) and press Connect."
}
if (-not $NoBrowser) { Start-Process $pageUrl }
try { while ($true) { Start-Sleep -Seconds 1 } }
finally { [ScanStation.Server]::Stop() }
