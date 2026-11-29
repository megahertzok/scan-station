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
    var snMatch = (snRe ? snRe.test(v) : false) || layouts().some(function (L) { var r = safeRe(L.re); return r && r.test(v); });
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
    return { kind: "sn", val: v, v: v };
  }
  function polyY(c) { return c.poly ? Math.min.apply(null, c.poly.map(function (p) { return p.y; })) : 0; }
  function layouts() { return Array.isArray(S.settings.layouts) ? S.settings.layouts : (S.settings.layouts = []); }
  var MIN_SN = 5;   /* nothing shorter is a serial number: country codes, quantities, revisions */

  /* ---- label geometry ----
     Positions are measured in the MAC barcode's own frame: origin at its centre, x along its bars' reading
     direction, both axes scaled by its length. That frame moves, scales and turns with the label, so a serial
     that sits "half a MAC-width below the MAC" stays there whether the camera is near, far or tilted. */
  function centroid(poly) { var x = 0, y = 0; poly.forEach(function (p) { x += p.x; y += p.y; }); return { x: x / poly.length, y: y / poly.length }; }
  function relPos(macPoly, poly) {
    var ex = { x: macPoly[1].x - macPoly[0].x, y: macPoly[1].y - macPoly[0].y }, w2 = ex.x * ex.x + ex.y * ex.y;
    if (!w2) return null;
    var o = centroid(macPoly), c = centroid(poly), d = { x: c.x - o.x, y: c.y - o.y };
    var len = Math.hypot(poly[1].x - poly[0].x, poly[1].y - poly[0].y) / Math.sqrt(w2);
    return { u: (d.x * ex.x + d.y * ex.y) / w2, v: (-d.x * ex.y + d.y * ex.x) / w2, w: len };
  }
  var POS_TOL = 0.6;   /* in MAC-barcode lengths */
  function posFits(L, mac, c) {
    if (!L.pos) return { ok: true, d: 1 };
    if (!mac || !mac.poly || !c.poly) return { ok: !c.poly, d: 1 };   /* keyboard reads have no position */
    var p = relPos(mac.poly, c.poly); if (!p) return { ok: false };
    var d = Math.hypot(p.u - L.pos.u, p.v - L.pos.v);
    var sizeOk = !L.pos.w || !p.w || Math.abs(Math.log(p.w / L.pos.w)) < 0.55;
    return { ok: d <= POS_TOL && sizeOk, d: d };
  }
  /* Pick the serial among the non-MAC codes using the trained layouts. Never guesses on an untrained label. */
  function resolveSerial(mac, sns, aimed) {
    if (!sns.length) return {};
    var best = null;
    layouts().forEach(function (L) {
      var re = safeRe(L.re); if (!re) return;
      sns.forEach(function (c) {
        if (!re.test(c.v)) return;
        if (L.fmt && c.format && L.fmt !== c.format) return;
        var f = posFits(L, mac, c); if (!f.ok) return;
        if (!best || f.d < best.d) best = { c: c, L: L, d: f.d };
      });
    });
    if (best) return { sn: best.c, layout: best.L };
    var manual = safeRe(S.settings.snPat);
    if (manual) { var m = sns.filter(function (c) { return manual.test(c.v); }); if (m.length) return { sn: m[0] }; }
    if (aimed) return { sn: sns[0] };   /* keyboard scanner: the person aimed at this one code */
    /* A MAC from a product we've trained: the serial just wasn't read in this frame. Wait instead of asking. */
    var oui = mac ? mac.val.slice(0, 6) : "";
    if (oui && layouts().some(function (L) { return (L.ouis || []).indexOf(oui) >= 0; })) return { waiting: true };
    return { ask: true };
  }
  /* Sort a list of reads without changing anything. Used by the live camera to decide whether a frame is good. */
  function analyze(items, opts) {
    opts = opts || {};
    var macs = [], seen = {};
    var out = items.filter(function (it) { var k = it.text + "|" + (it.format || ""); if (seen[k]) return false; seen[k] = 1; return true; })
      .map(function (it) { var c = classify(it.text, it.format); return Object.assign({}, it, { kind: c.kind, val: c.val, v: c.v, note: c.why || "", weak: !!c.weak }); });
    /* Top of the label first, so "the first MAC" is stable from frame to frame. */
    out.sort(function (a, b) { return polyY(a) - polyY(b); });
    /* An all-digit "MAC" next to a real one (letters or separators) is really a numeric serial. */
    if (out.some(function (c) { return c.kind === "mac" && !c.weak; }))
      out.forEach(function (c) { if (c.kind === "mac" && c.weak) { c.kind = "sn"; c.val = c.v; c.weak = false; } });
    out.forEach(function (c) { if (c.kind === "sn" && c.v.length < MIN_SN) { c.kind = "ign"; c.note = "too short to be a serial"; } });
    out.forEach(function (c) { if (c.kind === "mac") macs.push(c); });
    var distinctMacs = macs.filter(function (m, i) { return macs.findIndex(function (x) { return x.val === m.val; }) === i; });
    var mac = distinctMacs[0] || null;
    var sns = out.filter(function (c) { return c.kind === "sn"; });
    var r = resolveSerial(mac, sns, !!opts.aimed && out.length === 1);
    return { codes: out, macs: distinctMacs, sns: sns, mac: mac, sn: r.sn || null, layout: r.layout || null,
             ambiguous: !!r.ask, waiting: !!r.waiting };
  }

  /* ---------------- processing a read ---------------- */
  var codeSeq = 0;
  function processRead(items, opts) {
    opts = opts || {};
    var keepBox = opts.keepBox;
    var a = analyze(items, { aimed: keepBox });          /* keyboard picklist: one code per pull, keep the other slot */
    if (!keepBox) S.cur = { mac: null, sn: null };
    S.prompt = ""; S.justSaved = false; S.sel = null;
    a.codes.forEach(function (c) { c.id = ++codeSeq; c.used = false; });
    a.macs.slice(1).forEach(function (m) { m.kind = "extra"; m.note = "second MAC on the label; using the first one"; });
    a.codes.forEach(function (c) { if (c.kind === "mac" && a.macs.indexOf(c) < 0 && c !== a.mac) { c.kind = "extra"; c.note = "same MAC repeated"; } });
    if (a.sn) a.sns.forEach(function (s) { if (s !== a.sn) { s.kind = "ign"; s.note = a.layout ? "not where the trained layout puts the serial" : "not the serial"; } });
    else if (!a.ambiguous) a.sns.forEach(function (s) { s.kind = "ign"; s.note = "doesn't match a trained layout"; });
    if (a.ambiguous) {
      a.sns.forEach(function (s) { s.kind = "cand"; s.note = "could be the serial"; });
      S.prompt = "New label layout. Tap the serial number's outline on the picture, or press \u201cThis is the serial\u201d below. The page remembers where it sits, so you only do this once per layout.";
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
  /* With a known position the format can be loose (length and character kind); position does the rest.
     Without one (keyboard scanner) keep the stricter shape, including any letter prefix. */
  function loosePattern(v) {
    var s = v.toUpperCase();
    if (/^\d+$/.test(s)) return "^\\d{" + s.length + "}$";
    if (/^[A-Z0-9]+$/.test(s)) return "^[A-Z0-9]{" + s.length + "}$";
    return learnPattern(v);
  }
  function teachLayout(f) {
    var mac = S.codes.find(function (c) { return c.kind === "mac" && c.used; }) || S.codes.find(function (c) { return c.kind === "mac"; });
    var pos = mac && mac.poly && f.poly ? relPos(mac.poly, f.poly) : null;
    var re = pos ? loosePattern(f.v) : learnPattern(f.v);
    var macHex = mac ? macFromAny(mac.v) : null, oui = macHex ? macHex.slice(0, 6) : "";
    var same = layouts().find(function (L) {
      return L.re === re && (L.fmt || "") === (f.format || "") && !L.pos === !pos && (!pos || Math.hypot(L.pos.u - pos.u, L.pos.v - pos.v) <= POS_TOL);
    });
    if (same) { if (oui && (same.ouis || (same.ouis = [])).indexOf(oui) < 0) same.ouis.push(oui); }
    else layouts().push({ id: Date.now().toString(36), re: re, fmt: f.format || "", pos: pos ? { u: +pos.u.toFixed(3), v: +pos.v.toFixed(3), w: +pos.w.toFixed(3) } : null,
                         ouis: oui ? [oui] : [], example: f.v, created: Date.now() });
    persist(); renderLayouts();
    S.codes.forEach(function (x) { if (x !== f && (x.kind === "cand" || x.kind === "sn")) { x.kind = "ign"; x.note = "not the serial"; } });
    S.prompt = "";
    f.kind = "sn"; f.note = "taught as the serial";
    assign("sn", f.v, f);
    toast(same ? "Added this MAC range to an existing layout." : "Layout saved. Boxes like this are now read automatically.");
    afterManualFix();
  }
  function describeLayout(L) {
    var shape = /\\d\{(\d+)\}\$$/.test(L.re) && L.re.indexOf("A-Z") < 0 ? "digits" : "letters and digits";
    var n = (L.example || "").length;
    var where = "";
    if (L.pos) {
      var h = Math.abs(L.pos.u) < 0.25 ? "" : L.pos.u > 0 ? "right" : "left";
      var vv = Math.abs(L.pos.v) < 0.1 ? "" : L.pos.v > 0 ? "below" : "above";
      where = (vv && h ? vv + " and to the " + h + " of" : vv ? vv : h ? "to the " + h + " of" : "next to") + " the MAC";
    } else where = "no position (taught from the keyboard scanner)";
    return { title: "Serial like " + L.example, detail: n + " " + shape + (L.fmt ? ", " + L.fmt : "") + ", " + where +
             ((L.ouis || []).length ? " \u00b7 MAC starts " + L.ouis.map(function (o) { return o.match(/.{2}/g).join(":"); }).join(", ") : "") };
  }
  function renderLayouts() {
    var list = layouts(), el = $("layouts");
    $("layoutsEmpty").hidden = list.length > 0;
    el.innerHTML = list.map(function (L) {
      var d = describeLayout(L);
      return '<li><div style="min-width:0"><div class="raw">' + esc(d.title) + '</div><div class="sub">' + esc(d.detail) + '</div></div>' +
        '<button class="small danger" type="button" data-forget="' + esc(L.id) + '">Forget</button></li>';
    }).join("");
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
        var pre = analyze(items);
        if (items.length && (!pre.mac || (!pre.sn && !pre.ambiguous))) {
          /* Something is missing: look again at just the label area, magnified, to catch small or thin barcodes. */
          var more = await decodeRegion(work, items, 2);
          var have = {}; items.forEach(function (it) { have[it.text] = 1; });
          more.forEach(function (it) { if (!have[it.text]) { items.push(it); have[it.text] = 1; } });
        }
        cam.frames.push(performance.now() - t0); if (cam.frames.length > 10) cam.frames.shift();
        if (cam.frozen || !cam.running) { cam.busy = false; return setTimeout(loop, 30); }
        var a = analyze(items);
        a.codes.forEach(function (c, i) { c.id = "live" + i; });
        drawOverlay(w, h, a.codes);
        var logged = a.mac && isLogged(a.mac.val);
        /* An untrained label is only asked about once the same set of codes has been seen in 3 frames,
           so a frame where the serial simply didn't decode doesn't trigger a question. */
        var key = a.mac && (a.sn || a.ambiguous) && !logged ? a.mac.val + "|" + (a.sn ? a.sn.val : "?" + a.sns.map(function (c) { return c.v; }).sort().join(",")) : "";
        var ms = Math.round(cam.frames.reduce(function (x, y) { return x + y; }, 0) / cam.frames.length);
        var speed = "  \u00b7 " + ms + " ms/frame";
        if (!items.length) badge("Looking for a label…" + speed);
        else if (logged) badge("Already logged " + fmtMac(a.mac.val) + ". Next box." + speed);
        else if (!a.mac) badge(items.length + " codes, no MAC yet. Get closer or zoom in." + speed);
        else if (!a.sn && !a.ambiguous) badge("MAC found, looking for the serial" + (a.waiting ? " where this layout puts it" : "") + "…" + speed);
        else if (a.ambiguous) badge("New label layout. Hold steady…" + speed);
        else badge("Hold steady…" + speed);
        if (key) {
          cam.streak = key === cam.lastKey ? cam.streak + 1 : 1; cam.lastKey = key;
          if (cam.streak >= (a.ambiguous ? 3 : 2)) {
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
            if (pause) { badge(saved ? "Saved. Press Next box." : "Tap the serial number's outline. Scanning continues after."); $("camResume").hidden = false; }
          }
        } else { cam.streak = 0; cam.lastKey = ""; }
      } catch (e) { badge(e.message); }
      cam.busy = false;
    }
    setTimeout(loop, 30);
  }
  var zoomCanvas = document.createElement("canvas"), zctx = zoomCanvas.getContext("2d", { willReadFrequently: true });
  async function decodeRegion(src, items, scale) {
    var xs = [], ys = [];
    items.forEach(function (it) { (it.poly || []).forEach(function (p) { xs.push(p.x); ys.push(p.y); }); });
    if (!xs.length) return [];
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs), y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    var padX = (x1 - x0) * 0.35 + 40, padY = (y1 - y0) * 0.6 + 40;
    x0 = Math.max(0, x0 - padX); y0 = Math.max(0, y0 - padY); x1 = Math.min(src.width, x1 + padX); y1 = Math.min(src.height, y1 + padY);
    var w = x1 - x0, h = y1 - y0;
    scale = Math.min(scale, Math.sqrt(4e6 / Math.max(1, w * h)));   /* keep it under ~4 megapixels */
    if (scale <= 1.05) return [];
    zoomCanvas.width = Math.round(w * scale); zoomCanvas.height = Math.round(h * scale);
    zctx.imageSmoothingQuality = "high";
    zctx.drawImage(src, x0, y0, w, h, 0, 0, zoomCanvas.width, zoomCanvas.height);
    var res = await decodeCanvas(zoomCanvas, zctx, LIVE_OPTS);
    return res.map(function (r) { return Object.assign(r, { poly: r.poly.map(function (p) { return { x: p.x / scale + x0, y: p.y / scale + y0 }; }) }); });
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
          btns += '<button class="small' + (f.kind === "cand" ? " primary" : "") + '" type="button" data-learn="' + f.id + '" title="Save this box and remember where the serial sits on this label">This is the serial</button>';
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
    if (!c) return;
    /* While a new layout is being taught, tapping an outline answers the question directly. */
    if (S.prompt && c.kind !== "mac" && !c.used) { teachLayout(c); render(); return; }
    selectCode(c.id);
  });
  $("codes").addEventListener("click", function (e) {
    var l = e.target.closest("button[data-learn]");
    var find = function (id) { return S.codes.find(function (x) { return String(x.id) === id; }); };
    if (l) { var lf = find(l.dataset.learn); if (lf) { teachLayout(lf); render(); } return; }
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
  /* v2: serial formats are learned per label layout. Drop the single global pattern the old version learned. */
  if (!S.settings.layoutsV2) { S.settings.layoutsV2 = true; S.settings.snPat = ""; $("snPat").value = ""; persist(); }
  $("layouts").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-forget]"); if (!b) return;
    if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Confirm"; setTimeout(function () { if (b.isConnected) { delete b.dataset.armed; b.textContent = "Forget"; } }, 3000); return; }
    S.settings.layouts = layouts().filter(function (L) { return L.id !== b.dataset.forget; }); persist(); renderLayouts(); toast("Layout forgotten");
  });
  renderLayouts();
  render();
  var hashSrc = location.hash.slice(1);
  setSource(SOURCES.indexOf(hashSrc) >= 0 ? hashSrc : SOURCES.indexOf(S.settings.source) >= 0 ? S.settings.source : (canLiveCamera && topLevel ? "camera" : "photo"));
  initDecoder().catch(function () {});
  window.__scanStation = { processRead: processRead, decodeCanvas: decodeCanvas, state: S };
})();
