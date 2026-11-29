/* Runs the zxing barcode decoder off the page's main thread so the camera preview stays smooth. */
importScripts("vendor/zxing-reader.js");
var ready = ZXingWASM.prepareZXingModule({
  overrides: { locateFile: function (path, prefix) { return path.endsWith(".wasm") ? new URL("vendor/" + path, self.location.href).href : prefix + path; } },
  fireImmediately: true
});
self.onmessage = async function (e) {
  var d = e.data;
  try {
    await ready;
    var res = await ZXingWASM.readBarcodes(d.image, d.opts);
    self.postMessage({ id: d.id, ok: true, results: res.filter(function (r) { return r.isValid && r.text; }).map(function (r) {
      var p = r.position; return { text: r.text, format: r.format, poly: [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft] };
    }) });
  } catch (err) {
    self.postMessage({ id: d.id, ok: false, error: String((err && err.message) || err) });
  }
};
