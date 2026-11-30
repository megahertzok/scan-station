/* MAC & Serial Scan Station
   Every source (phone or web camera, Zebra SNAPI imager through the helper, keyboard-wedge scanner) produces a
   list of barcodes. Codes are grouped per label, sorted into MAC / serial / model / BLE MAC using trained label
   layouts, and each device is logged once. Everything is stored in this browser only. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  /* Release version, taken from this script's own URL (index.html loads app.js?v=...). */
  var VER = (function () { try { return new URL(document.currentScript.src).searchParams.get("v") || ""; } catch (e) { return ""; } })();
  /* A cached page from another release would be missing elements this script needs. Reload once to get a matching pair. */
  if (!$("source") || !$("batchName") || !$("teachNow") || !$("undoBtn") || !$("layoutsLib")) {
    try { if (!sessionStorage.getItem("scan-station-reloaded")) { sessionStorage.setItem("scan-station-reloaded", "1"); location.reload(); } } catch (e) {}
    return;
  }
  try { sessionStorage.removeItem("scan-station-reloaded"); } catch (e) {}

  var STORE = "macsn-station-v1";
  var BURST_MS = 400;

  /* ---------------- state ---------------- */
  var defaults = {
    macFormat: "colon", caseSel: "upper", num12: "ignore", snPat: "",
    ignPat: "^\\d{8}$|^\\d{13,14}$",
    prefixes: "MAC:, MAC ID:, MAC Address:, S/N:, SN:, Serial:, Serial No:, Serial Number:",
    sound: true, dupBlock: false, ignRetail: true, captureBle: true, excelSafe: true, photos: false,
    source: "", bridgeUrl: "", batch: "", layouts: [], layoutsV2: true, started: false
  };
  /* The settings that travel in a setup file (with the trained layouts). */
  var SETUP_KEYS = ["macFormat", "caseSel", "num12", "snPat", "ignPat", "prefixes", "sound", "dupBlock", "ignRetail", "captureBle", "excelSafe", "photos"];
  var EXAMPLES = [
    { id: "ex1", mac: "001A2B3C4D5E", sn: "FDO2418A1KQ", model: "", ble: "", t: Date.now() - 180000, example: true },
    { id: "ex2", mac: "001A2B3C4D9F", sn: "FDO2418A1KR", model: "", ble: "", t: Date.now() - 120000, example: true },
    { id: "ex3", mac: "001A2B3C4E03", sn: "FDO2418A1KT", model: "", ble: "", t: Date.now() - 60000, example: true }
  ];
  function blank() { return { mac: null, sn: null, model: "", ble: "" }; }
  var S = { settings: Object.assign({}, defaults), rows: [], cur: blank(), codes: [], prompt: "", teach: null, sel: null,
            justSaved: false, lastSaved: null, undo: null, editId: null, view: "" };
  function load() {
    try {
      var saved = JSON.parse(localStorage.getItem(STORE) || "null");
      if (saved) {
        if (saved.settings) S.settings = Object.assign({}, defaults, saved.settings);
        if (Array.isArray(saved.rows)) S.rows = saved.rows.filter(function (r) { return r && !r.example; });
        if (S.rows.length) S.settings.started = true;
      }
    } catch (e) {}
  }
  load();
  S.view = S.settings.batch || "";

  /* Everything is kept in this browser's localStorage on this device: no server, nothing shared.
     If the browser refuses to store (private window, storage full or blocked), say so loudly. */
  function persist() {
    try { localStorage.setItem(STORE, JSON.stringify({ settings: S.settings, rows: S.rows })); S.storageBroken = false; }
    catch (e) { S.storageBroken = true; }
  }
  var askedPersist = false;
  function askPersistentStorage() {
    if (askedPersist || !navigator.storage || !navigator.storage.persist) return;
    askedPersist = true;
    navigator.storage.persist().then(function () {}, function () {});
  }
  /* Another tab of this page changed the log: adopt it, so the two can't overwrite each other. */
  window.addEventListener("storage", function (e) {
    if (e.key !== STORE || !e.newValue) return;
    load(); syncSettingsUI(); renderLayouts(); render(); toast("The log was updated from another tab");
  });

  var topLevel = false; try { topLevel = window.top === window.self; } catch (e) {}
  var canLiveCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && window.isSecureContext;
  var isLocalhost = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

  /* ---------------- helpers ---------------- */
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function plural(n, word) { return n + " " + word + (n === 1 ? "" : "s"); }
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
  function ouiText(hex) { return hex.slice(0, 6).toUpperCase().match(/.{2}/g).join(":"); }
  function fmtTime(t) { return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  function isoLocal(t) { var d = new Date(t), z = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + ":" + z(d.getMinutes()) + ":" + z(d.getSeconds()); }
  function safeRe(src) { if (!src) return null; try { return new RegExp(src, "i"); } catch (e) { return undefined; } }
  var toastT;
  function toast(msg) { var el = $("toast"); el.textContent = msg; el.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(function () { el.classList.remove("show"); }, 2600); }
  function macFromAny(v) { var h = String(v).replace(/[:\-.\s]/g, ""); return /^[0-9a-f]{12}$/i.test(h) ? h.toUpperCase() : null; }
  function isRetail(fmt) { return !!fmt && /^(UPC|EAN|ISBN)/i.test(String(fmt).replace(/[\s-]/g, "")); }
  function realRows() { return S.rows.filter(function (r) { return !r.example; }); }
  function inView(r) { return S.view === "*" || (r.batch || "") === S.view; }
  function viewRows() { return realRows().filter(inView); }                      /* newest first */
  function viewChrono() { return viewRows().slice().reverse(); }
  function isLogged(mac) { return S.rows.some(function (r) { return r.mac === mac; }); }

  /* ---- sound and vibration. iOS only plays sound from an AudioContext started inside a tap. ---- */
  var actx = null;
  function unlockAudio() {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === "suspended") actx.resume(); } catch (e) {}
  }
  document.addEventListener("pointerdown", unlockAudio, true);
  document.addEventListener("keydown", unlockAudio, true);
  function feedback(kind) {
    if (!S.settings.sound) return;
    try { if (navigator.vibrate) navigator.vibrate(kind === "ok" ? 70 : [50, 60, 50]); } catch (e) {}
    try {
      if (!actx) return;
      if (actx.state === "suspended") actx.resume();
      var notes = kind === "ok" ? [880, 1320] : kind === "dup" ? [330, 220, 330] : [440];
      notes.forEach(function (f, i) {
        var o = actx.createOscillator(), g = actx.createGain(), t0 = actx.currentTime + i * 0.09;
        o.type = "square"; o.frequency.value = f; g.gain.setValueAtTime(0.07, t0); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.08);
        o.connect(g); g.connect(actx.destination); o.start(t0); o.stop(t0 + 0.09);
      });
    } catch (e) {}
  }

  /* ---------------- classification ---------------- */
  function layouts() { return Array.isArray(S.settings.layouts) ? S.settings.layouts : (S.settings.layouts = []); }
  var MIN_SN = 5;   /* nothing shorter is a serial number: country codes, quantities, revisions */
  function stripPrefixes(v) {
    var list = S.settings.prefixes.split(",").map(function (s) { return s.trim(); }).filter(Boolean)
      .sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < list.length; i++) if (v.toLowerCase().indexOf(list[i].toLowerCase()) === 0) return v.slice(list[i].length).trim();
    return v;
  }
  /* A MAC prefix we have already seen as a MAC: from a trained layout or from the log. */
  function knownOui(hex) {
    var o = hex.slice(0, 6).toUpperCase();
    return layouts().some(function (L) { return (L.ouis || []).indexOf(o) >= 0 || (L.bleOuis || []).indexOf(o) >= 0; }) ||
           S.rows.some(function (r) { return r.mac && r.mac.slice(0, 6) === o; });
  }
  function classify(raw, format) {
    var v = stripPrefixes(String(raw).trim());
    if (format && S.settings.ignRetail && isRetail(format)) return { kind: "ign", val: v, v: v, why: "product barcode (" + format + ")" };
    var ign = safeRe(S.settings.ignPat), snRe = safeRe(S.settings.snPat);
    var hex = v.replace(/[:\-.\s]/g, ""), hasSep = hex.length !== v.replace(/\s/g, "").length;
    if (/^[0-9a-f]{12}$/i.test(hex)) {
      if (hasSep || /[a-f]/i.test(hex) || knownOui(hex)) return { kind: "mac", val: hex.toUpperCase(), v: v };
      /* 12 digits only: could be a MAC, a numeric serial (some vendors use 12 digits) or a UPC-A. */
      var snMatch = (snRe ? snRe.test(v) : false) || layouts().some(function (L) { var r = safeRe(L.re); return r && r.test(v); });
      if (snMatch) return { kind: "sn", val: v, v: v };
      if (format && !isRetail(format)) return { kind: "mac", val: hex, v: v, weak: true };
      var n = S.settings.num12;
      if (n === "mac") return { kind: "mac", val: hex, v: v, weak: true };
      if (n === "sn") return { kind: "sn", val: v, v: v };
      return { kind: "ign", val: v, v: v, why: "12-digit number, likely a UPC" };
    }
    /* The ignore pattern is for keyboard reads, which carry no barcode type. From images, product barcodes are
       recognised by type instead, so an all-digit serial in a Code 128 barcode (e.g. 13 digits) is kept. */
    if (ign && ign.test(v) && (!format || isRetail(format))) return { kind: "ign", val: v, v: v, why: "matches the ignore pattern" };
    return { kind: "sn", val: v, v: v };
  }

  /* ---- label geometry ----
     Positions are measured in the MAC barcode's own frame: origin at its centre, x along its bars' reading
     direction, both axes scaled by its length. That frame moves, scales and turns with the label, so a serial
     that sits "half a MAC-width below the MAC" stays there whether the camera is near, far or tilted. */
  function polyY(c) { return c.poly ? Math.min.apply(null, c.poly.map(function (p) { return p.y; })) : 0; }
  function centroid(poly) { var x = 0, y = 0; poly.forEach(function (p) { x += p.x; y += p.y; }); return { x: x / poly.length, y: y / poly.length }; }
  function barLen(poly) { return Math.hypot(poly[1].x - poly[0].x, poly[1].y - poly[0].y) || 1; }
  function relPos(macPoly, poly) {
    var ex = { x: macPoly[1].x - macPoly[0].x, y: macPoly[1].y - macPoly[0].y }, w2 = ex.x * ex.x + ex.y * ex.y;
    if (!w2) return null;
    var o = centroid(macPoly), c = centroid(poly), d = { x: c.x - o.x, y: c.y - o.y };
    return { u: (d.x * ex.x + d.y * ex.y) / w2, v: (-d.x * ex.y + d.y * ex.x) / w2, w: barLen(poly) / Math.sqrt(w2) };
  }
  function roundPos(p) { return p ? { u: +p.u.toFixed(3), v: +p.v.toFixed(3), w: +p.w.toFixed(3) } : null; }
  var POS_TOL = 0.6;       /* in MAC-barcode lengths */
  var SAME_LABEL = 1.3;    /* two MAC barcodes closer than this many lengths are on the same label (MAC + BLE MAC) */
  function posFits(L, mac, c) {
    if (!L.pos) return { ok: true, d: 1 };
    if (!mac || !mac.poly || !c.poly) return { ok: !c.poly, d: 1 };   /* keyboard reads have no position */
    var p = relPos(mac.poly, c.poly); if (!p) return { ok: false };
    var d = Math.hypot(p.u - L.pos.u, p.v - L.pos.v);
    var sizeOk = !L.pos.w || !p.w || Math.abs(Math.log(p.w / L.pos.w)) < 0.55;
    return { ok: d <= POS_TOL && sizeOk, d: d };
  }

  /* Split one frame's codes into labels, so several devices in view are each read on their own.
     MAC barcodes far apart are different devices; every other code belongs to the nearest MAC. */
  function splitGroups(items) {
    if (items.some(function (it) { return !it.poly; })) return [items];
    var seeds = [];
    items.forEach(function (it) { var c = classify(it.text, it.format); if (c.kind === "mac" && !c.weak) seeds.push({ it: it, c: centroid(it.poly), len: barLen(it.poly), val: c.val }); });
    if (seeds.length < 2) return [items];
    var parent = seeds.map(function (_, i) { return i; });
    function find(i) { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; }
    for (var a = 0; a < seeds.length; a++) for (var b = a + 1; b < seeds.length; b++) {
      var d = Math.hypot(seeds[a].c.x - seeds[b].c.x, seeds[a].c.y - seeds[b].c.y);
      if (seeds[a].val === seeds[b].val || d < SAME_LABEL * (seeds[a].len + seeds[b].len) / 2) parent[find(a)] = find(b);
    }
    var groups = {};
    seeds.forEach(function (s, i) { (groups[find(i)] = groups[find(i)] || []).push(s.it); });
    if (Object.keys(groups).length < 2) return [items];
    var seedItems = seeds.map(function (s) { return s.it; });
    items.forEach(function (it) {
      if (seedItems.indexOf(it) >= 0) return;
      var c = centroid(it.poly), best = 0, bd = Infinity;
      seeds.forEach(function (s, i) { var dd = Math.hypot(c.x - s.c.x, c.y - s.c.y) / s.len; if (dd < bd) { bd = dd; best = i; } });
      groups[find(best)].push(it);
    });
    return Object.keys(groups).map(function (k) { return groups[k]; });
  }

  /* Pick the serial among the non-MAC codes using the trained layouts. Never guesses on an untrained label.
     `mac` is the MAC being tried as the main one; `others` are any other MACs on the label. A layout taught with
     a second MAC also says where it sits, which tells the two apart even with the label upside down. */
  function resolveSerial(mac, sns, aimed, others) {
    others = others || [];
    var best = null;
    if (sns.length) layouts().forEach(function (L) {
      var re = safeRe(L.re); if (!re) return;
      var ble = null, bleD = 0;
      if (L.mac2 && L.mac2.pos && others.length) {
        others.forEach(function (o) { var f = posFits({ pos: L.mac2.pos }, mac, o); if (f.ok && (!ble || f.d < bleD)) { ble = o; bleD = f.d; } });
        if (!ble) return;   /* the other MAC isn't where this layout's second MAC sits */
      }
      sns.forEach(function (c) {
        if (!re.test(c.v)) return;
        if (L.fmt && c.format && L.fmt !== c.format) return;
        var f = posFits(L, mac, c); if (!f.ok) return;
        var score = f.d + bleD + (!L.mac2 && others.length ? 0.5 : 0);
        if (!best || score < best.score) best = { c: c, L: L, ble: ble, score: score };
      });
    });
    if (best) return { sn: best.c, layout: best.L, ble: best.ble, score: best.score };
    var manual = safeRe(S.settings.snPat);
    if (manual) { var m = sns.filter(function (c) { return manual.test(c.v); }); if (m.length) return { sn: m[0] }; }
    if (aimed && sns.length) return { sn: sns[0] };   /* keyboard scanner: the person aimed at this one code */
    var oui = mac ? mac.val.slice(0, 6) : "";
    /* A layout taught as "no serial on this label": the MAC alone is the device. */
    var ns = oui && layouts().filter(function (L) { return L.noSn && (L.ouis || []).indexOf(oui) >= 0; })[0];
    if (ns) return { layout: ns, noSn: true, score: 9 };
    /* A MAC from a product we've trained: the serial may just not have been read in this frame. Wait a while before asking. */
    if (oui && layouts().some(function (L) { return (L.ouis || []).indexOf(oui) >= 0 || (L.bleOuis || []).indexOf(oui) >= 0; })) return { waiting: true };
    return {};
  }
  /* The model / SKU barcode is found the same way as the serial: by where the trained layout puts it. */
  function resolveModel(L, mac, codes, sn) {
    if (!L || !L.sku || !L.sku.pos || !mac) return null;
    var best = null;
    codes.forEach(function (c) {
      if (c === sn || c.kind === "mac" || !c.poly || c.v.length < 3) return;
      if (L.sku.fmt && c.format && L.sku.fmt !== c.format) return;
      var f = posFits({ pos: L.sku.pos }, mac, c); if (!f.ok) return;
      if (!best || f.d < best.d) best = { c: c, d: f.d };
    });
    return best ? best.c : null;
  }
  /* Read one label's codes without changing anything. opts.aimed: a single keyboard read. opts.force: ask now. */
  function analyze(items, opts) {
    opts = opts || {};
    var seen = {};
    var out = items.filter(function (it) { var k = it.text + "|" + (it.format || ""); if (seen[k]) return false; seen[k] = 1; return true; })
      .map(function (it) { var c = classify(it.text, it.format); return Object.assign({}, it, { kind: c.kind, val: c.val, v: c.v, note: c.why || "", weak: !!c.weak }); });
    out.sort(function (a, b) { return polyY(a) - polyY(b); });   /* top of the label first: a stable order */
    out.forEach(function (c) { if (c.kind === "sn" && c.v.length < MIN_SN) { c.kind = "ign"; c.note = "too short to be a serial"; } });
    var aimed = !!opts.aimed && out.length === 1;
    var hasStrong = out.some(function (c) { return c.kind === "mac" && !c.weak; });
    var hasWeak = out.some(function (c) { return c.kind === "mac" && c.weak; });
    /* An all-digit 12-character code next to a lettered MAC is usually a numeric serial (demote = true), but it can
       be an all-digit MAC next to a BLE MAC. Try both readings and keep the one a trained layout explains. */
    function attempt(demote) {
      var macs = [], sns = [];
      out.forEach(function (c) {
        if (c.kind === "mac" && !(demote && c.weak)) { if (!macs.some(function (m) { return m.val === c.val; })) macs.push(c); }
        else if (c.kind === "sn" || (c.kind === "mac" && c.weak)) sns.push(c);
      });
      var pick = null, waiting = false;
      (macs.length ? macs : [null]).forEach(function (m) {
        var r = resolveSerial(m, sns, aimed, macs.filter(function (x) { return x !== m; }));
        if (r.waiting) waiting = true;
        if (!pick || (r.layout && (!pick.r.layout || r.score < pick.r.score))) pick = { m: m, r: r };
      });
      return { demote: demote, macs: macs, sns: sns, mac: pick.m, r: pick.r, waiting: waiting };
    }
    var A = attempt(hasStrong && hasWeak);
    if (A.demote && !A.r.layout && !A.r.sn && !A.waiting) A = attempt(false);
    if (A.demote) out.forEach(function (c) { if (c.kind === "mac" && c.weak) { c.kind = "sn"; c.val = c.v; } });
    var mac = A.mac, r = A.r;
    var unresolved = !r.layout && !r.sn;
    var waiting = unresolved && A.waiting && !opts.force;
    var canAsk = unresolved && !!mac && !waiting;
    var macAsk = canAsk && A.macs.length > 1;                       /* two MACs, layout unknown: ask which is the main one */
    var ambiguous = canAsk && !macAsk && (A.sns.length > 0 || !!opts.force);
    var model = resolveModel(r.layout, mac, out, r.sn);
    return { items: items, codes: out, macs: A.macs, sns: A.sns, mac: mac, sn: r.sn || null, layout: r.layout || null, noSn: !!r.noSn,
             ble: r.ble || null, bleExpected: !!(r.layout && r.layout.mac2) && !!S.settings.captureBle,
             model: model, modelExpected: !!(r.layout && r.layout.sku),
             ambiguous: ambiguous, macAsk: macAsk, waiting: waiting };
  }

  /* ---------------- reading a label ---------------- */
  var codeSeq = 0;
  function processRead(items, opts) {
    opts = opts || {};
    var keepBox = opts.keepBox;                           /* keyboard picklist: one code per pull, keep the other slot */
    var a = analyze(items, { aimed: keepBox, force: opts.force });
    if (!keepBox) S.cur = blank();
    S.prompt = ""; S.teach = null; S.justSaved = false; S.sel = null;
    a.codes.forEach(function (c) { c.id = ++codeSeq; c.used = false; });
    a.codes.forEach(function (c) {
      if (c.kind !== "mac" || c === a.mac) return;
      if (a.macAsk) { c.kind = "macq"; c.note = "could be the main MAC"; }
      else if (c === a.ble) { c.kind = "ble"; c.note = "BLE MAC: for reference, not uploaded"; }
      else if ((a.mac && c.val === a.mac.val) || (a.ble && c.val === a.ble.val)) { c.kind = "extra"; c.note = "same MAC repeated"; }
      else { c.kind = "extra"; c.note = "another MAC on the label"; }
    });
    if (a.macAsk && a.mac) { a.mac.kind = "macq"; a.mac.note = "could be the main MAC"; }
    if (a.sn) a.sns.forEach(function (s) { if (s !== a.sn) { s.kind = "ign"; s.note = a.layout ? "not where the trained layout puts the serial" : "not the serial"; } });
    else if (a.ambiguous || a.macAsk) a.sns.forEach(function (s) { s.kind = "cand"; s.note = "could be the serial"; });
    else a.sns.forEach(function (s) { s.kind = "ign"; s.note = a.noSn ? "" : "doesn't match a trained layout"; });
    if (a.ambiguous) {
      S.teach = { stage: "sn", main: a.mac, ble: null };
      S.prompt = a.sns.length
        ? "New label layout. Tap the serial number's outline on the picture (or press “This is the serial” below). You only do this once per layout."
        : "No serial number was read on this label. If it has one, press Next and try again from closer. If the MAC is all there is, press No serial number.";
    }
    if (a.macAsk) {
      S.teach = { stage: "mac" };
      S.prompt = "New label layout with more than one MAC address. Tap the main MAC, the one to upload.";
    }
    if (a.model) { a.model.kind = "model"; a.model.note = "model / SKU"; }
    if (!keepBox) { S.cur.model = a.model ? a.model.v : (a.layout && a.layout.name) || ""; S.cur.ble = a.ble && S.settings.captureBle ? a.ble.val : ""; }
    else if (a.layout && a.layout.name && !S.cur.model) S.cur.model = a.layout.name;
    S.codes = keepBox ? a.codes.concat(S.codes.filter(function (c) { return c.used; })).slice(0, 12) : a.codes;
    if (a.mac && !a.macAsk) assign("mac", a.mac.val, a.mac);
    if (a.sn) assign("sn", a.sn.val, a.sn);
    else if (a.noSn && a.mac) commit();
    if (S.prompt) feedback("err");
    else if (!keepBox && !S.justSaved) {
      feedback("err");
      toast(!a.codes.length ? "No barcodes found. Get closer and keep the label in focus."
        : "Found " + plural(a.codes.length, "code") + " but " + (S.cur.mac ? "no serial" : "no MAC address") + ".");
    } else if (keepBox && !a.mac && !a.sn) feedback("err");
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
    var dupMac = !!c.mac && isLogged(c.mac);
    var dupSn = !!c.sn && S.rows.some(function (r) { return r.sn && r.sn.toUpperCase() === c.sn.toUpperCase(); });
    if ((dupMac || dupSn) && S.settings.dupBlock) {
      feedback("dup"); toast("Already logged: " + (dupMac ? fmtMac(c.mac) : c.sn) + ". Not added.");
    } else {
      var row = { id: "r" + Date.now() + Math.random().toString(36).slice(2, 6), mac: c.mac, sn: c.sn || "", model: c.model || "",
                  ble: S.settings.captureBle ? c.ble || "" : "", batch: S.settings.batch || "", t: Date.now(), fresh: true };
      S.rows.unshift(row);
      S.settings.started = true; S.view = S.settings.batch || "";
      var now = Date.now();
      if (S.undo && now - S.undo.t < 80) S.undo.ids.push(row.id); else S.undo = { ids: [row.id], t: now };
      S.lastSaved = row;
      if (S.settings.photos) savePhoto(row);
      feedback(dupMac || dupSn ? "dup" : "ok");
      if (dupMac || dupSn) toast("Saved, but this " + (dupMac ? "MAC" : "serial") + " was already logged");
      flashSaved();
    }
    S.codes.forEach(function (x) { if (x.used) x.used = "saved"; if (x.kind === "cand" || x.kind === "macq") { x.kind = "extra"; x.note = ""; } });
    S.justSaved = true; S.prompt = ""; S.teach = null;
    askPersistentStorage();
    S.cur = blank();
    persist();
  }
  function resetCurrent() {
    S.cur = blank(); S.prompt = ""; S.teach = null;
    S.codes.forEach(function (c) { if (c.used === "mac" || c.used === "sn") c.used = false; if (c.kind === "cand" || c.kind === "macq") { c.kind = "extra"; c.note = ""; } });
  }
  var undoT;
  function flashSaved() {
    var l = S.lastSaved, st = $("stage");
    st.classList.remove("saved"); void st.offsetWidth; st.classList.add("saved");
    $("savedText").textContent = "#" + viewRows().length + "  " + [l.sn, fmtMac(l.mac), l.model].filter(Boolean).join("  ");
    $("savedBar").hidden = false; $("undoBtn").hidden = false;
    clearTimeout(undoT); undoT = setTimeout(function () { $("undoBtn").hidden = true; S.undo = null; }, 7000);
  }
  function undoLast() {
    if (!S.undo) return;
    var ids = S.undo.ids, n = 0;
    S.rows = S.rows.filter(function (r) {
      if (ids.indexOf(r.id) < 0) return true;
      if (r.mac) live.ignore[r.mac] = performance.now();   /* don't log it again while it's still in view */
      if (r.photo) photoDel(r.id);
      n++; return false;
    });
    S.undo = null; clearTimeout(undoT);
    $("savedBar").hidden = true;
    persist(); render(); toast("Removed " + plural(n, "device") + " from the log");
  }

  /* ---------------- teaching a label layout: main MAC (if two) -> serial -> model ---------------- */
  function learnPattern(v) {
    var s = v.toUpperCase(), m = s.match(/^[A-Z]{1,4}(?=\d)/), pre = m ? m[0] : "", rest = s.slice(pre.length), body;
    if (/^\d+$/.test(rest)) body = "\\d{" + rest.length + "}";
    else if (/^[A-Z0-9]+$/.test(rest)) body = "[A-Z0-9]{" + rest.length + "}";
    else body = rest.replace(/[A-Z]+|\d+|[^A-Z0-9]/g, function (r) {
      return /^[A-Z]+$/.test(r) ? "[A-Z]{" + r.length + "}" : /^\d+$/.test(r) ? "\\d{" + r.length + "}" : r.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
    });
    return "^" + pre + body + "$";
  }
  /* With a known position the format can be loose (length and character kind); position does the rest. */
  function loosePattern(v) {
    var s = v.toUpperCase();
    if (/^\d+$/.test(s)) return "^\\d{" + s.length + "}$";
    if (/^[A-Z0-9]+$/.test(s)) return "^[A-Z0-9]{" + s.length + "}$";
    return learnPattern(v);
  }
  function chooseMac(c) {
    var others = S.codes.filter(function (x) { return x !== c && x.kind === "macq" && x.val !== c.val; });
    S.codes.forEach(function (x) { if (x !== c && x.kind === "macq" && x.val === c.val) { x.kind = "extra"; x.note = "same MAC repeated"; } });
    c.kind = "mac"; c.note = "taught as the main MAC";
    var ble = null;
    others.forEach(function (o) {
      if (/^\d{12}$/.test(o.val)) { o.kind = "cand"; o.val = o.v; o.note = "could be the serial"; }   /* all digits: more likely a serial */
      else if (!ble) { ble = o; o.kind = "ble"; o.note = "BLE MAC: for reference, not uploaded"; }
      else { o.kind = "extra"; o.note = "another MAC on the label"; }
    });
    S.cur.ble = ble && S.settings.captureBle ? ble.val : "";
    S.teach = { stage: "sn", main: c, ble: ble };
    assign("mac", c.val, c);
    var cands = S.codes.some(function (x) { return x.kind === "cand"; });
    S.prompt = cands ? "Now tap the serial number." : "No serial number was read on this label. If it has one, press Next and try again from closer. If the MAC is all there is, press No serial number.";
    render(); afterManualFix();
  }
  function teachLayout(f) {
    var t = S.teach || {};
    var mac = t.main || S.codes.filter(function (c) { return c.kind === "mac"; })[0] || null;
    var pos = mac && mac.poly && f.poly ? relPos(mac.poly, f.poly) : null;
    S.codes.forEach(function (x) { if (x !== f && (x.kind === "cand" || x.kind === "sn")) { x.kind = "ign"; x.note = ""; } });
    f.kind = "sn"; f.note = "taught as the serial";
    S.teach = { stage: "sku", sn: f, mac: mac, pos: pos, ble: t.ble || null };
    if (pos) {
      S.prompt = "Now tap the model or SKU barcode, so the log shows which model each device is. No model barcode? Press Skip.";
      render(); afterManualFix(); return;
    }
    finishTeach(null);
  }
  function macOui(c) { var h = c ? macFromAny(c.v) || c.val : null; return h ? String(h).slice(0, 6).toUpperCase() : ""; }
  function addOui(list, o) { if (o && list.indexOf(o) < 0) list.push(o); }
  function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }
  function finishTeach(skuCode) {
    var t = S.teach; if (!t || t.stage !== "sku") return;
    S.teach = null; S.prompt = "";
    var f = t.sn, mac = t.mac, pos = t.pos;
    var re = pos ? loosePattern(f.v) : learnPattern(f.v);
    var oui = macOui(mac), bleOui = macOui(t.ble);
    var sku = skuCode && mac && mac.poly && skuCode.poly ? { fmt: skuCode.format || "", pos: roundPos(relPos(mac.poly, skuCode.poly)) } : null;
    var mac2 = t.ble && mac && mac.poly && t.ble.poly ? { pos: roundPos(relPos(mac.poly, t.ble.poly)) } : null;
    var same = layouts().filter(function (L) {
      return L.re === re && (L.fmt || "") === (f.format || "") && !L.pos === !pos && (!pos || Math.hypot(L.pos.u - pos.u, L.pos.v - pos.v) <= POS_TOL);
    })[0];
    if (same) {
      addOui(same.ouis || (same.ouis = []), oui);
      if (sku) { same.sku = sku; same.skuExample = skuCode.v; }
      if (mac2) { same.mac2 = mac2; addOui(same.bleOuis || (same.bleOuis = []), bleOui); }
    } else layouts().push({ id: newId(), label: "", re: re, fmt: f.format || "", pos: roundPos(pos), ouis: oui ? [oui] : [],
                            example: f.v, sku: sku, skuExample: skuCode ? skuCode.v : "", mac2: mac2, bleOuis: bleOui ? [bleOui] : [],
                            name: "", created: Date.now() });
    persist(); renderLayouts();
    if (skuCode) { skuCode.kind = "model"; skuCode.note = "taught as the model / SKU"; S.cur.model = skuCode.v; }
    assign("sn", f.v, f);
    toast(same ? "Layout updated. Labels like this are read automatically." : "Layout saved. Name it under Matching rules.");
    render(); afterManualFix();
  }
  /* The label has no serial barcode: remember that for this MAC range, and save the MAC alone. */
  function teachNoSerial() {
    var t = S.teach; if (!t || t.stage !== "sn" || !t.main) return;
    var oui = macOui(t.main), bleOui = macOui(t.ble);
    var same = layouts().filter(function (L) { return L.noSn && (L.ouis || []).indexOf(oui) >= 0; })[0];
    if (!same) layouts().push({ id: newId(), label: "", noSn: true, ouis: oui ? [oui] : [], bleOuis: bleOui ? [bleOui] : [], name: "", created: Date.now() });
    S.codes.forEach(function (x) { if (x.kind === "cand") { x.kind = "ign"; x.note = ""; } });
    S.teach = null; S.prompt = "";
    persist(); renderLayouts();
    commit();
    toast("Saved. Labels with a MAC starting " + ouiText(oui + "000000") + " are logged without a serial.");
    render(); afterManualFix();
  }
  function describeLayout(L) {
    var macs = (L.ouis || []).length ? " · MAC starts " + L.ouis.map(function (o) { return o.match(/.{2}/g).join(":"); }).join(", ") : "";
    if (L.noSn) return { title: L.label || "MAC only, no serial", detail: "Devices are logged by MAC address alone" + macs };
    var shape = String(L.re).indexOf("A-Z") < 0 ? "digits" : "letters and digits";
    var n = (L.example || "").length, where;
    if (L.pos) {
      var h = Math.abs(L.pos.u) < 0.25 ? "" : L.pos.u > 0 ? "right" : "left";
      var vv = Math.abs(L.pos.v) < 0.1 ? "" : L.pos.v > 0 ? "below" : "above";
      where = (vv && h ? vv + " and to the " + h + " of" : vv ? vv : h ? "to the " + h + " of" : "next to") + " the MAC";
    } else where = "no position (taught from the keyboard scanner)";
    return { title: L.label || "Serial like " + L.example, detail: "Serial: " + (n ? n + " " : "") + shape + (L.fmt ? ", " + L.fmt : "") + ", " + where +
             (L.sku ? " · model from the barcode " + (L.skuExample ? "like " + L.skuExample : "") : " · no model barcode") +
             (L.mac2 ? " · second MAC is the BLE MAC" : "") + macs };
  }
  function renderLayouts() {
    var list = layouts();
    $("layoutsEmpty").hidden = list.length > 0;
    $("layouts").innerHTML = list.map(function (L) {
      var d = describeLayout(L);
      return '<li><div style="min-width:0"><div class="raw">' + esc(d.title) + '</div><div class="sub">' + esc(d.detail) + '</div>' +
        '<div class="lfields"><input class="lname" type="text" data-label="' + esc(L.id) + '" value="' + esc(L.label || "") + '" placeholder="Layout name, e.g. Aruba AP-635 box" aria-label="Layout name">' +
        '<input class="lname" type="text" data-name="' + esc(L.id) + '" value="' + esc(L.name || "") + '" placeholder="Model to log when there is no model barcode" aria-label="Model name for this layout"></div></div>' +
        '<button class="small danger" type="button" data-forget="' + esc(L.id) + '">Forget</button></li>';
    }).join("");
  }
  /* ---- setup files: trained layouts + matching settings, to restore after browser data is cleared or to share ---- */
  function validLayout(L) {
    return L && typeof L === "object" && typeof L.id === "string" && (L.noSn || (typeof L.re === "string" && !!safeRe(L.re)));
  }
  function sameLayout(a, b) {
    if (a.id === b.id) return true;
    if (!!a.noSn !== !!b.noSn) return false;
    if (a.noSn) return (a.ouis || []).join() === (b.ouis || []).join();
    return a.re === b.re && (a.fmt || "") === (b.fmt || "") && !a.pos === !b.pos && (!a.pos || Math.hypot(a.pos.u - b.pos.u, a.pos.v - b.pos.v) < 0.05);
  }
  function mergeLayouts(list) {
    var added = 0;
    (Array.isArray(list) ? list : []).forEach(function (L) {
      if (!validLayout(L) || layouts().some(function (x) { return sameLayout(x, L); })) return;
      layouts().push(L); added++;
    });
    return added;
  }
  function readSetup(j) {
    if (Array.isArray(j)) return { layouts: j };
    if (j && Array.isArray(j.layouts)) return j;
    throw new Error("not a setup file");
  }
  function syncSettingsUI() {
    SETUP_KEYS.forEach(function (k) { var el = $(k); if (!el) return; if (el.type === "checkbox") el.checked = !!S.settings[k]; else el.value = S.settings[k]; });
  }

  /* ---------------- decoder ----------------
     zxing in a Web Worker; if that fails, zxing on the main thread; then the browser's own BarcodeDetector. */
  var decoder = { ready: null, kind: "", worker: null, seq: 0, waiting: {} };
  var FORMATS = ["Code128", "Code39", "Code93", "ITF", "EANUPC", "QRCode", "DataMatrix"];   /* what device labels use; much faster than "all" */
  var LIVE_OPTS = { tryHarder: true, tryRotate: true, tryInvert: false, tryDownscale: true, maxNumberOfSymbols: 32, formats: FORMATS };
  function failWorker(err) {
    var w = decoder.waiting; decoder.waiting = {};
    Object.keys(w).forEach(function (k) { clearTimeout(w[k].timer); w[k].reject(err); });
    if (decoder.worker) { try { decoder.worker.terminate(); } catch (e) {} }
    decoder.worker = null; decoder.ready = null; decoder.kind = "";      /* the next frame starts a fresh decoder */
  }
  function workerDecode(image, opts) {
    return new Promise(function (resolve, reject) {
      var id = ++decoder.seq;
      var timer = setTimeout(function () { failWorker(new Error("The barcode decoder stopped responding. Restarting it…")); }, 8000);
      decoder.waiting[id] = { resolve: resolve, reject: reject, timer: timer };
      decoder.worker.postMessage({ id: id, image: image, opts: opts }, [image.data.buffer]);
    });
  }
  function startWorker() {
    return new Promise(function (resolve, reject) {
      var w;
      try { w = new Worker("decoder-worker.js" + (VER ? "?v=" + VER : "")); } catch (e) { reject(e); return; }
      w.onmessage = function (e) {
        var d = e.data, h = decoder.waiting[d.id]; if (!h) return;
        delete decoder.waiting[d.id]; clearTimeout(h.timer);
        if (d.ok) h.resolve(d.results); else h.reject(new Error(d.error));
      };
      w.onerror = function (e) { failWorker(new Error(e.message || "The barcode decoder failed.")); };
      decoder.worker = w;
      workerDecode(new ImageData(8, 8), LIVE_OPTS).then(resolve, reject);
    });
  }
  function initDecoder() {
    if (decoder.ready) return decoder.ready;
    var p = decoder.ready = (async function () {
      if (window.Worker && /^https?:$/.test(location.protocol) && !decoder.noWorker) {
        try { await startWorker(); decoder.kind = "worker"; return; }
        catch (e) { decoder.noWorker = true; if (decoder.worker) { try { decoder.worker.terminate(); } catch (x) {} } decoder.worker = null; decoder.waiting = {}; }
      }
      if (window.ZXingWASM) {
        try {
          await ZXingWASM.prepareZXingModule({
            overrides: { locateFile: function (path, prefix) { return path.endsWith(".wasm") ? new URL("vendor/" + path, document.baseURI).href : prefix + path; } },
            fireImmediately: true
          });
          decoder.kind = "zxing"; return;
        } catch (e) {}
      }
      if ("BarcodeDetector" in window) { try { decoder.bd = new BarcodeDetector(); decoder.kind = "native"; return; } catch (e) {} }
      throw new Error("No barcode decoder is available in this browser.");
    })();
    p.then(function () { if (!decoder.ready) decoder.ready = p; }, function () {});
    return p;
  }
  /* source: a canvas. Returns [{text, format, poly:[{x,y}x4]}] in that canvas's pixel space. */
  async function decodeCanvas(canvas, ctx) {
    await initDecoder();
    if (decoder.kind === "worker" && decoder.worker) return workerDecode(ctx.getImageData(0, 0, canvas.width, canvas.height), LIVE_OPTS);
    if (decoder.kind === "zxing") {
      var res = await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), LIVE_OPTS);
      return res.filter(function (r) { return r.isValid && r.text; }).map(function (r) {
        var p = r.position; return { text: r.text, format: r.format, poly: [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft] };
      });
    }
    if (decoder.kind === "native") {
      var found = await decoder.bd.detect(canvas);
      return found.map(function (r) { return { text: r.rawValue, format: r.format, poly: r.cornerPoints }; });
    }
    decoder.ready = null;   /* the worker was just restarted: try again on the next frame */
    return [];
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
    var short = { mac: "MAC", ble: "BLE", macq: "MAC?", sn: "S/N", cand: "S/N?", model: "MODEL" };
    svg.innerHTML = codes.filter(function (c) { return c.poly; }).map(function (c) {
      var pts = c.poly.map(function (p) { return Math.round(p.x) + "," + Math.round(p.y); }).join(" ");
      var lx = Math.min.apply(null, c.poly.map(function (p) { return p.x; })), ly = Math.min.apply(null, c.poly.map(function (p) { return p.y; }));
      var lab = short[c.kind] || "";
      /* The wide invisible stroke makes thin barcodes easy to tap. */
      return '<polygon class="hit" data-id="' + c.id + '" points="' + pts + '"></polygon>' +
        '<polygon class="poly ' + c.kind + (S.sel === c.id ? " sel" : "") + '" data-id="' + c.id + '" points="' + pts + '"><title>' + esc(c.v || c.text) + '</title></polygon>' +
        (lab ? '<text class="plabel" x="' + Math.round(lx) + '" y="' + Math.max(fs, Math.round(ly - 6)) + '" font-size="' + fs + '">' + lab + '</text>' : "");
    }).join("");
  }
  /* SVG elements have no .hidden property, so toggle the attribute directly. */
  function showOverlay(on) { var o = $("overlay"); if (on) o.removeAttribute("hidden"); else o.setAttribute("hidden", ""); }
  function showPlaceholder(html) { var p = $("placeholder"); p.hidden = !html; p.innerHTML = html || ""; }
  function badge(text) { var b = $("badge"); b.hidden = !text; if (b.textContent !== text) b.textContent = text || ""; }

  /* ---------------- live view ----------------
     Shared by the phone/web camera and the Zebra imager's video. Every frame is decoded and split into labels.
     A label whose MAC + serial (and model / BLE MAC, if its layout has them) read the same in consecutive frames
     is saved, and scanning carries on; several devices in view are all saved. A MAC already in the log is skipped.
     Only a label layout that hasn't been taught freezes the picture and asks. */
  var live = { frozen: false, busy: false, streaks: {}, stuck: {}, ignore: {}, frames: [], teachReq: false, inFrame: false };
  var cam = { stream: null, running: false, wake: null, track: null, torch: false };
  function freezeLive(w, h) {
    if (still.width !== w) still.width = w;
    if (still.height !== h) still.height = h;
    sctx.drawImage(work, 0, 0);
    still.hidden = false; $("video").hidden = true; live.frozen = true; $("teachNow").hidden = true;
  }
  function needsMore(a) {
    if (!a.mac) return a.codes.length >= 2;
    if (isLogged(a.mac.val)) return false;
    return (!a.sn && !a.noSn && !a.ambiguous && !a.macAsk) || (a.modelExpected && !a.model) || (a.bleExpected && !a.ble);
  }
  function analyzeFrame(items) { return splitGroups(items).map(function (g) { return analyze(g); }); }
  async function liveFrame(draw, w, h) {
    live.busy = true;
    try {
      var t0 = performance.now();
      if (work.width !== w) work.width = w;
      if (work.height !== h) work.height = h;
      draw(wctx);
      var items = await decodeCanvas(work, wctx);
      var res = analyzeFrame(items);
      if (items.length && res.some(needsMore)) {
        /* Something is missing: look again at just the label area, magnified, to catch small or thin barcodes. */
        var more = await decodeRegion(work, items, 2);
        var have = {}; items.forEach(function (it) { have[it.text] = 1; });
        var added = 0; more.forEach(function (it) { if (!have[it.text]) { items.push(it); have[it.text] = 1; added++; } });
        if (added) res = analyzeFrame(items);
      }
      var now = performance.now();
      live.frames.push(now - t0); if (live.frames.length > 10) live.frames.shift();
      if (live.frozen) return;
      var n = 0, all = [];
      res.forEach(function (a) {
        a.codes.forEach(function (c) {
          c.id = "live" + (n++);
          if (c === a.model) c.kind = "model";
          else if (c === a.ble) c.kind = "ble";
          else if (a.macAsk && c.kind === "mac") c.kind = "macq";
          all.push(c);
        });
      });
      drawOverlay(w, h, all);

      var seen = {}, stuckSeen = {}, toSave = [], ask = null, open = null, loggedOne = null, noMacCodes = 0, anyStuck = false;
      res.forEach(function (a) {
        if (!a.mac) { noMacCodes += a.codes.length; return; }
        var m = a.mac.val;
        if (live.ignore[m]) { live.ignore[m] = now; return; }
        if (isLogged(m)) { loggedOne = a; return; }
        a.asking = a.ambiguous || a.macAsk;
        a.noModel = !!a.sn && a.modelExpected && !a.model;
        a.noBle = !!a.sn && a.bleExpected && !a.ble;
        open = open || a;
        var key = "";
        if (a.sn) key = m + "|" + a.sn.val + "|" + (a.model ? a.model.v : "") + "|" + (a.ble ? a.ble.val : "");
        else if (a.noSn) key = m + "|nosn";
        else if (a.asking) key = m + "?" + a.macs.map(function (c) { return c.val; }).sort().join(",") + "?" + a.sns.map(function (c) { return c.v; }).sort().join(",");
        else {
          /* Seen but unreadable so far. After a few seconds, ask instead of waiting for ever. */
          stuckSeen[m] = live.stuck[m] || now;
          if (now - stuckSeen[m] > 3000) { a.stuck = true; anyStuck = true; }
        }
        if (key) {
          seen[key] = (live.streaks[key] || 0) + 1;
          /* Untrained labels need 3 matching frames; a missing model or BLE barcode gets a few extra frames first. */
          var need = a.asking ? 3 : (a.noModel || a.noBle || a.noSn) ? 6 : 2;
          if (seen[key] >= need) { if (a.asking) ask = ask || a; else toSave.push(a); }
        }
      });
      live.streaks = seen; live.stuck = stuckSeen;
      Object.keys(live.ignore).forEach(function (m) { if (now - live.ignore[m] > 4000) delete live.ignore[m]; });

      var saved = 0;
      live.inFrame = true;
      toSave.forEach(function (a) { if (!isLogged(a.mac.val) && processRead(a.items)) saved++; });
      live.inFrame = false;
      var teachReq = live.teachReq; live.teachReq = false;
      var forced = !ask && (teachReq ? open : res.filter(function (a) { return a.stuck && a.sns.length; })[0]);
      if (ask || forced) {
        freezeLive(w, h);
        processRead((ask || forced).items, { force: !!forced });
        drawOverlay(w, h, S.codes);
        badge(S.justSaved ? "Saved. Press Next." : S.teach && S.teach.stage === "mac" ? "Tap the main MAC's outline." : "Tap the serial number's outline.");
        $("liveResume").hidden = false;
        return;
      }
      if (teachReq) toast("No unread MAC address in view. Point at the label first.");
      if (saved && $("livePause").checked) {
        freezeLive(w, h); drawOverlay(w, h, S.codes); badge("Saved. Press Next."); $("liveResume").hidden = false; return;
      }
      $("teachNow").hidden = !anyStuck;
      var ms = Math.round(live.frames.reduce(function (x, y) { return x + y; }, 0) / live.frames.length);
      var speed = "  · " + ms + " ms/frame";
      if (!items.length) badge("Looking for a label…" + speed);
      else if (open) {
        if (open.asking) badge("New label layout. Hold steady…" + speed);
        else if (open.noSn) badge("Hold steady…" + speed);
        else if (!open.sn) badge("MAC found, looking for the serial" + (open.waiting ? " where its layout puts it" : "") + "…" + speed);
        else if (open.noModel) badge("Looking for the model barcode…" + speed);
        else if (open.noBle) badge("Looking for the BLE MAC…" + speed);
        else badge("Hold steady…" + speed);
      }
      else if (saved) badge("Saved " + plural(saved, "device") + "." + speed);
      else if (loggedOne) badge("Already logged " + fmtMac(loggedOne.mac.val) + ". Next one." + speed);
      else if (noMacCodes) badge(plural(noMacCodes, "code") + ", no MAC yet. Get closer or zoom in." + speed);
      else badge("Looking for a label…" + speed);
    } catch (e) { badge(e.message); }
    finally { live.busy = false; live.inFrame = false; }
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
    var res = await decodeCanvas(zoomCanvas, zctx);
    return res.map(function (r) { return Object.assign(r, { poly: r.poly.map(function (p) { return { x: p.x / scale + x0, y: p.y / scale + y0 }; }) }); });
  }
  function resumeLive() {
    if (S.teach || S.prompt) { resetCurrent(); S.codes = []; render(); }
    live.frozen = false; live.streaks = {}; live.stuck = {};
    $("liveResume").hidden = true;
    if (cam.running) { still.hidden = true; $("video").hidden = false; }
    badge("Looking for a label…");
  }
  function afterManualFix() {
    if (live.frozen) drawOverlay(still.width, still.height, S.codes);
    var st = S.teach && S.teach.stage;
    if (live.frozen && st) badge(st === "mac" ? "Tap the main MAC's outline." : st === "sn" ? "Tap the serial number's outline." : "Tap the model barcode, or press Skip.");
    if (live.frozen && S.justSaved) {
      $("stage").scrollIntoView({ block: "nearest", behavior: "smooth" });
      if (!$("livePause").checked) setTimeout(resumeLive, 600); else badge("Saved. Press Next.");
    }
  }

  /* ---- phone / web camera ---- */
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
    cam.deviceId = cam.track.getSettings ? cam.track.getSettings().deviceId : deviceId;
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
    requestWake();
    listCameras();
    cam.running = true; resumeLive();
    $("camStart").hidden = true; $("camStop").hidden = false;
    camLoop();
  }
  function requestWake() {
    try { if (navigator.wakeLock) navigator.wakeLock.request("screen").then(function (w) { cam.wake = w; }, function () {}); } catch (e) {}
  }
  async function camLoop() {
    if (!cam.running) return;
    var v = $("video");
    if (!live.frozen && !live.busy && v.videoWidth && !document.hidden) await liveFrame(function (ctx) { ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight); }, v.videoWidth, v.videoHeight);
    setTimeout(camLoop, 30);
  }
  function stopCamera() {
    cam.running = false;
    if (cam.stream) cam.stream.getTracks().forEach(function (t) { t.stop(); });
    cam.stream = null; cam.track = null;
    try { if (cam.wake) cam.wake.release(); } catch (e) {} cam.wake = null;
    $("video").hidden = true;
    $("camStart").hidden = false; $("camStop").hidden = true; $("liveResume").hidden = true; $("camTorch").hidden = true; $("camZoomWrap").hidden = true; $("teachNow").hidden = true;
  }
  /* Coming back from another app or a locked screen: the screen lock is gone and the camera may have been stopped. */
  document.addEventListener("visibilitychange", function () {
    if (document.hidden || !cam.running) return;
    requestWake();
    if (!cam.track || cam.track.readyState === "ended" || cam.track.muted) startCamera(cam.deviceId);
  });
  async function listCameras() {
    try {
      var devs = (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === "videoinput"; });
      var sel = $("camSelect"); sel.hidden = devs.length < 2;
      sel.innerHTML = devs.map(function (d, i) { return '<option value="' + esc(d.deviceId) + '"' + (d.deviceId === cam.deviceId ? " selected" : "") + ">" + esc(d.label || "Camera " + (i + 1)) + "</option>"; }).join("");
    } catch (e) {}
  }
  function showCameraUnavailable(err) {
    var why = !window.isSecureContext ? "Live camera needs this page on HTTPS or localhost."
      : !topLevel ? "The live camera is blocked when this page is embedded in another page. Open it directly instead."
      : err && err.name === "NotAllowedError" ? "Camera permission was denied. Allow it in the browser's site settings, then press Start camera."
      : err && err.name === "NotFoundError" ? "No camera was found."
      : "The camera couldn't be opened" + (err && err.message ? ": " + err.message : ".");
    showPlaceholder("<b>Camera not available</b><span>" + esc(why) + "</span>");
    badge("");
  }

  /* ---- Zebra SNAPI imager, through the helper (Server-Sent Events) ----
     The helper keeps the scanner in video mode. Frames arrive while the trigger is held, or continuously after
     Start live view (the helper holds the trigger for us). Each frame goes through the same live engine. */
  var bridge = { es: null, base: "", liveOn: false, keepAlive: null, decoding: false };
  function bridgeBase() { return ($("bridgeUrl").value.trim() || (S.helperHere ? location.origin : "http://localhost:8737")).replace(/\/+$/, ""); }
  function bridgePost(path) { return fetch(bridge.base + path, { method: "POST" }).then(function (r) { return r.json(); }); }
  function setBridgeLive(on) {
    bridge.liveOn = on; clearInterval(bridge.keepAlive);
    $("bridgeLive").textContent = on ? "Stop live view" : "Start live view";
    $("bridgeLive").classList.toggle("primary", !on);
    if (!bridge.es) return;
    bridgePost("/live?on=" + (on ? 1 : 0)).then(function (j) { if (!j.ok) toast(j.message || "The scanner didn't respond."); }, function () { toast("Can't reach the helper."); });
    if (on) bridge.keepAlive = setInterval(function () { bridgePost("/live?on=1").catch(function () {}); }, 4000);
  }
  function disconnectBridge() {
    if (bridge.liveOn) setBridgeLive(false);
    if (bridge.es) bridge.es.close(); bridge.es = null;
    $("bridgeConnect").textContent = "Connect"; $("bridgeConnect").classList.add("primary"); $("bridgeStatus").textContent = "Not connected"; $("bridgeLive").hidden = true;
  }
  window.addEventListener("pagehide", function () {
    if (bridge.es && bridge.liveOn && navigator.sendBeacon) navigator.sendBeacon(bridge.base + "/live?on=0");
  });
  function connectBridge() {
    if (bridge.es) { disconnectBridge(); return; }
    var base = bridgeBase(); bridge.base = base;
    S.settings.bridgeUrl = $("bridgeUrl").value.trim(); persist();
    if (!topLevel) { $("bridgeStatus").textContent = "An embedded copy of this page can't reach programs on this PC. Open the page directly."; return; }
    try { bridge.es = new EventSource(base + "/events"); } catch (e) { $("bridgeStatus").textContent = "Bad address"; return; }
    $("bridgeStatus").textContent = "Connecting…"; $("bridgeConnect").textContent = "Disconnect"; $("bridgeConnect").classList.remove("primary");
    bridge.es.onopen = function () { $("bridgeLive").hidden = false; resumeLive(); };
    bridge.es.onerror = function () { $("bridgeStatus").textContent = "Can't reach the helper at " + base + ". Is it running?"; };
    bridge.es.onmessage = function (ev) {
      var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "status") $("bridgeStatus").textContent = String(msg.text || "");
      if (msg.type === "barcode" && msg.text) kbQueue(String(msg.text));
      if ((msg.type === "frame" || msg.type === "image") && msg.data) {
        if (live.frozen || live.busy || bridge.decoding) return;   /* drop frames while busy: stay current */
        bridge.decoding = true;
        var bin = atob(msg.data), u8 = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        createImageBitmap(new Blob([u8], { type: msg.mime || "image/jpeg" })).then(function (bmp) {
          bridge.decoding = false;
          if (S.settings.source !== "imager" || live.frozen || live.busy) { if (bmp.close) bmp.close(); return; }
          if (still.width !== bmp.width) still.width = bmp.width;
          if (still.height !== bmp.height) still.height = bmp.height;
          sctx.drawImage(bmp, 0, 0); still.hidden = false; showPlaceholder("");
          liveFrame(function (ctx) { ctx.drawImage(bmp, 0, 0); }, bmp.width, bmp.height).then(function () { if (bmp.close) bmp.close(); });
        }, function () { bridge.decoding = false; });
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
    if (e.key === "Escape") { resetCurrent(); render(); return; }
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
    if (S.settings.source !== "keyboard") return;
    var ok = document.hasFocus() && !isField(document.activeElement);
    $("kbStatus").className = "pill " + (ok ? "live" : "paused");
    $("kbText").textContent = ok ? "Ready for scans" : document.hasFocus() ? "Paused while typing in a field" : "Click the page to receive scans";
  }
  setInterval(updateKb, 600);

  /* ---------------- sources ---------------- */
  var SOURCES = ["camera", "imager", "keyboard"];
  function setSource(src) {
    S.settings.source = src; persist();
    $("source").value = src;
    SOURCES.forEach(function (s) { $("ctl-" + s).hidden = s !== src; });
    if (src !== "camera") stopCamera();
    if (src !== "imager" && bridge.es) disconnectBridge();
    live.frozen = false; $("liveResume").hidden = true; $("teachNow").hidden = true;
    still.hidden = true; showOverlay(false); badge(""); $("savedBar").hidden = true;
    $("liveOpts").hidden = src === "keyboard";
    var ph = {
      camera: canLiveCamera ? "<b>Live camera</b><span>Press Start camera, then move from label to label. Each device saves itself.</span>" : null,
      imager: "<b>Zebra SNAPI imager</b><span>Needs the Scan Station helper running on the PC the scanner is plugged into. Connect, then hold the trigger or press Start live view.</span>",
      keyboard: "<b>Scanner in keyboard mode</b><span>Aim at the MAC and pull, then the serial. With Picklist mode on, only the code under the dot is read.</span>"
    }[src];
    if (src === "camera" && !canLiveCamera) showCameraUnavailable(); else showPlaceholder(ph);
    if (src === "keyboard") updateKb();
    if (src === "imager" && S.helperHere && !bridge.es) connectBridge();
    renderLog();
  }
  $("source").addEventListener("change", function (e) { setSource(e.target.value); });

  /* ---------------- proof photos (IndexedDB: too big for localStorage) ---------------- */
  var idbP = null;
  function idb() {
    if (idbP) return idbP;
    idbP = new Promise(function (resolve, reject) {
      var rq = indexedDB.open("scan-station", 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore("photos"); };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error); };
    });
    return idbP;
  }
  function photoTx(mode, fn) {
    return idb().then(function (db) { return new Promise(function (resolve, reject) {
      var tx = db.transaction("photos", mode), rq = fn(tx.objectStore("photos"));
      tx.oncomplete = function () { resolve(rq && rq.result); }; tx.onerror = function () { reject(tx.error); };
    }); });
  }
  function photoGet(id) { return photoTx("readonly", function (s) { return s.get(id); }); }
  function photoDel(id) { return photoTx("readwrite", function (s) { return s.delete(id); }).catch(function () {}); }
  function savePhoto(row) {
    var src = live.frozen ? still : live.inFrame ? work : null;
    if (!src || !src.width || !window.indexedDB) return;
    var k = Math.min(1, 1280 / Math.max(src.width, src.height));
    var c = document.createElement("canvas"); c.width = Math.round(src.width * k); c.height = Math.round(src.height * k);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    c.toBlob(function (blob) {
      if (!blob) return;
      photoTx("readwrite", function (s) { return s.put(blob, row.id); }).then(function () { row.photo = 1; persist(); renderLog(); }, function () {});
    }, "image/jpeg", 0.7);
  }
  function showPhoto(id) {
    photoGet(id).then(function (blob) {
      if (!blob) { toast("That photo is no longer stored in this browser"); return; }
      var img = $("photoImg"); if (img.src) URL.revokeObjectURL(img.src);
      img.src = URL.createObjectURL(blob);
      var r = S.rows.filter(function (x) { return x.id === id; })[0];
      $("photoCap").textContent = r ? [r.sn, fmtMac(r.mac)].filter(Boolean).join("  ") : "";
      $("photoDlg").showModal();
    }, function () { toast("Couldn't open the photo"); });
  }
  /* A minimal ZIP writer (stored, no compression: JPEGs don't compress). */
  var crcTable = null;
  function crc32(u8) {
    if (!crcTable) { crcTable = []; for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; } }
    var crc = 0xFFFFFFFF; for (var i = 0; i < u8.length; i++) crc = crcTable[(crc ^ u8[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  function makeZip(files) {
    var enc = new TextEncoder(), parts = [], central = [], offset = 0;
    files.forEach(function (f) {
      var name = enc.encode(f.name), crc = crc32(f.data), h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint32(14, crc, true); h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, name.length, true);
      parts.push(h.buffer, name, f.data);
      var c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint32(16, crc, true); c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(c.buffer, name);
      offset += 30 + name.length + f.data.length;
    });
    var size = central.reduce(function (n, b) { return n + (b.byteLength || b.length); }, 0);
    var e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, offset, true);
    return new Blob(parts.concat(central, [e.buffer]), { type: "application/zip" });
  }
  async function downloadPhotos() {
    var rows = viewChrono().filter(function (r) { return r.photo; }), files = [], used = {};
    for (var i = 0; i < rows.length; i++) {
      var blob = await photoGet(rows[i].id).catch(function () { return null; });
      if (!blob) continue;
      var base = (rows[i].sn || rows[i].mac || "device").replace(/[^A-Za-z0-9._-]/g, "_"), name = base;
      for (var k = 2; used[name]; k++) name = base + "-" + k;
      used[name] = 1;
      files.push({ name: name + ".jpg", data: new Uint8Array(await blob.arrayBuffer()) });
    }
    if (!files.length) { toast("No photos stored for these devices"); return; }
    saveFile("scan-station-photos-" + stamp() + ".zip", makeZip(files));
    toast("Downloaded " + plural(files.length, "photo"));
  }

  /* ---------------- rendering ---------------- */
  function batchLabel(b) { return b || "No batch name"; }
  function render() {
    var c = S.cur;
    [["mac", "slotMac", "macVal", "macMeta", "macState"], ["sn", "slotSn", "snVal", "snMeta", "snState"]].forEach(function (k) {
      var v = c[k[0]], val = $(k[2]);
      $(k[1]).classList.toggle("filled", !!v);
      val.classList.toggle("empty", !v);
      val.textContent = v ? (k[0] === "mac" ? fmtMac(v) : v) : "Not found yet";
      $(k[4]).textContent = v ? "found" : "waiting";
      $(k[3]).textContent = v && k[0] === "mac" ? "OUI " + ouiText(v) : (v ? v.length + " characters" : "");
    });
    var m = c.model || "";
    $("slotModel").classList.toggle("filled", !!m); $("modelVal").classList.toggle("empty", !m);
    $("modelVal").textContent = m || "Not found yet"; $("modelState").textContent = m ? "found" : "optional";
    var bl = c.ble || "";
    $("slotBle").classList.toggle("filled", !!bl); $("bleVal").classList.toggle("empty", !bl);
    $("bleVal").textContent = bl ? fmtMac(bl) : "None"; $("bleState").textContent = bl ? "found" : "if on label";
    document.body.classList.toggle("noble", !S.settings.captureBle);
    var stage = S.teach && S.teach.stage;
    $("prompt").hidden = !S.prompt; $("prompt").textContent = S.prompt;
    $("teachSkip").hidden = stage !== "sku";
    $("teachNoSn").hidden = stage !== "sn";

    var labels = { mac: "MAC", ble: "BLE MAC", macq: "MAC?", sn: "Serial", model: "Model", ign: "Ignored", extra: "Extra", cand: "Serial?" };
    var order = { mac: 0, macq: 0, ble: 1, sn: 2, model: 3, cand: 4, extra: 5, ign: 6 };
    $("codesEmpty").hidden = S.codes.length > 0;
    var list = S.codes.slice().sort(function (a, b) { return (a.kind in order ? order[a.kind] : 9) - (b.kind in order ? order[b.kind] : 9); });
    $("codes").innerHTML = list.map(function (f) {
      var status = f.used === "saved" ? "saved" : f.used ? "current device" : "";
      var btns = "";
      if (stage === "mac") {
        if (f.kind === "macq") btns = '<button class="small primary" type="button" data-mainmac="' + f.id + '">Main MAC</button>';
      } else if (stage === "sku") {
        if (f !== S.teach.sn && f.kind !== "mac" && f.kind !== "ble") btns = '<button class="small primary" type="button" data-model="' + f.id + '">This is the model</button>';
      } else if (!f.used && !S.justSaved && f.kind !== "model" && f.kind !== "ble") {
        if (macFromAny(f.v) && f.kind !== "mac") btns += '<button class="small" type="button" data-use="mac" data-id="' + f.id + '">Use as MAC</button>';
        if (f.kind !== "mac") {
          btns += '<button class="small" type="button" data-use="sn" data-id="' + f.id + '" title="Use as the serial for this device only">Use as serial</button>';
          btns += '<button class="small' + (f.kind === "cand" ? " primary" : "") + '" type="button" data-learn="' + f.id + '" title="Save this device and remember where the serial sits on this label">This is the serial</button>';
        }
      }
      var sub = [f.format, status, f.note].filter(Boolean).join(" · ");
      return '<li id="code-' + f.id + '" class="' + (S.sel === f.id ? "sel" : "") + '"><span class="chip ' + f.kind + '">' + (labels[f.kind] || "Code") + '</span>' +
        '<div style="min-width:0"><div class="raw">' + esc(f.v || f.text) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : "") + '</div>' +
        '<div class="btns">' + btns + '</div></li>';
    }).join("");
    renderLog();
  }
  function renderLog() {
    var all = realRows(), rows = viewRows();
    /* batches */
    var names = {}; all.forEach(function (r) { names[r.batch || ""] = (names[r.batch || ""] || 0) + 1; });
    var cur = S.settings.batch || ""; if (!(cur in names)) names[cur] = 0;
    if (S.view !== "*" && !(S.view in names)) { S.view = cur; rows = viewRows(); }
    var bn = $("batchName"); if (document.activeElement !== bn) bn.value = cur;
    var keys = Object.keys(names).sort();
    $("batchView").innerHTML = keys.map(function (k) {
      return '<option value="b:' + esc(k) + '"' + (S.view === k ? " selected" : "") + ">" + esc(batchLabel(k)) + (k === cur ? " (current)" : "") + " · " + names[k] + "</option>";
    }).join("") + '<option value="*"' + (S.view === "*" ? " selected" : "") + ">All batches · " + all.length + "</option>";
    $("batchViewWrap").hidden = keys.length < 2;

    /* duplicates, worked out fresh each time so edits and deletes can't leave stale flags */
    var firstMac = {}, firstSn = {}, dup = {};
    all.slice().reverse().forEach(function (r) {
      var d = {};
      if (r.mac) { if (firstMac[r.mac]) d.mac = 1; else firstMac[r.mac] = 1; }
      if (r.sn) { var k = r.sn.toUpperCase(); if (firstSn[k]) d.sn = 1; else firstSn[k] = 1; }
      dup[r.id] = d;
    });
    var dups = rows.filter(function (r) { return dup[r.id].mac || dup[r.id].sn; }).length;
    var showExamples = !all.length && !S.settings.started;
    $("stats").innerHTML = showExamples ? "<span>Showing example rows</span>"
      : "<span><b>" + rows.length + "</b> device" + (rows.length === 1 ? "" : "s") + "</span>" + (dups ? "<span><b>" + dups + "</b> duplicate" + (dups === 1 ? "" : "s") + "</span>" : "");
    $("barCount").innerHTML = all.length ? "<b>" + all.length + "</b> device" + (all.length === 1 ? "" : "s") + " logged" : "";
    var big = $("bigCount"); big.hidden = !rows.length || S.settings.source === "keyboard"; big.textContent = rows.length;
    if (!$("clearAll").dataset.armed) $("clearAll").textContent = S.view === "*" ? "Clear all" : "Clear batch";
    $("dlPhotos").hidden = !topLevel || !rows.some(function (r) { return r.photo; });
    $("logEmpty").hidden = showExamples || rows.length > 0;

    var shown = showExamples ? EXAMPLES : rows, total = shown.length;
    $("rows").innerHTML = shown.map(function (r, i) {
      var d = dup[r.id] || {};
      if (S.editId === r.id) {
        return '<tr class="editing"><td class="num">' + (total - i) + '</td>' +
          '<td><input type="text" id="edMac" value="' + esc(r.mac ? fmtMac(r.mac) : "") + '" aria-label="MAC"></td>' +
          '<td><input type="text" id="edSn" value="' + esc(r.sn || "") + '" aria-label="Serial"></td>' +
          '<td><input type="text" id="edModel" value="' + esc(r.model || "") + '" aria-label="Model"></td>' +
          '<td class="blecol"><input type="text" id="edBle" value="' + esc(r.ble ? fmtMac(r.ble) : "") + '" aria-label="BLE MAC"></td>' +
          '<td class="num">' + fmtTime(r.t) + '</td><td></td>' +
          '<td class="acts"><button class="small primary" type="button" data-save="' + r.id + '">Save</button><button class="small" type="button" data-cancel="1">Cancel</button></td></tr>';
      }
      var flags = (r.example ? '<span class="chip ex">Example</span>' : "") +
        (d.mac ? ' <span class="chip dup">Dup MAC</span>' : "") + (d.sn ? ' <span class="chip dup">Dup S/N</span>' : "") +
        (r.photo ? ' <button class="small" type="button" data-photo="' + r.id + '">Photo</button>' : "");
      var cell = function (cls, v) { return '<td class="copy ' + cls + '" data-copy="' + esc(v) + '" title="Tap to copy">' + esc(v) + '</td>'; };
      return '<tr class="' + (r.example ? "example" : "") + (r.fresh ? " new" : "") + '">' +
        '<td class="num">' + (total - i) + '</td>' + cell("", r.mac ? fmtMac(r.mac) : "") + cell("", r.sn || "") + cell("model", r.model || "") + cell("ble blecol", r.ble ? fmtMac(r.ble) : "") +
        '<td class="num">' + fmtTime(r.t) + '</td><td>' + flags + '</td>' +
        '<td class="acts">' + (r.example ? "" : '<button class="small" type="button" data-edit="' + r.id + '">Edit</button><button class="small danger" type="button" data-del="' + r.id + '">Delete</button>') + '</td></tr>';
    }).join("");
    S.rows.forEach(function (r) { delete r.fresh; });
    renderStorage();
  }
  function selectCode(id) {
    S.sel = id; render(); afterManualFix();
    var li = $("code-" + id); if (li) li.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  /* ---------------- events ---------------- */
  function findCode(id) { return S.codes.filter(function (x) { return String(x.id) === String(id); })[0]; }
  $("overlay").addEventListener("click", function (e) {
    var p = e.target.closest("polygon[data-id]"); if (!p) return;
    var c = findCode(p.dataset.id); if (!c) return;
    /* While a new layout is being taught, tapping an outline answers the question directly. */
    var st = S.teach && S.teach.stage;
    if (st === "mac") { if (c.kind === "macq") chooseMac(c); return; }
    if (st === "sn") { if (c.kind !== "mac" && c.kind !== "ble" && c.kind !== "macq") { teachLayout(c); render(); } return; }
    if (st === "sku") { if (c !== S.teach.sn && c.kind !== "mac" && c.kind !== "ble") finishTeach(c); return; }
    selectCode(c.id);
  });
  $("codes").addEventListener("click", function (e) {
    var t = e.target, b;
    if ((b = t.closest("button[data-learn]"))) { var lf = findCode(b.dataset.learn); if (lf) { teachLayout(lf); render(); } return; }
    if ((b = t.closest("button[data-mainmac]"))) { var mc = findCode(b.dataset.mainmac); if (mc) chooseMac(mc); return; }
    if ((b = t.closest("button[data-model]"))) { var mf = findCode(b.dataset.model); if (mf) finishTeach(mf); return; }
    if ((b = t.closest("button[data-use]"))) {
      var f = findCode(b.dataset.id); if (!f) return;
      var kind = b.dataset.use;
      if (kind === "sn") S.codes.forEach(function (x) { if (x !== f && x.kind === "cand") { x.kind = "ign"; x.note = "not the serial"; } });
      S.prompt = ""; S.teach = null; f.kind = kind; f.note = "set by you";
      assign(kind, kind === "mac" ? macFromAny(f.v) : f.v, f);
      render(); afterManualFix(); return;
    }
    var li = t.closest("li[id^=code-]"); if (li) { var c = findCode(li.id.slice(5)); if (c) selectCode(c.id); }
  });
  $("rows").addEventListener("click", function (e) {
    var t = e.target, b;
    if ((b = t.closest("button[data-photo]"))) { showPhoto(b.dataset.photo); return; }
    if ((b = t.closest("button[data-edit]"))) { S.editId = b.dataset.edit; renderLog(); var i = $("edSn"); if (i) i.focus(); return; }
    if (t.closest("button[data-cancel]")) { S.editId = null; renderLog(); return; }
    if ((b = t.closest("button[data-save]"))) { saveEdit(b.dataset.save); return; }
    if ((b = t.closest("button[data-del]"))) {
      if (b.dataset.armed) {
        var gone = S.rows.filter(function (x) { return x.id === b.dataset.del; })[0];
        if (gone && gone.photo) photoDel(gone.id);
        S.rows = S.rows.filter(function (x) { return x.id !== b.dataset.del; }); persist(); renderLog(); toast("Row deleted");
      } else { b.dataset.armed = "1"; b.textContent = "Confirm"; setTimeout(function () { if (b.isConnected) { delete b.dataset.armed; b.textContent = "Delete"; } }, 3000); }
      return;
    }
    var td = t.closest("td[data-copy]");
    if (td && td.dataset.copy) copy(td.dataset.copy, "Copied " + td.dataset.copy);
  });
  $("rows").addEventListener("keydown", function (e) {
    if (!S.editId) return;
    if (e.key === "Enter") { e.preventDefault(); saveEdit(S.editId); }
    if (e.key === "Escape") { S.editId = null; renderLog(); }
  });
  function saveEdit(id) {
    var r = S.rows.filter(function (x) { return x.id === id; })[0]; if (!r) return;
    var macTxt = $("edMac").value.trim(), bleTxt = $("edBle").value.trim();
    var mac = macTxt ? macFromAny(macTxt) : "", ble = bleTxt ? macFromAny(bleTxt) : "";
    if (mac === null || ble === null) { toast("A MAC address needs 12 hex characters, like AA:BB:CC:DD:EE:FF"); return; }
    var sn = $("edSn").value.trim();
    if (!mac && !sn) { toast("Keep at least a MAC or a serial"); return; }
    r.mac = mac || null; r.sn = sn; r.model = $("edModel").value.trim(); r.ble = ble || ""; delete r.dl;
    S.editId = null; persist(); renderLog(); toast("Row updated");
  }
  $("swapCur").addEventListener("click", function () {
    var c = S.cur, m = c.sn ? macFromAny(c.sn) : null;
    if (c.sn && !m) { toast("The serial isn't a valid MAC, so they can't be swapped"); return; }
    var sn = c.mac; c.mac = m; c.sn = sn; render();
  });
  $("saveCur").addEventListener("click", function () { if (!S.cur.mac && !S.cur.sn) { toast("Nothing found yet"); return; } commit(); render(); afterManualFix(); });
  $("clearCur").addEventListener("click", function () { resetCurrent(); render(); });
  $("camStart").addEventListener("click", function () { unlockAudio(); startCamera(); });
  $("camStop").addEventListener("click", function () { stopCamera(); showPlaceholder("<b>Camera stopped</b><span>Press Start camera to continue.</span>"); still.hidden = true; showOverlay(false); badge(""); });
  $("liveResume").addEventListener("click", resumeLive);
  $("teachNow").addEventListener("click", function () { live.teachReq = true; });
  $("teachSkip").addEventListener("click", function () { finishTeach(null); });
  $("teachNoSn").addEventListener("click", teachNoSerial);
  $("undoBtn").addEventListener("click", undoLast);
  $("bridgeLive").addEventListener("click", function () { setBridgeLive(!bridge.liveOn); });
  $("camSelect").addEventListener("change", function (e) { startCamera(e.target.value); });
  $("camZoom").addEventListener("input", function (e) {
    S.settings.zoom = e.target.value; persist();
    if (cam.track) cam.track.applyConstraints({ advanced: [{ zoom: +e.target.value }] }).catch(function () {});
  });
  $("livePause").checked = !!S.settings.camPause;
  $("livePause").addEventListener("change", function (e) { S.settings.camPause = e.target.checked; persist(); });
  $("camTorch").addEventListener("click", function () {
    if (!cam.track) return; cam.torch = !cam.torch;
    cam.track.applyConstraints({ advanced: [{ torch: cam.torch }] }).catch(function () { toast("This camera's light can't be controlled"); });
  });
  $("bridgeConnect").addEventListener("click", connectBridge);
  $("bridgeUrl").value = S.settings.bridgeUrl;
  /* Served by the Scan Station helper (localhost)? Then the helper is this page's own origin: connect without asking. */
  if (topLevel && isLocalhost) {
    fetch("status", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (!j || !j.helper) return;
      S.helperHere = true;
      $("bridgeUrl").value = ""; $("bridgeUrl").placeholder = "This computer (" + location.host + ")";
      if (S.settings.source === "imager" && !bridge.es) connectBridge();
    }).catch(function () {});
  }
  $("batchName").addEventListener("change", function (e) {
    S.settings.batch = e.target.value.trim(); S.view = S.settings.batch; persist(); renderLog();
    toast(S.settings.batch ? "New scans go to batch " + S.settings.batch : "New scans have no batch name");
  });
  $("batchView").addEventListener("change", function (e) { var v = e.target.value; S.view = v === "*" ? "*" : v.slice(2); S.editId = null; renderLog(); });
  $("photoClose").addEventListener("click", function () { $("photoDlg").close(); });

  /* ---------------- export ---------------- */
  function csvCell(s) { s = s == null ? "" : String(s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  /* Excel turns long digit strings into 1.3E+12 and drops leading zeros unless the cell is written as ="...". */
  function excelCell(s) { return S.settings.excelSafe && /^(\d{12,}|0\d+)$/.test(s) ? '="' + s + '"' : s; }
  function build(sep, forExcel) {
    var rows = viewChrono(); if (!rows.length) return null;
    var cell = function (s) { s = s == null ? "" : String(s); if (forExcel) s = excelCell(s); return sep === "," ? csvCell(s) : s; };
    return ["MAC", "Serial", "Model", "BLE MAC", "Batch", "Scanned"].join(sep) + "\n" +
      rows.map(function (r) { return [fmtMac(r.mac), r.sn || "", r.model || "", r.ble ? fmtMac(r.ble) : "", r.batch || "", isoLocal(r.t)].map(cell).join(sep); }).join("\n");
  }
  function copy(text, msg) {
    if (!text) { toast("No scanned devices yet"); return; }
    var box = $("copybox");
    var fallback = function () { box.hidden = false; box.value = text; box.focus(); box.select(); toast("Press Ctrl+C to copy the selected text"); };
    try { navigator.clipboard.writeText(text).then(function () { box.hidden = true; toast(msg); }, fallback); } catch (e) { fallback(); }
  }
  $("copyTsv").addEventListener("click", function () { copy(build("\t", true), "Copied. Paste into Excel or Sheets."); });
  $("copyCsv").addEventListener("click", function () { copy(build(",", false), "Copied as CSV"); });
  $("copyMacs").addEventListener("click", function () { var r = viewChrono().filter(function (x) { return x.mac; }); copy(r.length ? r.map(function (x) { return fmtMac(x.mac); }).join("\n") : null, "Copied " + plural(r.length, "MAC")); });
  $("copySns").addEventListener("click", function () { var r = viewChrono().filter(function (x) { return x.sn; }); copy(r.length ? r.map(function (x) { return x.sn; }).join("\n") : null, "Copied " + plural(r.length, "serial")); });

  /* ---- local storage status: how many devices exist only in this browser ---- */
  function notDownloaded() { return viewRows().filter(function (r) { return !r.dl; }).length; }
  function renderStorage() {
    var n = notDownloaded(), total = viewRows().length, el = $("storeState");
    if (S.storageBroken) {
      el.className = "store bad";
      el.innerHTML = "<b>This browser isn't saving scans</b> (private window, or storage blocked or full). They will be lost when the page closes. Download now and after every few devices.";
    } else if (!total) {
      el.className = "store";
      el.innerHTML = "Scans are saved <b>only in this browser on this device</b>. Download a CSV when you finish a batch.";
    } else if (n) {
      el.className = "store warn";
      el.innerHTML = "<b>" + plural(n, "device") + " not downloaded yet.</b> Scans are saved only in this browser on this device and are lost if browsing data is cleared.";
    } else {
      el.className = "store ok";
      el.innerHTML = "<b>All " + plural(total, "device") + " downloaded.</b> They also stay in this browser until you clear them.";
    }
  }
  var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  function saveFile(name, data, type) {
    var blob = data instanceof Blob ? data : new Blob([data], { type: type || "text/csv;charset=utf-8" });
    /* An installed (home-screen) copy can't always download: hand the file to the share sheet there instead. */
    if (standalone && navigator.canShare) {
      try {
        var file = new File([blob], name, { type: blob.type });
        if (navigator.canShare({ files: [file] })) { navigator.share({ files: [file] }).catch(function () {}); return; }
      } catch (e) {}
    }
    var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  function stamp() { return isoLocal(Date.now()).replace(/[: ]/g, "-"); }
  function slug() { var b = S.view === "*" ? "" : S.view; return b ? b.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) + "-" : ""; }
  function downloadCsv() {
    var t = build(",", true); if (!t) { toast("No scanned devices yet"); return; }
    var rows = viewRows();
    saveFile("scan-station-" + slug() + stamp() + "-" + rows.length + "-devices.csv", "﻿" + t);   /* BOM so Excel reads UTF-8 */
    rows.forEach(function (r) { r.dl = true; });
    persist(); renderLog(); toast("Downloaded " + plural(rows.length, "device"));
  }
  /* ---- import files for cloud management portals ----
     Each serial appears once (the first scan wins). No BOM and no Excel protection: these go straight to an importer. */
  var IMPORTS = {
    aruba: { label: "Aruba Central", file: "aruba-central-import", header: ["Serial_No", "MAC_Address"], needMac: true,
             row: function (r) { return [r.sn, r.mac.toUpperCase().match(/.{2}/g).join(":")]; } },
    extreme: { label: "ExtremeCloud IQ", file: "extremecloud-iq-import", header: ["SerialNumber"], needMac: false,
               row: function (r) { return [r.sn]; } }
  };
  function downloadImport(kind) {
    var f = IMPORTS[kind], seen = {}, rows = [], used = [], noSn = 0, noMac = 0, dup = 0;
    viewChrono().forEach(function (r) {
      if (!r.sn) { noSn++; return; }
      if (f.needMac && !r.mac) { noMac++; return; }
      var k = r.sn.toUpperCase(); if (seen[k]) { dup++; return; } seen[k] = 1;
      rows.push(f.row(r)); used.push(r);
    });
    if (!rows.length) { toast(viewRows().length ? "No devices have what " + f.label + " needs" : "No scanned devices yet"); return; }
    var text = [f.header].concat(rows).map(function (cols) { return cols.map(csvCell).join(","); }).join("\r\n") + "\r\n";
    saveFile(f.file + "-" + slug() + stamp() + "-" + rows.length + ".csv", text);
    /* Only count a device as downloaded when the file holds both its serial and its MAC. */
    used.forEach(function (r) { if (f.needMac || !r.mac) r.dl = true; });
    persist(); renderLog();
    var skipped = [noSn ? noSn + " without a serial" : "", noMac ? noMac + " without a MAC" : "", dup ? plural(dup, "repeated serial") : ""].filter(Boolean);
    toast(f.label + " file: " + plural(rows.length, "device") + (skipped.length ? ". Left out " + skipped.join(", ") + "." : "."));
  }
  if (topLevel) {
    $("dlCsv").hidden = false; $("dlCsv").addEventListener("click", downloadCsv);
    $("imports").hidden = false;
    $("dlAruba").addEventListener("click", function () { downloadImport("aruba"); });
    $("dlExtreme").addEventListener("click", function () { downloadImport("extreme"); });
    $("dlPhotos").addEventListener("click", downloadPhotos);
  } else $("copyTsv").classList.add("primary");
  $("clearAll").addEventListener("click", function () {
    var b = $("clearAll"), n = notDownloaded(), rows = viewRows();
    if (!rows.length) { toast("Nothing to clear"); return; }
    if (b.dataset.armed) {
      rows.forEach(function (r) { if (r.photo) photoDel(r.id); });
      S.rows = S.rows.filter(function (r) { return !inView(r); });
      delete b.dataset.armed; S.editId = null; persist(); renderLog(); toast("Cleared " + plural(rows.length, "device"));
    } else {
      b.dataset.armed = "1";
      b.textContent = n ? "Clear anyway? " + n + " not downloaded" : "Tap again to clear " + plural(rows.length, "row");
      setTimeout(function () { if (b.dataset.armed) { delete b.dataset.armed; renderLog(); } }, 4000);
    }
  });

  /* ---------------- settings ---------------- */
  SETUP_KEYS.forEach(function (k) {
    var el = $(k);
    el.addEventListener(el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input", function () {
      S.settings[k] = el.type === "checkbox" ? el.checked : el.value;
      if (k === "snPat" || k === "ignPat") el.classList.toggle("invalid", safeRe(el.value) === undefined);
      persist(); render();
    });
  });
  syncSettingsUI();
  $("layouts").addEventListener("change", function (e) {
    var inp = e.target.closest("input[data-name], input[data-label]"); if (!inp) return;
    var isLabel = inp.hasAttribute("data-label"), id = isLabel ? inp.dataset.label : inp.dataset.name;
    var L = layouts().filter(function (x) { return x.id === id; })[0]; if (!L) return;
    if (isLabel) { L.label = inp.value.trim(); persist(); renderLayouts(); toast(L.label ? "Layout named " + L.label : "Layout name cleared"); }
    else { L.name = inp.value.trim(); persist(); toast(L.name ? "Devices with this layout and no model barcode are logged as " + L.name : "Model name cleared"); }
  });
  $("layouts").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-forget]"); if (!b) return;
    if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Confirm"; setTimeout(function () { if (b.isConnected) { delete b.dataset.armed; b.textContent = "Forget"; } }, 3000); return; }
    S.settings.layouts = layouts().filter(function (L) { return L.id !== b.dataset.forget; }); persist(); renderLayouts(); toast("Layout forgotten");
  });
  /* Setup file: layouts + matching settings. Load it again after browser data is cleared, or on another device. */
  $("layoutsSave").addEventListener("click", function () {
    var settings = {}; SETUP_KEYS.forEach(function (k) { settings[k] = S.settings[k]; });
    saveFile("scan-station-setup-" + stamp() + ".json", JSON.stringify({ scanStationSetup: 1, saved: isoLocal(Date.now()), layouts: layouts(), settings: settings }, null, 1), "application/json");
    toast("Setup downloaded: " + plural(layouts().length, "layout") + " and your matching rules");
  });
  $("layoutsFile").addEventListener("change", function (e) {
    var file = e.target.files[0]; e.target.value = ""; if (!file) return;
    file.text().then(function (txt) {
      var j = readSetup(JSON.parse(txt)), added = mergeLayouts(j.layouts), rules = false;
      if (j.settings && typeof j.settings === "object") SETUP_KEYS.forEach(function (k) {
        if (k in j.settings && typeof j.settings[k] === typeof defaults[k]) { S.settings[k] = j.settings[k]; rules = true; }
      });
      persist(); syncSettingsUI(); renderLayouts(); render();
      toast((added ? "Added " + plural(added, "layout") : "No new layouts") + (rules ? " and restored your matching rules" : ""));
    }).catch(function () { toast("That isn't a Scan Station setup file"); });
  });
  /* Common layouts published with the page (the layouts/ folder): offered when there are any. */
  var library = [];
  if (/^https?:$/.test(location.protocol)) {
    fetch("layouts/index.json", { cache: "no-cache" }).then(function (r) { return r.ok ? r.json() : []; }).then(function (list) {
      library = (Array.isArray(list) ? list : []).filter(function (x) { return x && typeof x.file === "string" && /^[A-Za-z0-9._-]+\.json$/.test(x.file); });
      $("layoutsLib").hidden = !library.length;
      $("layoutsLib").textContent = "Add common layouts (" + library.length + ")";
    }).catch(function () {});
  }
  $("layoutsLib").addEventListener("click", function () {
    Promise.all(library.map(function (x) {
      return fetch("layouts/" + x.file, { cache: "no-cache" }).then(function (r) { return r.json(); }).then(function (j) { return mergeLayouts(readSetup(j).layouts); }).catch(function () { return 0; });
    })).then(function (counts) {
      var added = counts.reduce(function (a, b) { return a + b; }, 0);
      persist(); renderLayouts(); toast(added ? "Added " + plural(added, "common layout") : "You already have all the common layouts");
    });
  });

  /* ---------------- start ---------------- */
  persist();   /* also tells us straight away whether this browser will keep anything */
  renderLayouts();
  render();
  var hashSrc = location.hash.slice(1);
  if (SOURCES.indexOf(hashSrc) >= 0) { try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {} }
  setSource(SOURCES.indexOf(hashSrc) >= 0 ? hashSrc : SOURCES.indexOf(S.settings.source) >= 0 ? S.settings.source : "camera");
  initDecoder().catch(function () {});
  /* Offline use and "Add to Home Screen": cache the page's own files. */
  if (topLevel && "serviceWorker" in navigator && window.isSecureContext && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register("sw.js" + (VER ? "?v=" + VER : "")).catch(function () {});
  }
  window.__scanStation = { processRead: processRead, state: S };
})();
