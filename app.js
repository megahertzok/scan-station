/* MAC & Serial Scan Station
   Every source (camera, photo, DS3678 imager helper, keyboard-wedge scanner) produces a list of codes.
   One function, processRead(), sorts that list into MAC / serial / ignored and saves the box. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var STORE = "macsn-station-v1";
  var BURST_MS = 400;

  /* ---------------- state ---------------- */
  var defaults = {
    macFormat: "colon", caseSel: "upper", num12: "ignore", snPat: "",
    ignPat: "^\\d{8}$|^\\d{13,14}$",
    prefixes: "MAC:, MAC ID:, MAC Address:, S/N:, SN:, Serial:, Serial No:, Serial Number:",
    sound: true, dupBlock: false, ignRetail: true, source: "", bridgeUrl: ""
  };
  var examples = [
    { id: "ex1", mac: "001A2B3C4D5E", sn: "FDO2418A1KQ", t: Date.now() - 180000, example: true },
    { id: "ex2", mac: "001A2B3C4D9F", sn: "FDO2418A1KR", t: Date.now() - 120000, example: true },
    { id: "ex3", mac: "001A2B3C4E03", sn: "FDO2418A1KT", t: Date.now() - 60000, example: true }
  ];
  var S = {
    settings: Object.assign({}, defaults), rows: examples.slice(),
    cur: { mac: null, sn: null }, codes: [], prompt: "", sel: null, image: null, justSaved: false
  };
  try {
    var saved = JSON.parse(localStorage.getItem(STORE) || "null");
    if (saved) {
      if (saved.settings) S.settings = Object.assign({}, defaults, saved.settings);
      if (Array.isArray(saved.rows)) S.rows = saved.rows;
    }
  } catch (e) {}
  function persist() { try { localStorage.setItem(STORE, JSON.stringify({ settings: S.settings, rows: S.rows })); } catch (e) {} }

  var topLevel = false; try { topLevel = window.top === window.self; } catch (e) {}
  var canLiveCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && window.isSecureContext;

  /* ---------------- helpers ---------------- */
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function fmtMac(hex) {
    if (!hex) return "";
    var h = S.settings.caseSel === "lower" ? hex.toLowerCase() : hex.toUpperCase(), p = h.match(/.{2}/g);
    switch (S.settings.macFormat) {
      case "dash": return p.join("-");
      case "plain": return h;
      case "dot": return h.toLowerCase().match(/.{4}/g).join(".");
      default: return p.join(":");
    }
  }
  function oui(hex) { return hex.slice(0, 6).toUpperCase().match(/.{2}/g).join(":"); }
  function fmtTime(t) { return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  function isoLocal(t) { var d = new Date(t), z = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + ":" + z(d.getMinutes()) + ":" + z(d.getSeconds()); }
  function safeRe(src) { if (!src) return null; try { return new RegExp(src, "i"); } catch (e) { return undefined; } }
  var toastT;
  function toast(msg) { var el = $("toast"); el.textContent = msg; el.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(function () { el.classList.remove("show"); }, 2200); }
  function macFromAny(v) { var h = String(v).replace(/[:\-.\s]/g, ""); return /^[0-9a-f]{12}$/i.test(h) ? h.toUpperCase() : null; }
  function isRetail(fmt) { return !!fmt && /^(UPC|EAN|ISBN)/i.test(String(fmt).replace(/[\s-]/g, "")); }

  var actx = null;
  function beep(kind) {
    if (!S.settings.sound) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      var notes = kind === "ok" ? [880, 1320] : kind === "dup" ? [330, 220, 330] : [440];
      notes.forEach(function (f, i) {
        var o = actx.createOscillator(), g = actx.createGain(), t0 = actx.currentTime + i * 0.09;
        o.type = "square"; o.frequency.value = f; g.gain.setValueAtTime(0.06, t0); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.08);
        o.connect(g); g.connect(actx.destination); o.start(t0); o.stop(t0 + 0.09);
      });
    } catch (e) {}
  }

  /* ---------------- classification ---------------- */
  function stripPrefixes(v) {
    var list = S.settings.prefixes.split(",").map(function (s) { return s.trim(); }).filter(Boolean)
      .sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < list.length; i++) if (v.toLowerCase().indexOf(list[i].toLowerCase()) === 0) return v.slice(list[i].length).trim();
    return v;
  }
  function classify(raw, format) {
    var v = stripPrefixes(String(raw).trim());
    if (format && S.settings.ignRetail && isRetail(format)) return { kind: "ign", val: v, v: v, why: "product barcode (" + format + ")" };
    var ign = safeRe(S.settings.ignPat), snRe = safeRe(S.settings.snPat);
    var hex = v.replace(/[:\-.\s]/g, ""), hasSep = hex.length !== v.replace(/\s/g, "").length;
    var snMatch = snRe ? snRe.test(v) : false;
    if (/^[0-9a-f]{12}$/i.test(hex)) {
      if (hasSep || /[a-f]/i.test(hex)) return { kind: "mac", val: hex.toUpperCase(), v: v };
      /* 12 digits only: some vendors (e.g. Ruckus) use 12-digit serials, and UPC-A is 12 digits too. */
      if (snMatch) return { kind: "sn", val: v, v: v };
      if (format && !isRetail(format)) return { kind: "mac", val: hex, v: v, weak: true };
      var n = S.settings.num12;
      if (n === "mac") return { kind: "mac", val: hex, v: v, weak: true };
      if (n === "sn") return { kind: "sn", val: v, v: v };
      return { kind: "ign", val: v, v: v, why: "12-digit number, likely a UPC" };
    }
    if (ign && ign.test(v)) return { kind: "ign", val: v, v: v, why: "matches the ignore pattern" };
    if (snRe) return snMatch ? { kind: "sn", val: v, v: v } : { kind: "ign", val: v, v: v, why: "not a MAC or serial" };
    return { kind: "sn", val: v, v: v };
  }
  function polyY(c) { return c.poly ? Math.min.apply(null, c.poly.map(function (p) { return p.y; })) : 0; }
  /* Sort a list of reads without changing anything. Used by the live camera to decide whether a frame is good. */
  function analyze(items) {
    var hasRule = !!safeRe(S.settings.snPat), macs = [], sns = [], seen = {};
    var out = items.filter(function (it) { var k = it.text + "|" + (it.format || ""); if (seen[k]) return false; seen[k] = 1; return true; })
      .map(function (it) { var c = classify(it.text, it.format); return Object.assign({}, it, { kind: c.kind, val: c.val, v: c.v, note: c.why || "", weak: !!c.weak }); });
    /* Top of the label first, so "the first MAC" is stable from frame to frame. */
    out.sort(function (a, b) { return polyY(a) - polyY(b); });
    /* An all-digit "MAC" next to a real one (letters or separators) is really a numeric serial. */
    if (out.some(function (c) { return c.kind === "mac" && !c.weak; }))
      out.forEach(function (c) { if (c.kind === "mac" && c.weak) { c.kind = hasRule && !safeRe(S.settings.snPat).test(c.v) ? "ign" : "sn"; c.val = c.v; c.weak = false; } });
    out.forEach(function (c) { if (c.kind === "mac") macs.push(c); else if (c.kind === "sn") sns.push(c); });
    var distinctMacs = macs.filter(function (m, i) { return macs.findIndex(function (x) { return x.val === m.val; }) === i; });
    return { codes: out, macs: distinctMacs, sns: sns, mac: distinctMacs[0] || null,
             sn: sns.length === 1 || (sns.length > 1 && hasRule) ? sns[0] : null,
             ambiguous: sns.length > 1 && !hasRule };
  }

  /* ---------------- processing a read ---------------- */
  var codeSeq = 0;
  function processRead(items, opts) {
    opts = opts || {};
    var a = analyze(items);
    var keepBox = opts.keepBox;          /* keyboard picklist: one code per pull, keep the other slot */
    if (!keepBox) S.cur = { mac: null, sn: null };
    S.prompt = ""; S.justSaved = false; S.sel = null;
    a.codes.forEach(function (c) { c.id = ++codeSeq; c.used = false; });
    a.macs.slice(1).forEach(function (m) { m.kind = "extra"; m.note = "second MAC on the label; using the first one"; });
    a.codes.forEach(function (c) { if (c.kind === "mac" && a.macs.indexOf(c) < 0 && c !== a.mac) { c.kind = "extra"; c.note = "same MAC repeated"; } });
    if (a.sns.length > 1 && !a.ambiguous) a.sns.slice(1).forEach(function (s) { s.kind = "extra"; s.note = "also matches the serial format; using the first one"; });
    if (a.ambiguous) {
      a.sns.forEach(function (s) { s.kind = "cand"; s.note = "could be the serial"; });
      S.prompt = a.sns.length + " codes could be the serial. Press “Learn as serial” on the right one below (or tap its outline first). You only do this once per product.";
    }
    S.codes = keepBox ? a.codes.concat(S.codes.filter(function (c) { return c.used; })).slice(0, 12) : a.codes;
    if (a.mac) assign("mac", a.mac.val, a.mac);
    if (a.sn) assign("sn", a.sn.val, a.sn);
    if (S.prompt) beep("err");
    else if (!keepBox && !S.justSaved) {
      beep("err");
      if (!a.codes.length) toast("No barcodes found in that image. Get closer and keep the label in focus.");
      else toast("Found " + a.codes.length + " code" + (a.codes.length > 1 ? "s" : "") + " but " + (S.cur.mac ? "no serial" : S.cur.sn ? "no MAC" : "no MAC or serial") + ".");
    } else if (keepBox && !a.mac && !a.sn) beep("err");
    render();
    return S.justSaved;
  }
  function assign(kind, val, item) {
    S.codes.forEach(function (c) { if (c.used === kind) c.used = false; });
    S.cur[kind] = val;
    if (item) item.used = kind;
    if (S.cur.mac && S.cur.sn) commit();
  }
  function commit() {
    var c = S.cur;
    if (!c.mac && !c.sn) return;
    var real = S.rows.filter(function (r) { return !r.example; });
    var dupMac = !!c.mac && real.some(function (r) { return r.mac === c.mac; });
    var dupSn = !!c.sn && real.some(function (r) { return r.sn && r.sn.toUpperCase() === c.sn.toUpperCase(); });
    if ((dupMac || dupSn) && S.settings.dupBlock) {
      beep("dup"); toast("Already logged: " + (dupMac ? fmtMac(c.mac) : c.sn) + ". Not added.");
    } else {
      S.rows = real;
      S.rows.unshift({ id: "r" + Date.now() + Math.random().toString(36).slice(2, 6), mac: c.mac, sn: c.sn, t: Date.now(), dupMac: dupMac, dupSn: dupSn, fresh: true });
      if (dupMac || dupSn) { beep("dup"); toast("Saved, but this " + (dupMac ? "MAC" : "serial") + " was already logged"); }
      else { beep("ok"); toast("Saved " + fmtMac(c.mac || "") + (c.mac && c.sn ? "  /  " : "") + (c.sn || "")); }
    }
    S.codes.forEach(function (x) { if (x.used) x.used = "saved"; if (x.kind === "cand") { x.kind = "extra"; x.note = ""; } });
    S.justSaved = true; S.prompt = "";
    S.lastSaved = { mac: c.mac, sn: c.sn };
    S.cur = { mac: null, sn: null };
    persist();
  }
  function resetBox() {
    S.cur = { mac: null, sn: null }; S.prompt = "";
    S.codes.forEach(function (c) { if (c.used === "mac" || c.used === "sn") c.used = false; if (c.kind === "cand") { c.kind = "extra"; c.note = ""; } });
  }

  function learnPattern(v) {
    var s = v.toUpperCase(), m = s.match(/^[A-Z]{1,4}(?=\d)/), pre = m ? m[0] : "", rest = s.slice(pre.length), body;
    if (/^\d+$/.test(rest)) body = "\\d{" + rest.length + "}";
    else if (/^[A-Z0-9]+$/.test(rest)) body = "[A-Z0-9]{" + rest.length + "}";
    else body = rest.replace(/[A-Z]+|\d+|[^A-Z0-9]/g, function (r) {
      return /^[A-Z]+$/.test(r) ? "[A-Z]{" + r.length + "}" : /^\d+$/.test(r) ? "\\d{" + r.length + "}" : r.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
    });
    return "^" + pre + body + "$";
  }
  function learnSerial(f) {
    var cur = S.settings.snPat, re = safeRe(cur), pat = learnPattern(f.v);
    if (!(re && re.test(f.v))) S.settings.snPat = cur ? cur + "|" + pat : pat;
    $("snPat").value = S.settings.snPat; $("snPat").classList.remove("invalid");
    persist();
    var newRe = safeRe(S.settings.snPat);
    var clash = S.codes.filter(function (x) { return x !== f && x.kind !== "mac" && newRe.test(x.v); });
    S.codes.forEach(function (x) { if (x !== f && x.kind === "cand") { x.kind = "ign"; x.note = "not the serial"; } });
    S.prompt = "";
    f.kind = "sn"; f.note = "learned as the serial format";
    assign("sn", f.v, f);
    toast(clash.length ? "Learned, but the format also matches " + clash[0].v + ". Tighten it under Matching rules." : "Learned serial format " + pat);
    afterManualFix();
  }

  /* ---------------- decoder ----------------
     First choice: zxing in a Web Worker. Then zxing on the main thread. Then the browser's own BarcodeDetector. */
  var decoder = { ready: null, kind: "", worker: null, seq: 0, waiting: {} };
  var LIVE_OPTS = { tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 24, formats: [] };
  var STILL_OPTS = { tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true, maxNumberOfSymbols: 32, formats: [] };
  function workerDecode(image, opts) {
    return new Promise(function (resolve, reject) {
      var id = ++decoder.seq;
      decoder.waiting[id] = { resolve: resolve, reject: reject };
      decoder.worker.postMessage({ id: id, image: image, opts: opts }, [image.data.buffer]);
    });
  }
  function startWorker() {
    return new Promise(function (resolve, reject) {
      var w;
      try { w = new Worker("decoder-worker.js"); } catch (e) { reject(e); return; }
      var t = setTimeout(function () { w.terminate(); reject(new Error("worker timeout")); }, 15000);
      w.onmessage = function (e) {
        var d = e.data, h = decoder.waiting[d.id]; if (!h) return;
        delete decoder.waiting[d.id];
        if (d.ok) h.resolve(d.results); else h.reject(new Error(d.error));
      };
      w.onerror = function (e) { clearTimeout(t); reject(new Error(e.message || "worker failed")); };
      decoder.worker = w;
      workerDecode(new ImageData(8, 8), LIVE_OPTS).then(function () { clearTimeout(t); resolve(); }, function (e) { clearTimeout(t); reject(e); });
    });
  }
  function initDecoder() {
    if (decoder.ready) return decoder.ready;
    decoder.ready = (async function () {
      if (window.Worker && /^https?:$/.test(location.protocol)) {
        try { await startWorker(); decoder.kind = "worker"; return; }
        catch (e) { console.warn("Decoder worker unavailable", e); if (decoder.worker) decoder.worker.terminate(); decoder.worker = null; }
      }
      if (window.ZXingWASM) {
        try {
          await ZXingWASM.prepareZXingModule({
            overrides: { locateFile: function (path, prefix) { return path.endsWith(".wasm") ? new URL("vendor/" + path, document.baseURI).href : prefix + path; } },
            fireImmediately: true
          });
          decoder.kind = "zxing"; return;
        } catch (e) { console.warn("ZXing WASM failed to load", e); }
      }
      if ("BarcodeDetector" in window) {
        try { decoder.bd = new BarcodeDetector(); decoder.kind = "native"; return; } catch (e) {}
      }
      decoder.kind = "none";
      throw new Error("No barcode decoder is available in this browser.");
    })();
    return decoder.ready;
  }
  /* source: a canvas. Returns [{text, format, poly:[{x,y}x4]}] in that canvas's pixel space. */
  async function decodeCanvas(canvas, ctx, opts) {
    await initDecoder();
    opts = opts || STILL_OPTS;
    if (decoder.kind === "worker") return workerDecode(ctx.getImageData(0, 0, canvas.width, canvas.height), opts);
    if (decoder.kind === "zxing") {
      var res = await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), opts);
      return res.filter(function (r) { return r.isValid && r.text; }).map(function (r) {
        var p = r.position; return { text: r.text, format: r.format, poly: [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft] };
      });
    }
    var found = await decoder.bd.detect(canvas);
    return found.map(function (r) { return { text: r.rawValue, format: r.format, poly: r.cornerPoints }; });
  }

  /* ---------------- stage drawing ---------------- */
  var still = $("still"), sctx = still.getContext("2d", { willReadFrequently: true });
  var work = document.createElement("canvas"), wctx = work.getContext("2d", { willReadFrequently: true });
  function drawOverlay(w, h, codes) {
    var svg = $("overlay");
    svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    showOverlay(true);
    var fs = Math.max(14, Math.round(Math.min(w, h) / 32));
    var short = { mac: "MAC", sn: "S/N", cand: "S/N?", ign: "", extra: "", unk: "" };
    svg.innerHTML = codes.filter(function (c) { return c.poly; }).map(function (c) {
      var pts = c.poly.map(function (p) { return Math.round(p.x) + "," + Math.round(p.y); }).join(" ");
      var lx = Math.min.apply(null, c.poly.map(function (p) { return p.x; })), ly = Math.min.apply(null, c.poly.map(function (p) { return p.y; }));
      var lab = short[c.kind] || "";
      return '<polygon class="poly ' + c.kind + (S.sel === c.id ? " sel" : "") + '" data-id="' + c.id + '" points="' + pts + '"><title>' + esc(c.v || c.text) + '</title></polygon>' +
        (lab ? '<text class="plabel" x="' + Math.round(lx) + '" y="' + Math.max(fs, Math.round(ly - 6)) + '" font-size="' + fs + '">' + lab + '</text>' : "");
    }).join("");
  }
  /* SVG elements have no .hidden property, so toggle the attribute directly. */
  function showOverlay(on) { var o = $("overlay"); if (on) o.removeAttribute("hidden"); else o.setAttribute("hidden", ""); }
  function showPlaceholder(html) { var p = $("placeholder"); p.hidden = !html; p.innerHTML = html || ""; }
  function badge(text) { var b = $("badge"); b.hidden = !text; b.textContent = text || ""; }

  /* Decode a still picture (photo, pasted image, DS3678 frame). */
  async function processImageSource(bitmap, label) {
    stopCamera();
    var w = bitmap.width, h = bitmap.height, max = 2400, scale = Math.min(1, max / Math.max(w, h));
    still.width = Math.round(w * scale); still.height = Math.round(h * scale);
    sctx.drawImage(bitmap, 0, 0, still.width, still.height);
    still.hidden = false; $("video").hidden = true; showPlaceholder("");
    showOverlay(false); badge("Reading barcodes…");
    var items;
    try {
      items = await decodeCanvas(still, sctx);
      var a = analyze(items);
      if ((!a.mac || (!a.sn && !a.ambiguous)) && scale < 1) {
        /* Retry at full resolution: dense codes can be lost when the photo is shrunk. */
        work.width = w; work.height = h; wctx.drawImage(bitmap, 0, 0);
        var full = await decodeCanvas(work, wctx);
        if (full.length > items.length) items = full.map(function (r) { return Object.assign(r, { poly: r.poly.map(function (p) { return { x: p.x * scale, y: p.y * scale }; }) }); });
      }
    } catch (e) { badge(""); showPlaceholder("<b>Can't read barcodes here</b><span>" + esc(e.message) + "</span>"); return; }
    badge(label || "");
    processRead(items);
    S.image = { w: still.width, h: still.height };
    drawOverlay(still.width, still.height, S.codes);
  }

  /* ---------------- live camera ----------------
     Hands-free: every frame is decoded. When the same MAC + serial are read in two frames in a row, the box is saved
     and scanning carries on. A MAC that is already in the log is skipped, so the box still in view isn't logged twice.
     Only a label whose serial is unclear (first box of a new product) freezes the picture and asks. */
  var cam = { stream: null, running: false, frozen: false, busy: false, lastKey: "", streak: 0, wake: null, track: null, torch: false, fps: 0, frames: [] };
  function isLogged(mac) { return S.rows.some(function (r) { return !r.example && r.mac === mac; }); }
  async function startCamera(deviceId) {
    if (!canLiveCamera) { showCameraUnavailable(); return; }
    stopCamera();
    var size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    try {
      cam.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: Object.assign(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } }, size) });
    } catch (e) { showCameraUnavailable(e); return; }
    var v = $("video"); v.srcObject = cam.stream; v.hidden = false; still.hidden = true; showPlaceholder("");
    try { await v.play(); } catch (e) {}
    cam.track = cam.stream.getVideoTracks()[0];
    var caps = {};
    try { caps = cam.track.getCapabilities ? cam.track.getCapabilities() : {}; } catch (e) {}
    if (caps.focusMode && caps.focusMode.indexOf("continuous") >= 0) cam.track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(function () {});
    $("camTorch").hidden = !caps.torch;
    var z = $("camZoom"), zw = $("camZoomWrap");
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      z.min = caps.zoom.min; z.max = Math.min(caps.zoom.max, caps.zoom.min * 8); z.step = caps.zoom.step || 0.1;
      var saved = parseFloat(S.settings.zoom);
      z.value = saved >= z.min && saved <= z.max ? saved : caps.zoom.min;
      if (+z.value !== caps.zoom.min) cam.track.applyConstraints({ advanced: [{ zoom: +z.value }] }).catch(function () {});
      zw.hidden = false;
    } else zw.hidden = true;
    try { if (navigator.wakeLock) cam.wake = await navigator.wakeLock.request("screen"); } catch (e) {}
    listCameras();
    cam.running = true; cam.frozen = false; cam.streak = 0; cam.lastKey = "";
    $("camStart").hidden = true; $("camStop").hidden = false; $("camResume").hidden = true;
    badge("Looking for a label…");
    loop();
  }
  function stopCamera() {
    cam.running = false;
    if (cam.stream) cam.stream.getTracks().forEach(function (t) { t.stop(); });
    cam.stream = null; cam.track = null;
    try { if (cam.wake) cam.wake.release(); } catch (e) {} cam.wake = null;
    $("video").hidden = true;
    $("camStart").hidden = false; $("camStop").hidden = true; $("camResume").hidden = true; $("camTorch").hidden = true; $("camZoomWrap").hidden = true;
  }
  async function listCameras() {
    try {
      var devs = (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === "videoinput"; });
      var sel = $("camSelect"); sel.hidden = devs.length < 2;
      var curId = cam.track && cam.track.getSettings ? cam.track.getSettings().deviceId : "";
      sel.innerHTML = devs.map(function (d, i) { return '<option value="' + esc(d.deviceId) + '"' + (d.deviceId === curId ? " selected" : "") + ">" + esc(d.label || "Camera " + (i + 1)) + "</option>"; }).join("");
    } catch (e) {}
  }
  function showCameraUnavailable(err) {
    var why = !window.isSecureContext ? "Live camera needs this page on HTTPS or localhost."
      : !topLevel ? "The live camera is blocked inside the artifact viewer. Open the GitHub Pages copy instead."
      : err && err.name === "NotAllowedError" ? "Camera permission was denied. Allow it in the browser's site settings, then press Start camera."
      : err && err.name === "NotFoundError" ? "No camera was found."
      : "The camera couldn't be opened" + (err && err.message ? ": " + err.message : ".");
    showPlaceholder("<b>Camera not available</b><span>" + esc(why) + "</span>");
    badge("");
  }
  function flashSaved(text) {
    var st = $("stage"); st.classList.remove("saved"); void st.offsetWidth; st.classList.add("saved");
    var bar = $("savedBar"); bar.textContent = text; bar.hidden = false;
  }
  async function loop() {
    if (!cam.running) return;
    var v = $("video");
    if (!cam.frozen && !cam.busy && v.videoWidth) {
      cam.busy = true;
      try {
        var w = v.videoWidth, h = v.videoHeight, t0 = performance.now();
        work.width = w; work.height = h; wctx.drawImage(v, 0, 0, w, h);
        var items = await decodeCanvas(work, wctx, LIVE_OPTS);
        cam.frames.push(performance.now() - t0); if (cam.frames.length > 10) cam.frames.shift();
        if (cam.frozen || !cam.running) { cam.busy = false; return setTimeout(loop, 30); }
        var a = analyze(items);
        a.codes.forEach(function (c, i) { c.id = "live" + i; });
        drawOverlay(w, h, a.codes);
        var logged = a.mac && isLogged(a.mac.val);
        var key = a.mac && (a.sn || a.ambiguous) && !logged ? a.mac.val + "|" + (a.sn ? a.sn.val : "?") : "";
        var ms = Math.round(cam.frames.reduce(function (x, y) { return x + y; }, 0) / cam.frames.length);
        var speed = "  \u00b7 " + ms + " ms/frame";
        if (!items.length) badge("Looking for a label…" + speed);
        else if (logged) badge("Already logged " + fmtMac(a.mac.val) + ". Next box." + speed);
        else if (!a.mac) badge(items.length + " codes, no MAC yet. Get closer or zoom in." + speed);
        else if (!a.sn && !a.ambiguous) badge("MAC found, looking for the serial…" + speed);
        else badge("Hold steady…" + speed);
        if (key) {
          cam.streak = key === cam.lastKey ? cam.streak + 1 : 1; cam.lastKey = key;
          if (cam.streak >= 2) {
            cam.streak = 0;
            var pause = a.ambiguous || $("camPause").checked;
            if (pause) {
              /* Freeze on this frame so the person can see exactly what was read. */
              still.width = w; still.height = h; sctx.drawImage(work, 0, 0);
              still.hidden = false; v.hidden = true; cam.frozen = true;
            }
            var saved = processRead(items, { quiet: true });
            drawOverlay(w, h, S.codes);
            if (saved) flashSaved("Saved #" + S.rows.filter(function (r) { return !r.example; }).length + "  " + fmtMac(S.lastSaved.mac) + "  " + S.lastSaved.sn);
            if (pause) { badge(saved ? "Saved. Press Next box." : "Pick the serial below. Scanning continues after."); $("camResume").hidden = false; }
          }
        } else { cam.streak = 0; cam.lastKey = ""; }
      } catch (e) { badge(e.message); }
      cam.busy = false;
    }
    setTimeout(loop, 30);
  }
  function resumeCamera() {
    if (!cam.running) return;
    cam.frozen = false; cam.streak = 0; cam.lastKey = "";
    still.hidden = true; $("video").hidden = false; $("camResume").hidden = true; badge("Looking for a label…");
  }
  function afterManualFix() {
    if (S.image || cam.frozen) drawOverlay(still.width, still.height, S.codes);
    if (cam.frozen && S.justSaved) {
      flashSaved("Saved #" + S.rows.filter(function (r) { return !r.example; }).length + "  " + fmtMac(S.lastSaved.mac) + "  " + S.lastSaved.sn);
      $("stage").scrollIntoView({ block: "start", behavior: "smooth" });
      if (!$("camPause").checked) setTimeout(resumeCamera, 600); else badge("Saved. Press Next box.");
    }
  }

  /* ---------------- DS3678 imager helper (Server-Sent Events) ---------------- */
  var bridge = { es: null, base: "" };
  function bridgeBase() { return ($("bridgeUrl").value.trim() || (S.helperHere ? location.origin : "http://localhost:8737")).replace(/\/+$/, ""); }
  function connectBridge() {
    if (bridge.es) { bridge.es.close(); bridge.es = null; $("bridgeConnect").textContent = "Connect"; $("bridgeStatus").textContent = "Not connected"; $("bridgeShoot").hidden = true; return; }
    var base = bridgeBase(); bridge.base = base;
    S.settings.bridgeUrl = $("bridgeUrl").value.trim(); persist();
    if (!topLevel) { bridge.es = null; $("bridgeStatus").textContent = "The artifact viewer can't reach programs on this PC. Open the self-hosted copy of this page."; return; }
    try { bridge.es = new EventSource(base + "/events"); } catch (e) { $("bridgeStatus").textContent = "Bad address"; return; }
    $("bridgeStatus").textContent = "Connecting…"; $("bridgeConnect").textContent = "Disconnect";
    bridge.es.onopen = function () { $("bridgeShoot").hidden = false; };
    bridge.es.onerror = function () { $("bridgeStatus").textContent = "Can't reach the helper at " + base + ". Is it running?"; };
    bridge.es.onmessage = function (ev) {
      var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "status") $("bridgeStatus").textContent = String(msg.text || "");
      if (msg.type === "barcode" && msg.text) kbQueue(String(msg.text));
      if (msg.type === "image" && msg.data) {
        var bin = atob(msg.data), u8 = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        createImageBitmap(new Blob([u8], { type: msg.mime || "image/jpeg" })).then(function (bmp) { processImageSource(bmp, "DS3678 picture"); }, function () { toast("The helper sent an image this browser can't open."); });
      }
    };
  }

  /* ---------------- keyboard-wedge scanner ---------------- */
  var kb = { buf: "", times: [], idle: null, pending: [], burstT: null };
  function isField(el) { return el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName); }
  function kbFlush() {
    clearTimeout(kb.idle);
    var t = kb.buf.trim(); kb.buf = ""; kb.times = [];
    if (t) kbQueue(t);
  }
  function kbQueue(text) {
    kb.pending.push({ text: text, format: "", poly: null });
    clearTimeout(kb.burstT);
    kb.burstT = setTimeout(function () { var items = kb.pending; kb.pending = []; processRead(items, { keepBox: items.length === 1 }); }, BURST_MS);
  }
  document.addEventListener("keydown", function (e) {
    if (isField(document.activeElement)) return;
    /* Zebra HID sends control codes as Ctrl+letter unless Function Key Mapping is on: CR = Ctrl+M, LF = Ctrl+J, Tab = Ctrl+I. */
    var ctrlSep = e.ctrlKey && !e.altKey && /^Key[MJI]$/.test(e.code || "");
    if (e.key === "Enter" || e.key === "Tab" || ctrlSep) { if (kb.buf) { e.preventDefault(); kbFlush(); } return; }
    if (e.key === "Escape") { resetBox(); render(); return; }
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
    kb.buf += e.key; kb.times.push(performance.now());
    clearTimeout(kb.idle);
    kb.idle = setTimeout(function () {   /* no suffix configured: flush when keys came at scanner speed and stopped */
      var n = kb.times.length;
      if (n >= 4 && (kb.times[n - 1] - kb.times[0]) / (n - 1) < 35) kbFlush(); else if (n) { kb.buf = ""; kb.times = []; }
    }, 150);
  });
  $("kbInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); var v = e.target.value.trim(); e.target.value = ""; if (v) kbQueue(v); }
  });
  function updateKb() {
    var live = document.hasFocus() && !isField(document.activeElement);
    $("kbStatus").className = "pill " + (live ? "live" : "paused");
    $("kbText").textContent = live ? "Ready for scans" : document.hasFocus() ? "Paused while typing in a field" : "Click the page to receive scans";
  }
  setInterval(updateKb, 600);

  /* ---------------- source tabs ---------------- */
  var SOURCES = ["camera", "photo", "imager", "keyboard"];
  function setSource(src) {
    S.settings.source = src; persist();
    SOURCES.forEach(function (s) {
      $("tab-" + s).setAttribute("aria-selected", s === src ? "true" : "false");
      $("ctl-" + s).hidden = s !== src;
    });
    if (src !== "camera") stopCamera();
    if (!S.image || src === "camera" || src === "keyboard") {
      still.hidden = true; showOverlay(false); badge(""); S.image = null;
      var ph = {
        camera: canLiveCamera ? "<b>Live camera</b><span>Press Start camera, then fill the frame with the box label.</span>" : null,
        photo: "<b>Take a photo of the label</b><span>Get the whole label in the picture, in focus. Every barcode is read at once.</span>",
        imager: "<b>DS3678 imager</b><span>Needs the small helper program running on the PC the scanner is plugged into. See “How each source works” below.</span>",
        keyboard: "<b>Scanner in keyboard mode</b><span>Aim at the MAC and pull, then the serial. With Picklist mode on, only the code under the dot is read.</span>"
      }[src];
      if (src === "camera" && !canLiveCamera) showCameraUnavailable(); else showPlaceholder(ph);
    }
    if (src === "keyboard") updateKb();
  }
  SOURCES.forEach(function (s) { $("tab-" + s).addEventListener("click", function () { setSource(s); }); });

  /* ---------------- photo input, drop, paste ---------------- */
  function openFile(file) {
    if (!file || !/^image\//.test(file.type)) { toast("That isn't an image file."); return; }
    if (S.settings.source !== "photo") setSource("photo");
    createImageBitmap(file, { imageOrientation: "from-image" }).catch(function () { return createImageBitmap(file); })
      .then(function (bmp) { return processImageSource(bmp, file.name ? "" : "Pasted image"); }, function () { toast("This browser can't open that image."); });
  }
  $("photoInput").addEventListener("change", function (e) { var f = e.target.files[0]; e.target.value = ""; openFile(f); });
  $("stage").addEventListener("dragover", function (e) { e.preventDefault(); });
  $("stage").addEventListener("drop", function (e) { e.preventDefault(); var f = e.dataTransfer.files[0]; if (f) openFile(f); });
  document.addEventListener("paste", function (e) {
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) if (items[i].type.indexOf("image/") === 0) { e.preventDefault(); openFile(items[i].getAsFile()); return; }
  });

  /* ---------------- rendering ---------------- */
  function render() {
    var c = S.cur;
    [["mac", "slotMac", "macVal", "macMeta", "macState"], ["sn", "slotSn", "snVal", "snMeta", "snState"]].forEach(function (k) {
      var v = c[k[0]], val = $(k[2]);
      $(k[1]).classList.toggle("filled", !!v);
      val.classList.toggle("empty", !v);
      val.textContent = v ? (k[0] === "mac" ? fmtMac(v) : v) : "Not found yet";
      $(k[4]).textContent = v ? "found" : "waiting";
      $(k[3]).textContent = v && k[0] === "mac" ? "OUI " + oui(v) : (v ? v.length + " characters" : "");
    });
    $("prompt").hidden = !S.prompt; $("prompt").textContent = S.prompt;

    var labels = { mac: "MAC", sn: "Serial", ign: "Ignored", extra: "Extra", unk: "Unknown", cand: "Serial?" };
    $("codesEmpty").hidden = S.codes.length > 0;
    var order = { mac: 0, sn: 1, cand: 2, extra: 3, unk: 4, ign: 5 };
    var list = S.codes.slice().sort(function (a, b) { return (a.kind in order ? order[a.kind] : 9) - (b.kind in order ? order[b.kind] : 9); });
    $("codes").innerHTML = list.map(function (f) {
      var status = f.used === "saved" ? "saved" : f.used ? "in box" : "";
      var btns = "";
      if (!f.used && !S.justSaved) {
        if (macFromAny(f.v) && f.kind !== "mac") btns += '<button class="small" type="button" data-use="mac" data-id="' + f.id + '">Use as MAC</button>';
        if (f.kind !== "mac") {
          btns += '<button class="small" type="button" data-use="sn" data-id="' + f.id + '" title="Put this in the serial slot for this box only">Use as serial</button>';
          btns += '<button class="small' + (f.kind === "cand" ? " primary" : "") + '" type="button" data-learn="' + f.id + '" title="Use it now and recognize this serial format from now on">Learn as serial</button>';
        }
      }
      var sub = [f.format, status, f.note].filter(Boolean).join(" · ");
      return '<li id="code-' + f.id + '" class="' + (S.sel === f.id ? "sel" : "") + '"><span class="chip ' + f.kind + '">' + labels[f.kind] + '</span>' +
        '<div style="min-width:0"><div class="raw">' + esc(f.v || f.text) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : "") + '</div>' +
        '<div class="btns">' + btns + '</div></li>';
    }).join("");

    var real = S.rows.filter(function (r) { return !r.example; });
    var dups = real.filter(function (r) { return r.dupMac || r.dupSn; }).length;
    $("stats").innerHTML = real.length ? "<span><b>" + real.length + "</b> boxes</span>" + (dups ? "<span><b>" + dups + "</b> duplicates</span>" : "") : "<span>Showing example rows</span>";
    var total = S.rows.length;
    $("rows").innerHTML = S.rows.map(function (r, i) {
      var flags = (r.example ? '<span class="chip ex">Example</span>' : "") +
        (r.dupMac ? ' <span class="chip dup">Dup MAC</span>' : "") + (r.dupSn ? ' <span class="chip dup">Dup S/N</span>' : "");
      return '<tr class="' + (r.example ? "example" : "") + (r.fresh ? " new" : "") + '">' +
        '<td class="num">' + (total - i) + '</td>' +
        '<td class="copy" data-copy="' + esc(r.mac ? fmtMac(r.mac) : "") + '" title="Click to copy">' + (r.mac ? esc(fmtMac(r.mac)) : '<span style="color:var(--muted)">none</span>') + '</td>' +
        '<td class="copy" data-copy="' + esc(r.sn || "") + '" title="Click to copy">' + (r.sn ? esc(r.sn) : '<span style="color:var(--muted)">none</span>') + '</td>' +
        '<td class="num">' + fmtTime(r.t) + '</td><td>' + flags + '</td>' +
        '<td class="acts"><button class="small" type="button" data-swap="' + r.id + '">Swap</button><button class="small danger" type="button" data-del="' + r.id + '">Delete</button></td></tr>';
    }).join("");
    S.rows.forEach(function (r) { delete r.fresh; });
  }
  function selectCode(id) {
    S.sel = id; render(); afterManualFix();
    var li = $("code-" + id); if (li) li.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  /* ---------------- events ---------------- */
  $("overlay").addEventListener("click", function (e) {
    var p = e.target.closest("polygon[data-id]"); if (!p) return;
    var id = p.dataset.id; var c = S.codes.find(function (x) { return String(x.id) === id; });
    if (c) selectCode(c.id);
  });
  $("codes").addEventListener("click", function (e) {
    var l = e.target.closest("button[data-learn]");
    var find = function (id) { return S.codes.find(function (x) { return String(x.id) === id; }); };
    if (l) { var lf = find(l.dataset.learn); if (lf) { learnSerial(lf); render(); afterManualFix(); } return; }
    var b = e.target.closest("button[data-use]");
    if (b) {
      var f = find(b.dataset.id); if (!f) return;
      var kind = b.dataset.use;
      if (kind === "sn") S.codes.forEach(function (x) { if (x !== f && x.kind === "cand") { x.kind = "ign"; x.note = "not the serial"; } });
      S.prompt = ""; f.kind = kind; f.note = "set by you";
      assign(kind, kind === "mac" ? macFromAny(f.v) : f.v, f);
      render(); afterManualFix(); return;
    }
    var li = e.target.closest("li[id^=code-]"); if (li) selectCode(isNaN(+li.id.slice(5)) ? li.id.slice(5) : +li.id.slice(5));
  });
  $("rows").addEventListener("click", function (e) {
    var td = e.target.closest("td[data-copy]");
    if (td && td.dataset.copy) { copy(td.dataset.copy, "Copied " + td.dataset.copy); return; }
    var sw = e.target.closest("button[data-swap]"), del = e.target.closest("button[data-del]");
    if (sw) {
      var r = S.rows.find(function (x) { return x.id === sw.dataset.swap; });
      if (r) { var newMac = r.sn ? macFromAny(r.sn) : null;
        if (r.sn && !newMac) { toast("The serial isn't a valid MAC, so they can't be swapped"); return; }
        r.sn = r.mac || null; r.mac = newMac; persist(); render(); }
    }
    if (del) {
      if (del.dataset.armed) { S.rows = S.rows.filter(function (x) { return x.id !== del.dataset.del; }); persist(); render(); toast("Row deleted"); }
      else { del.dataset.armed = "1"; del.textContent = "Confirm"; setTimeout(function () { if (del.isConnected) { delete del.dataset.armed; del.textContent = "Delete"; } }, 3000); }
    }
  });
  $("swapCur").addEventListener("click", function () {
    var c = S.cur, m = c.sn ? macFromAny(c.sn) : null;
    if (c.sn && !m) { toast("The serial isn't a valid MAC, so they can't be swapped"); return; }
    var sn = c.mac; c.mac = m; c.sn = sn; render();
  });
  $("saveCur").addEventListener("click", function () { if (!S.cur.mac && !S.cur.sn) { toast("Nothing found yet"); return; } commit(); render(); afterManualFix(); });
  $("clearCur").addEventListener("click", function () { resetBox(); render(); });
  $("camStart").addEventListener("click", function () { startCamera(); });
  $("camStop").addEventListener("click", function () { stopCamera(); showPlaceholder("<b>Camera stopped</b><span>Press Start camera to continue.</span>"); still.hidden = true; showOverlay(false); badge(""); });
  $("camResume").addEventListener("click", resumeCamera);
  $("camSelect").addEventListener("change", function (e) { startCamera(e.target.value); });
  $("camZoom").addEventListener("input", function (e) {
    S.settings.zoom = e.target.value; persist();
    if (cam.track) cam.track.applyConstraints({ advanced: [{ zoom: +e.target.value }] }).catch(function () {});
  });
  $("camPause").checked = !!S.settings.camPause;
  $("camPause").addEventListener("change", function (e) { S.settings.camPause = e.target.checked; persist(); });
  $("camTorch").addEventListener("click", function () {
    if (!cam.track) return; cam.torch = !cam.torch;
    cam.track.applyConstraints({ advanced: [{ torch: cam.torch }] }).catch(function () { toast("This camera's light can't be controlled"); });
  });
  $("bridgeConnect").addEventListener("click", connectBridge);
  $("bridgeShoot").addEventListener("click", function () {
    fetch(bridge.base + "/capture", { method: "POST" }).then(function (r) { return r.json(); })
      .then(function (j) { if (!j.ok) toast(j.message || "The scanner didn't take a picture."); }, function () { toast("Can't reach the helper."); });
  });
  $("bridgeUrl").value = S.settings.bridgeUrl;
  /* Served by the Scan Station helper? Then the helper is this page's own origin: connect without asking. */
  if (topLevel && /^https?:$/.test(location.protocol)) {
    fetch("status", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j || !j.helper) return;
      S.helperHere = true;
      $("bridgeUrl").value = ""; $("bridgeUrl").placeholder = "This computer (" + location.host + ")";
      if (S.settings.source === "imager" && !bridge.es) connectBridge();
    }).catch(function () {});
  }

  /* ---------------- export ---------------- */
  function realRows() { return S.rows.filter(function (r) { return !r.example; }).slice().reverse(); }
  function csvCell(s) { s = s == null ? "" : String(s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function build(sep) {
    var rows = realRows(); if (!rows.length) return null;
    var cell = sep === "," ? csvCell : function (s) { return s == null ? "" : String(s); };
    return ["MAC", "Serial", "Scanned"].join(sep) + "\n" + rows.map(function (r) { return [fmtMac(r.mac), r.sn || "", isoLocal(r.t)].map(cell).join(sep); }).join("\n");
  }
  function copy(text, msg) {
    if (!text) { toast("No scanned boxes yet. Example rows aren't exported."); return; }
    var box = $("copybox");
    var fallback = function () { box.hidden = false; box.value = text; box.focus(); box.select(); toast("Press Ctrl+C to copy the selected text"); };
    try { navigator.clipboard.writeText(text).then(function () { box.hidden = true; toast(msg); }, fallback); } catch (e) { fallback(); }
  }
  $("copyTsv").addEventListener("click", function () { copy(build("\t"), "Copied. Paste into Excel or Sheets."); });
  $("copyCsv").addEventListener("click", function () { copy(build(","), "Copied as CSV"); });
  $("copyMacs").addEventListener("click", function () { var r = realRows().filter(function (x) { return x.mac; }); copy(r.length ? r.map(function (x) { return fmtMac(x.mac); }).join("\n") : null, "Copied " + r.length + " MACs"); });
  $("copySns").addEventListener("click", function () { var r = realRows().filter(function (x) { return x.sn; }); copy(r.length ? r.map(function (x) { return x.sn; }).join("\n") : null, "Copied " + r.length + " serials"); });
  if (topLevel) {
    $("dlCsv").hidden = false;
    $("dlCsv").addEventListener("click", function () {
      var t = build(","); if (!t) { toast("No scanned boxes yet"); return; }
      var a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([t], { type: "text/csv" }));
      a.download = "mac-serial-" + isoLocal(Date.now()).replace(/[: ]/g, "-") + ".csv"; a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    });
  }
  $("clearAll").addEventListener("click", function () {
    var b = $("clearAll");
    if (b.dataset.armed) { S.rows = []; persist(); render(); delete b.dataset.armed; b.textContent = "Clear all"; toast("Log cleared"); }
    else { b.dataset.armed = "1"; b.textContent = "Click again to clear " + realRows().length + " rows"; setTimeout(function () { delete b.dataset.armed; b.textContent = "Clear all"; }, 3000); }
  });

  /* ---------------- settings ---------------- */
  ["macFormat", "caseSel", "num12", "snPat", "ignPat", "prefixes", "sound", "dupBlock", "ignRetail"].forEach(function (k) {
    var el = $(k);
    if (el.type === "checkbox") el.checked = !!S.settings[k]; else el.value = S.settings[k];
    el.addEventListener(el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input", function () {
      S.settings[k] = el.type === "checkbox" ? el.checked : el.value;
      if (k === "snPat" || k === "ignPat") el.classList.toggle("invalid", safeRe(el.value) === undefined);
      persist(); render();
    });
  });

  /* ---------------- start ---------------- */
  render();
  var hashSrc = location.hash.slice(1);
  setSource(SOURCES.indexOf(hashSrc) >= 0 ? hashSrc : SOURCES.indexOf(S.settings.source) >= 0 ? S.settings.source : (canLiveCamera && topLevel ? "camera" : "photo"));
  initDecoder().catch(function () {});
  window.__scanStation = { processRead: processRead, decodeCanvas: decodeCanvas, state: S };
})();
