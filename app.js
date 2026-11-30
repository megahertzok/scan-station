/* MAC & Serial Scan Station
   Every source (phone or web camera, Zebra SNAPI imager through the helper, keyboard-wedge scanner) produces a list of codes.
   One function, processRead(), sorts that list into MAC / serial / ignored and saves the box. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  /* Release version, taken from this script's own URL (index.html loads app.js?v=...). */
  var VER = (function () { try { return new URL(document.currentScript.src).searchParams.get("v") || ""; } catch (e) { return ""; } })();
  /* A cached page from another release would be missing elements this script needs. Reload once to get a matching pair. */
  if (!$("source") || !$("storeState") || !$("liveResume")) {
    var flag = "scan-station-reloaded";
    try { if (!sessionStorage.getItem(flag)) { sessionStorage.setItem(flag, "1"); location.reload(); return; } } catch (e) {}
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
    sound: true, dupBlock: false, ignRetail: true, source: "", bridgeUrl: ""
  };
  var examples = [
    { id: "ex1", mac: "001A2B3C4D5E", sn: "FDO2418A1KQ", t: Date.now() - 180000, example: true },
    { id: "ex2", mac: "001A2B3C4D9F", sn: "FDO2418A1KR", t: Date.now() - 120000, example: true },
    { id: "ex3", mac: "001A2B3C4E03", sn: "FDO2418A1KT", t: Date.now() - 60000, example: true }
  ];
  var S = {
    settings: Object.assign({}, defaults), rows: examples.slice(),
    cur: { mac: null, sn: null, model: "", ble: "" }, codes: [], prompt: "", sel: null, image: null, justSaved: false
  };
  try {
    var saved = JSON.parse(localStorage.getItem(STORE) || "null");
    if (saved) {
      if (saved.settings) S.settings = Object.assign({}, defaults, saved.settings);
      if (Array.isArray(saved.rows)) S.rows = saved.rows;
    }
  } catch (e) {}
  /* Everything is kept in this browser's localStorage on this device: no server, nothing shared.
     If the browser refuses to store (private window, storage full or blocked), say so loudly. */
  function persist() {
    try { localStorage.setItem(STORE, JSON.stringify({ settings: S.settings, rows: S.rows })); S.storageBroken = false; }
    catch (e) { S.storageBroken = true; }
  }
  var askedPersist = false;
  function askPersistentStorage() {
    /* Ask the browser not to clear this site's storage on its own (it may still decline). */
    if (askedPersist || !navigator.storage || !navigator.storage.persist) return;
    askedPersist = true;
    navigator.storage.persist().then(function (ok) { S.persisted = ok; renderStorage(); }, function () {});
  }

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
    /* The ignore pattern is for keyboard reads, which carry no barcode type. From images, product barcodes are
       recognised by type instead, so an all-digit serial in a Code 128 barcode (e.g. Extreme's 13 digits) is kept. */
    if (ign && ign.test(v) && (!format || isRetail(format))) return { kind: "ign", val: v, v: v, why: "matches the ignore pattern" };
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
  /* Pick the serial among the non-MAC codes using the trained layouts. Never guesses on an untrained label.
     `mac` is the MAC being tried as the main one; `others` are any other MACs on the label. A layout taught with
     a BLE MAC also says where that second MAC sits, which tells the two apart even with the label upside down. */
  function resolveSerial(mac, sns, aimed, others) {
    others = others || [];
    var best = null;
    if (sns.length) layouts().forEach(function (L) {
      var re = safeRe(L.re); if (!re) return;
      var ble = null, bleD = 0;
      if (L.mac2 && L.mac2.pos && others.length) {
        others.forEach(function (o) { var f = posFits({ pos: L.mac2.pos }, mac, o); if (f.ok && (!ble || f.d < bleD)) { ble = o; bleD = f.d; } });
        if (!ble) return;   /* the other MAC isn't where this layout's BLE MAC sits */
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
    if (!sns.length) return {};
    var manual = safeRe(S.settings.snPat);
    if (manual) { var m = sns.filter(function (c) { return manual.test(c.v); }); if (m.length) return { sn: m[0] }; }
    if (aimed) return { sn: sns[0] };   /* keyboard scanner: the person aimed at this one code */
    /* A MAC from a product we've trained: the serial just wasn't read in this frame. Wait instead of asking. */
    var oui = mac ? mac.val.slice(0, 6) : "";
    if (oui && layouts().some(function (L) { return (L.ouis || []).indexOf(oui) >= 0 || (L.bleOuis || []).indexOf(oui) >= 0; })) return { waiting: true };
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
    var sns = out.filter(function (c) { return c.kind === "sn"; });
    var aimed = !!opts.aimed && out.length === 1;
    /* Try each MAC as the main one; keep the reading a trained layout explains best. */
    var pick = null, waiting = false;
    (distinctMacs.length ? distinctMacs : [null]).forEach(function (m) {
      var r = resolveSerial(m, sns, aimed, distinctMacs.filter(function (x) { return x !== m; }));
      if (r.waiting) waiting = true;
      if (!pick || (r.layout && (!pick.r.layout || r.score < pick.r.score))) pick = { m: m, r: r };
    });
    var mac = pick.m, r = pick.r;
    var untrained = !r.layout && !r.sn && !waiting && sns.length > 0;
    var macAsk = untrained && distinctMacs.length > 1;          /* two MACs, layout unknown: ask which is the main one */
    var model = resolveModel(r.layout, mac, out, r.sn);
    return { codes: out, macs: distinctMacs, sns: sns, mac: mac, sn: r.sn || null, layout: r.layout || null,
             ble: r.ble || null, bleExpected: !!(r.layout && r.layout.mac2),
             model: model, modelExpected: !!(r.layout && r.layout.sku),
             ambiguous: untrained && !macAsk, macAsk: macAsk, waiting: waiting && !r.sn };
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

  /* ---------------- processing a read ---------------- */
  var codeSeq = 0;
  function processRead(items, opts) {
    opts = opts || {};
    var keepBox = opts.keepBox;
    S.quiet = !!opts.quiet;   /* live view shows its own green "Saved" bar */
    var a = analyze(items, { aimed: keepBox });          /* keyboard picklist: one code per pull, keep the other slot */
    if (!keepBox) S.cur = { mac: null, sn: null, model: "", ble: "" };
    S.prompt = ""; S.teach = null; S.justSaved = false; S.sel = null;
    a.codes.forEach(function (c) { c.id = ++codeSeq; c.used = false; });
    a.codes.forEach(function (c) {
      if (c.kind !== "mac" || c === a.mac) return;
      if (a.macAsk && a.macs.indexOf(c) >= 0) { c.kind = "macq"; c.note = "could be the main MAC"; }
      else if (c === a.ble) { c.kind = "ble"; c.note = "BLE MAC: kept, not uploaded"; }
      else if ((a.mac && c.val === a.mac.val) || (a.ble && c.val === a.ble.val)) { c.kind = "extra"; c.note = "same MAC repeated"; }
      else { c.kind = "extra"; c.note = "another MAC on the label"; }
    });
    if (a.macAsk && a.mac) { a.mac.kind = "macq"; a.mac.note = "could be the main MAC"; }
    if (a.sn) a.sns.forEach(function (s) { if (s !== a.sn) { s.kind = "ign"; s.note = a.layout ? "not where the trained layout puts the serial" : "not the serial"; } });
    else if (!a.ambiguous) a.sns.forEach(function (s) { s.kind = "ign"; s.note = "doesn't match a trained layout"; });
    if (a.ambiguous || a.macAsk) a.sns.forEach(function (s) { s.kind = "cand"; s.note = "could be the serial"; });
    if (a.ambiguous) {
      S.teach = { stage: "sn", main: a.mac, ble: null };
      S.prompt = "New label layout. Tap the serial number's outline on the picture (or press \u201cThis is the serial\u201d below). You only do this once per layout.";
    }
    if (a.macAsk) {
      S.teach = { stage: "mac" };
      S.prompt = "New label layout with more than one MAC address. Tap the main MAC, the one to upload. The other is kept as the BLE MAC.";
    }
    if (a.model) { a.model.kind = "model"; a.model.note = "model / SKU"; }
    if (!keepBox) { S.cur.model = a.model ? a.model.v : (a.layout && a.layout.name) || ""; S.cur.ble = a.ble ? a.ble.val : ""; }
    S.codes = keepBox ? a.codes.concat(S.codes.filter(function (c) { return c.used; })).slice(0, 12) : a.codes;
    if (a.mac && !a.macAsk) assign("mac", a.mac.val, a.mac);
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
      S.rows.unshift({ id: "r" + Date.now() + Math.random().toString(36).slice(2, 6), mac: c.mac, sn: c.sn, model: c.model || "", ble: c.ble || "", t: Date.now(), dupMac: dupMac, dupSn: dupSn, fresh: true });
      if (dupMac || dupSn) { beep("dup"); toast("Saved, but this " + (dupMac ? "MAC" : "serial") + " was already logged"); }
      else { beep("ok"); if (!S.quiet) toast("Saved " + fmtMac(c.mac || "") + (c.mac && c.sn ? "  /  " : "") + (c.sn || "")); }
    }
    S.codes.forEach(function (x) { if (x.used) x.used = "saved"; if (x.kind === "cand") { x.kind = "extra"; x.note = ""; } });
    S.justSaved = true; S.prompt = "";
    S.lastSaved = { mac: c.mac, sn: c.sn, model: c.model || "", ble: c.ble || "" };
    askPersistentStorage();
    S.cur = { mac: null, sn: null, model: "", ble: "" };
    persist();
  }
  function resetBox() {
    S.cur = { mac: null, sn: null, model: "", ble: "" }; S.prompt = ""; S.teach = null;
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
  function roundPos(p) { return p ? { u: +p.u.toFixed(3), v: +p.v.toFixed(3), w: +p.w.toFixed(3) } : null; }
  /* Step 0 (labels with two MACs): the person tapped the main MAC. The other becomes the BLE MAC. */
  function chooseMac(c) {
    var others = S.codes.filter(function (x) { return x !== c && (x.kind === "macq" || x.kind === "mac") && x.val !== c.val; });
    S.codes.forEach(function (x) { if (x !== c && x.kind === "macq" && x.val === c.val) { x.kind = "extra"; x.note = "same MAC repeated"; } });
    c.kind = "mac"; c.note = "taught as the main MAC";
    var ble = others[0] || null;
    others.forEach(function (o, i) { o.kind = i === 0 ? "ble" : "extra"; o.note = i === 0 ? "BLE MAC: kept, not uploaded" : "another MAC on the label"; });
    S.cur.ble = ble ? ble.val : "";
    S.teach = { stage: "sn", main: c, ble: ble };
    assign("mac", c.val, c);
    S.prompt = "Now tap the serial number.";
    render(); afterManualFix();
  }
  /* Step 1: the person tapped the serial. If the label has a position frame (a MAC), ask for the model next. */
  function teachLayout(f) {
    var t = S.teach || {};
    var mac = t.main || S.codes.find(function (c) { return c.kind === "mac" && c.used; }) || S.codes.find(function (c) { return c.kind === "mac"; });
    var pos = mac && mac.poly && f.poly ? relPos(mac.poly, f.poly) : null;
    S.codes.forEach(function (x) { if (x !== f && (x.kind === "cand" || x.kind === "sn")) { x.kind = "ign"; x.note = ""; } });
    f.kind = "sn"; f.note = "taught as the serial";
    S.teach = { stage: "sku", sn: f, mac: mac, pos: pos, ble: t.ble || null };
    if (pos) {
      S.prompt = "Now tap the model or SKU barcode, so the log shows which model each box is. No model barcode? Press Skip.";
      render(); afterManualFix(); return;
    }
    finishTeach(null);
  }
  /* Step 2: the model barcode (or none). Save the layout and the box. */
  function finishTeach(skuCode) {
    var t = S.teach; if (!t || t.stage !== "sku") return;
    S.teach = null; S.prompt = "";
    var f = t.sn, mac = t.mac, pos = t.pos;
    var re = pos ? loosePattern(f.v) : learnPattern(f.v);
    var macHex = mac ? macFromAny(mac.v) : null, oui = macHex ? macHex.slice(0, 6) : "";
    var sku = skuCode && mac && mac.poly && skuCode.poly ? { fmt: skuCode.format || "", pos: roundPos(relPos(mac.poly, skuCode.poly)) } : null;
    var mac2 = t.ble && mac && mac.poly && t.ble.poly ? { pos: roundPos(relPos(mac.poly, t.ble.poly)) } : null;
    var bleOui = t.ble ? t.ble.val.slice(0, 6) : "";
    var same = layouts().find(function (L) {
      return L.re === re && (L.fmt || "") === (f.format || "") && !L.pos === !pos && (!pos || Math.hypot(L.pos.u - pos.u, L.pos.v - pos.v) <= POS_TOL);
    });
    if (same) {
      if (oui && (same.ouis || (same.ouis = [])).indexOf(oui) < 0) same.ouis.push(oui);
      if (sku) { same.sku = sku; same.skuExample = skuCode.v; }
      if (mac2) { same.mac2 = mac2; if ((same.bleOuis || (same.bleOuis = [])).indexOf(bleOui) < 0) same.bleOuis.push(bleOui); }
    } else layouts().push({ id: Date.now().toString(36), re: re, fmt: f.format || "", pos: roundPos(pos), ouis: oui ? [oui] : [],
                            example: f.v, sku: sku, skuExample: skuCode ? skuCode.v : "", mac2: mac2, bleOuis: bleOui ? [bleOui] : [],
                            name: "", created: Date.now() });
    persist(); renderLayouts();
    if (skuCode) { skuCode.kind = "model"; skuCode.note = "taught as the model / SKU"; S.cur.model = skuCode.v; }
    assign("sn", f.v, f);
    toast(same ? "Layout updated. Boxes like this are read automatically." : "Layout saved. Boxes like this are now read automatically.");
    render(); afterManualFix();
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
    var model = (L.sku ? " \u00b7 model from the barcode " + (L.skuExample ? "like " + L.skuExample : "") : " \u00b7 no model barcode") +
      (L.mac2 ? " \u00b7 second MAC kept as BLE MAC" : "");
    return { title: "Serial like " + L.example, detail: n + " " + shape + (L.fmt ? ", " + L.fmt : "") + ", " + where + model +
             ((L.ouis || []).length ? " \u00b7 MAC starts " + L.ouis.map(function (o) { return o.match(/.{2}/g).join(":"); }).join(", ") : "") };
  }
  function renderLayouts() {
    var list = layouts(), el = $("layouts");
    $("layoutsEmpty").hidden = list.length > 0;
    el.innerHTML = list.map(function (L) {
      var d = describeLayout(L);
      return '<li><div style="min-width:0"><div class="raw">' + esc(d.title) + '</div><div class="sub">' + esc(d.detail) + '</div>' +
        '<input class="lname" type="text" data-name="' + esc(L.id) + '" value="' + esc(L.name || "") + '" placeholder="Model name, used when there is no model barcode" aria-label="Model name for this layout"></div>' +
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
      try { w = new Worker("decoder-worker.js" + (VER ? "?v=" + VER : "")); } catch (e) { reject(e); return; }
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
    var short = { mac: "MAC", ble: "BLE", macq: "MAC?", sn: "S/N", cand: "S/N?", model: "MODEL", ign: "", extra: "", unk: "" };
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

  /* Decode a single still picture (a Zebra snapshot, if the scanner sends one). */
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

  /* ---------------- live view ----------------
     Shared by the phone/web camera and the Zebra imager's video. Every frame is decoded. When the same MAC + serial
     (and model, if the layout has one) are read in consecutive frames, the box is saved and scanning carries on.
     A MAC already in the log is skipped, so the box still in view isn't logged twice. Only a label layout that
     hasn't been taught freezes the picture and asks. */
  var live = { frozen: false, busy: false, streak: 0, lastKey: "", frames: [] };
  var cam = { stream: null, running: false, wake: null, track: null, torch: false };
  function isLogged(mac) { return S.rows.some(function (r) { return !r.example && r.mac === mac; }); }
  function realCount() { return S.rows.filter(function (r) { return !r.example; }).length; }
  function savedText() { var l = S.lastSaved; return "Saved #" + realCount() + "  " + fmtMac(l.mac) + "  " + l.sn + (l.model ? "  " + l.model : ""); }
  function flashSaved(text) {
    var st = $("stage"); st.classList.remove("saved"); void st.offsetWidth; st.classList.add("saved");
    var bar = $("savedBar"); bar.textContent = text; bar.hidden = false;
  }
  function freezeLive(w, h) {
    still.width = w; still.height = h; sctx.drawImage(work, 0, 0);
    still.hidden = false; $("video").hidden = true; live.frozen = true;
  }
  async function liveFrame(draw, w, h) {
    live.busy = true;
    try {
      var t0 = performance.now();
      if (work.width !== w) work.width = w;
      if (work.height !== h) work.height = h;
      draw(wctx);
      var items = await decodeCanvas(work, wctx, LIVE_OPTS);
      var pre = analyze(items);
      if (items.length && (!pre.mac || (!pre.sn && !pre.ambiguous && !pre.macAsk) || (pre.modelExpected && !pre.model) || (pre.bleExpected && !pre.ble))) {
        /* Something is missing: look again at just the label area, magnified, to catch small or thin barcodes. */
        var more = await decodeRegion(work, items, 2);
        var have = {}; items.forEach(function (it) { have[it.text] = 1; });
        more.forEach(function (it) { if (!have[it.text]) { items.push(it); have[it.text] = 1; } });
      }
      live.frames.push(performance.now() - t0); if (live.frames.length > 10) live.frames.shift();
      if (live.frozen) return;
      var a = analyze(items);
      a.codes.forEach(function (c, i) {
        c.id = "live" + i;
        if (c === a.model) c.kind = "model";
        else if (c === a.ble) c.kind = "ble";
        else if (a.macAsk && c.kind === "mac") c.kind = "macq";
      });
      drawOverlay(w, h, a.codes);
      var logged = a.mac && isLogged(a.mac.val);
      var noModel = a.sn && a.modelExpected && !a.model;
      var noBle = a.sn && a.bleExpected && !a.ble;
      var asking = a.ambiguous || a.macAsk;
      /* Untrained labels are asked about only once the same codes are seen in 3 frames; a missing model
         barcode gets a few extra frames before the box is saved without it. */
      var key = a.mac && (a.sn || asking) && !logged
        ? a.mac.val + "|" + (a.sn ? a.sn.val + "|" + (a.model ? a.model.v : "") + "|" + (a.ble ? a.ble.val : "")
                                  : "?" + a.macs.map(function (c) { return c.val; }).sort().join(",") + "?" + a.sns.map(function (c) { return c.v; }).sort().join(",")) : "";
      var ms = Math.round(live.frames.reduce(function (x, y) { return x + y; }, 0) / live.frames.length);
      var speed = "  \u00b7 " + ms + " ms/frame";
      if (!items.length) badge("Looking for a label…" + speed);
      else if (logged) badge("Already logged " + fmtMac(a.mac.val) + ". Next box." + speed);
      else if (!a.mac) badge(items.length + " codes, no MAC yet. Get closer or zoom in." + speed);
      else if (!a.sn && !asking) badge("MAC found, looking for the serial" + (a.waiting ? " where this layout puts it" : "") + "…" + speed);
      else if (asking) badge("New label layout. Hold steady…" + speed);
      else if (noModel) badge("Looking for the model barcode…" + speed);
      else if (noBle) badge("Looking for the BLE MAC…" + speed);
      else badge("Hold steady…" + speed);
      if (key) {
        live.streak = key === live.lastKey ? live.streak + 1 : 1; live.lastKey = key;
        var need = asking ? 3 : (noModel || noBle) ? 6 : 2;
        if (live.streak >= need) {
          live.streak = 0;
          var pause = asking || $("livePause").checked;
          if (pause) freezeLive(w, h);
          var saved = processRead(items, { quiet: true });
          drawOverlay(w, h, S.codes);
          if (saved) flashSaved(savedText());
          if (pause) { badge(saved ? "Saved. Press Next box." : a.macAsk ? "Tap the main MAC's outline. Scanning continues after." : "Tap the serial number's outline. Scanning continues after."); $("liveResume").hidden = false; }
        }
      } else { live.streak = 0; live.lastKey = ""; }
    } catch (e) { badge(e.message); }
    finally { live.busy = false; }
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
  function resumeLive() {
    live.frozen = false; live.streak = 0; live.lastKey = "";
    $("liveResume").hidden = true;
    if (cam.running) { still.hidden = true; $("video").hidden = false; }
    badge("Looking for a label…");
  }
  function afterManualFix() {
    if (S.image || live.frozen) drawOverlay(still.width, still.height, S.codes);
    if (live.frozen && S.justSaved) {
      flashSaved(savedText());
      $("stage").scrollIntoView({ block: "start", behavior: "smooth" });
      if (!$("livePause").checked) setTimeout(resumeLive, 600); else badge("Saved. Press Next box.");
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
    cam.running = true; resumeLive();
    $("camStart").hidden = true; $("camStop").hidden = false;
    camLoop();
  }
  async function camLoop() {
    if (!cam.running) return;
    var v = $("video");
    if (!live.frozen && !live.busy && v.videoWidth) await liveFrame(function (ctx) { ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight); }, v.videoWidth, v.videoHeight);
    setTimeout(camLoop, 30);
  }
  function stopCamera() {
    cam.running = false;
    if (cam.stream) cam.stream.getTracks().forEach(function (t) { t.stop(); });
    cam.stream = null; cam.track = null;
    try { if (cam.wake) cam.wake.release(); } catch (e) {} cam.wake = null;
    $("video").hidden = true;
    $("camStart").hidden = false; $("camStop").hidden = true; $("liveResume").hidden = true; $("camTorch").hidden = true; $("camZoomWrap").hidden = true;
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
        if (msg.type === "frame" && (live.frozen || live.busy || bridge.decoding)) return;   /* drop frames while busy: stay current */
        bridge.decoding = true;
        var bin = atob(msg.data), u8 = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        createImageBitmap(new Blob([u8], { type: msg.mime || "image/jpeg" })).then(function (bmp) {
          bridge.decoding = false;
          if (S.settings.source !== "imager") { if (bmp.close) bmp.close(); return; }
          onImagerFrame(bmp);
        }, function () { bridge.decoding = false; });
      }
    };
  }
  function onImagerFrame(bmp) {
    if (live.frozen) { if (bmp.close) bmp.close(); return; }
    if (still.width !== bmp.width) still.width = bmp.width;
    if (still.height !== bmp.height) still.height = bmp.height;
    sctx.drawImage(bmp, 0, 0); still.hidden = false; showPlaceholder("");
    if (live.busy) { if (bmp.close) bmp.close(); return; }
    liveFrame(function (ctx) { ctx.drawImage(bmp, 0, 0); }, bmp.width, bmp.height).then(function () { if (bmp.close) bmp.close(); });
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

  /* ---------------- sources ---------------- */
  var SOURCES = ["camera", "imager", "keyboard"];
  function setSource(src) {
    S.settings.source = src; persist();
    $("source").value = src;
    SOURCES.forEach(function (s) { $("ctl-" + s).hidden = s !== src; });
    if (src !== "camera") stopCamera();
    if (src !== "imager" && bridge.es) disconnectBridge();
    live.frozen = false; $("liveResume").hidden = true;
    still.hidden = true; showOverlay(false); badge(""); S.image = null; $("savedBar").hidden = true;
    $("liveOpts").hidden = src === "keyboard";
    var ph = {
      camera: canLiveCamera ? "<b>Live camera</b><span>Press Start camera, then move from box to box. Each box saves itself.</span>" : null,
      imager: "<b>Zebra SNAPI imager</b><span>Needs the Scan Station helper running on the PC the scanner is plugged into. Connect, then hold the trigger or press Start live view.</span>",
      keyboard: "<b>Scanner in keyboard mode</b><span>Aim at the MAC and pull, then the serial. With Picklist mode on, only the code under the dot is read.</span>"
    }[src];
    if (src === "camera" && !canLiveCamera) showCameraUnavailable(); else showPlaceholder(ph);
    if (src === "keyboard") updateKb();
    if (src === "imager" && S.helperHere && !bridge.es) connectBridge();
  }
  $("source").addEventListener("change", function (e) { setSource(e.target.value); });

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
    var m = c.model || "";
    $("slotModel").classList.toggle("filled", !!m); $("modelVal").classList.toggle("empty", !m);
    $("modelVal").textContent = m || "Not found yet"; $("modelState").textContent = m ? "found" : "optional";
    $("prompt").hidden = !S.prompt; $("prompt").textContent = S.prompt;
    $("teachSkip").hidden = !(S.teach && S.teach.stage === "sku");
    var bl = c.ble || "";
    $("slotBle").classList.toggle("filled", !!bl); $("bleVal").classList.toggle("empty", !bl);
    $("bleVal").textContent = bl ? fmtMac(bl) : "None"; $("bleState").textContent = bl ? "found" : "if on label";

    var labels = { mac: "MAC", ble: "BLE MAC", macq: "MAC?", sn: "Serial", model: "Model", ign: "Ignored", extra: "Extra", unk: "Unknown", cand: "Serial?" };
    $("codesEmpty").hidden = S.codes.length > 0;
    var order = { mac: 0, macq: 0, ble: 1, sn: 2, model: 3, cand: 4, extra: 5, unk: 6, ign: 7 };
    var list = S.codes.slice().sort(function (a, b) { return (a.kind in order ? order[a.kind] : 9) - (b.kind in order ? order[b.kind] : 9); });
    $("codes").innerHTML = list.map(function (f) {
      var status = f.used === "saved" ? "saved" : f.used ? "in box" : "";
      var btns = "";
      var st = S.teach && S.teach.stage;
      if (st === "mac") {
        if (f.kind === "macq") btns = '<button class="small primary" type="button" data-mainmac="' + f.id + '">Main MAC</button>';
      } else if (st === "sku") {
        if (f !== S.teach.sn && f.kind !== "mac" && f.kind !== "ble") btns = '<button class="small primary" type="button" data-model="' + f.id + '">This is the model</button>';
      } else if (!f.used && !S.justSaved && f.kind !== "model" && f.kind !== "ble") {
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
    renderStorage();
    $("barCount").innerHTML = real.length ? "<b>" + real.length + "</b> box" + (real.length === 1 ? "" : "es") + " logged" : "";
    var total = S.rows.length;
    $("rows").innerHTML = S.rows.map(function (r, i) {
      var flags = (r.example ? '<span class="chip ex">Example</span>' : "") +
        (r.dupMac ? ' <span class="chip dup">Dup MAC</span>' : "") + (r.dupSn ? ' <span class="chip dup">Dup S/N</span>' : "");
      return '<tr class="' + (r.example ? "example" : "") + (r.fresh ? " new" : "") + '">' +
        '<td class="num">' + (total - i) + '</td>' +
        '<td class="copy" data-copy="' + esc(r.mac ? fmtMac(r.mac) : "") + '" title="Click to copy">' + (r.mac ? esc(fmtMac(r.mac)) : '<span style="color:var(--muted)">none</span>') + '</td>' +
        '<td class="copy" data-copy="' + esc(r.sn || "") + '" title="Click to copy">' + (r.sn ? esc(r.sn) : '<span style="color:var(--muted)">none</span>') + '</td>' +
        '<td class="copy model" data-copy="' + esc(r.model || "") + '" title="Click to copy">' + esc(r.model || "") + '</td>' +
        '<td class="copy ble" data-copy="' + esc(r.ble ? fmtMac(r.ble) : "") + '" title="Click to copy">' + (r.ble ? esc(fmtMac(r.ble)) : "") + '</td>' +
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
    var st = S.teach && S.teach.stage;
    if (st === "mac") { if (c.kind === "macq" || c.kind === "mac") chooseMac(c); return; }
    if (st === "sn") { if (c.kind !== "mac" && c.kind !== "ble" && c.kind !== "macq") { teachLayout(c); render(); } return; }
    if (st === "sku") { if (c !== S.teach.sn && c.kind !== "mac" && c.kind !== "ble") finishTeach(c); return; }
    selectCode(c.id);
  });
  $("codes").addEventListener("click", function (e) {
    var l = e.target.closest("button[data-learn]");
    var find = function (id) { return S.codes.find(function (x) { return String(x.id) === id; }); };
    if (l) { var lf = find(l.dataset.learn); if (lf) { teachLayout(lf); render(); } return; }
    var mm = e.target.closest("button[data-mainmac]");
    if (mm) { var mc = find(mm.dataset.mainmac); if (mc) chooseMac(mc); return; }
    var md = e.target.closest("button[data-model]");
    if (md) { var mf = find(md.dataset.model); if (mf) finishTeach(mf); return; }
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
  $("liveResume").addEventListener("click", resumeLive);
  $("teachSkip").addEventListener("click", function () { finishTeach(null); });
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
    return ["MAC", "Serial", "Model", "BLE MAC", "Scanned"].join(sep) + "\n" + rows.map(function (r) { return [fmtMac(r.mac), r.sn || "", r.model || "", r.ble ? fmtMac(r.ble) : "", isoLocal(r.t)].map(cell).join(sep); }).join("\n");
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
  /* ---- local storage status: how many boxes exist only in this browser ---- */
  function notDownloaded() { return S.rows.filter(function (r) { return !r.example && !r.dl; }).length; }
  function renderStorage() {
    var n = notDownloaded(), total = realCount(), el = $("storeState");
    if (S.storageBroken) {
      el.className = "store bad";
      el.innerHTML = "<b>This browser isn't saving scans</b> (private window, or storage blocked or full). They will be lost when the page closes. Download now and after every few boxes.";
    } else if (!total) {
      el.className = "store";
      el.innerHTML = "Scans are saved <b>only in this browser on this device</b>. Download a CSV when you finish a batch.";
    } else if (n) {
      el.className = "store warn";
      el.innerHTML = "<b>" + n + " box" + (n === 1 ? "" : "es") + " not downloaded yet.</b> Scans are saved only in this browser on this device and are lost if browsing data is cleared.";
    } else {
      el.className = "store ok";
      el.innerHTML = "<b>All " + total + " box" + (total === 1 ? "" : "es") + " downloaded.</b> They also stay in this browser until you clear the log.";
    }
  }
  function saveFile(name, text, bom) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([(bom ? "\ufeff" : "") + text], { type: "text/csv;charset=utf-8" }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  function stamp() { return isoLocal(Date.now()).replace(/[: ]/g, "-"); }
  function markDownloaded() { S.rows.forEach(function (r) { if (!r.example) r.dl = true; }); persist(); render(); }
  function downloadCsv() {
    var t = build(","); if (!t) { toast("No scanned boxes yet"); return; }
    var n = realCount();
    saveFile("scan-station-" + stamp() + "-" + n + "-boxes.csv", t, true);   /* BOM so Excel reads UTF-8 */
    markDownloaded(); toast("Downloaded " + n + " box" + (n === 1 ? "" : "es"));
  }

  /* ---- import files for cloud management portals ----
     Each serial appears once (the first scan wins). No BOM: import tools can read it as part of the first header. */
  var IMPORTS = {
    aruba: {
      label: "Aruba Central", file: "aruba-central-import",
      /* Serial_No and MAC_Address are the required columns; MAC as 11:22:33:44:AA:BB */
      header: ["Serial_No", "MAC_Address"], needMac: true,
      row: function (r) { return [r.sn, r.mac.toUpperCase().match(/.{2}/g).join(":")]; }
    },
    extreme: {
      label: "ExtremeCloud IQ", file: "extremecloud-iq-import",
      /* Only SerialNumber is required, and unused columns must be left out */
      header: ["SerialNumber"], needMac: false,
      row: function (r) { return [r.sn]; }
    }
  };
  function downloadImport(kind) {
    var f = IMPORTS[kind], seen = {}, rows = [], noSn = 0, noMac = 0, dup = 0;
    realRows().forEach(function (r) {
      if (!r.sn) { noSn++; return; }
      if (f.needMac && !r.mac) { noMac++; return; }
      var k = r.sn.toUpperCase(); if (seen[k]) { dup++; return; } seen[k] = 1;
      rows.push(f.row(r));
    });
    if (!rows.length) { toast(realCount() ? "No boxes have what " + f.label + " needs" : "No scanned boxes yet"); return; }
    var text = [f.header].concat(rows).map(function (cols) { return cols.map(csvCell).join(","); }).join("\r\n") + "\r\n";
    saveFile(f.file + "-" + stamp() + "-" + rows.length + ".csv", text, false);
    markDownloaded();
    var skipped = [noSn ? noSn + " without a serial" : "", noMac ? noMac + " without a MAC" : "", dup ? dup + " repeated serial" + (dup > 1 ? "s" : "") : ""].filter(Boolean);
    toast(f.label + " file: " + rows.length + " device" + (rows.length === 1 ? "" : "s") + (skipped.length ? ". Left out " + skipped.join(", ") + "." : ""));
  }
  if (topLevel) {
    $("dlCsv").hidden = false; $("dlCsv").addEventListener("click", downloadCsv);
    $("imports").hidden = false;
    $("dlAruba").addEventListener("click", function () { downloadImport("aruba"); });
    $("dlExtreme").addEventListener("click", function () { downloadImport("extreme"); });
  }
  else { $("copyTsv").classList.add("primary"); }
  $("clearAll").addEventListener("click", function () {
    var b = $("clearAll"), n = notDownloaded();
    if (b.dataset.armed) { S.rows = []; persist(); render(); delete b.dataset.armed; b.textContent = "Clear all"; toast("Log cleared"); }
    else {
      b.dataset.armed = "1";
      b.textContent = n ? "Clear anyway? " + n + " not downloaded" : "Click again to clear " + realRows().length + " rows";
      setTimeout(function () { delete b.dataset.armed; b.textContent = "Clear all"; }, 4000);
    }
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
  $("layouts").addEventListener("change", function (e) {
    var inp = e.target.closest("input[data-name]"); if (!inp) return;
    var L = layouts().find(function (x) { return x.id === inp.dataset.name; }); if (!L) return;
    L.name = inp.value.trim(); persist(); toast(L.name ? "Boxes with this layout and no model barcode are logged as " + L.name : "Layout name cleared");
  });
  $("layouts").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-forget]"); if (!b) return;
    if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Confirm"; setTimeout(function () { if (b.isConnected) { delete b.dataset.armed; b.textContent = "Forget"; } }, 3000); return; }
    S.settings.layouts = layouts().filter(function (L) { return L.id !== b.dataset.forget; }); persist(); renderLayouts(); toast("Layout forgotten");
  });
  persist();   /* also tells us straight away whether this browser will keep anything */
  renderLayouts();
  render();
  var hashSrc = location.hash.slice(1);
  setSource(SOURCES.indexOf(hashSrc) >= 0 ? hashSrc : SOURCES.indexOf(S.settings.source) >= 0 ? S.settings.source : "camera");
  initDecoder().catch(function () {});
  window.__scanStation = { processRead: processRead, decodeCanvas: decodeCanvas, state: S };
})();
