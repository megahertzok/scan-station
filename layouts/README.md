# Common label layouts

Layouts published here are offered on the page under **Matching rules → Add common layouts**, so nobody has to teach them again.

## Add a layout

1. On the page, teach the label, then give the layout a clear name under **Matching rules** (for example `Aruba AP-635 box` or `Mist AP45 device label`).
2. Press **Download setup**. You get a `scan-station-setup-….json` file.
3. Put the file in this folder with a short name, for example `aruba-ap-boxes.json`. A file may hold several layouts. You can delete its `"settings"` block; only `"layouts"` is used from here.
4. Add it to `index.json`:

```json
[
  { "file": "aruba-ap-boxes.json", "name": "Aruba AP boxes" },
  { "file": "mist-ap-labels.json", "name": "Mist AP device labels" }
]
```

File names may use letters, digits, dots, dashes and underscores, and must end in `.json`.

## What a layout holds

| Field | Meaning |
|---|---|
| `label` | The layout's name |
| `re`, `fmt` | The serial's shape (length and kind of characters) and barcode type |
| `pos` | Where the serial sits, measured from the MAC barcode in MAC-barcode lengths (`u` along the bars, `v` across, `w` relative length) |
| `sku` | Where the model / SKU barcode sits, if the label has one |
| `mac2` | Where a second (BLE) MAC sits, if the label has one |
| `ouis`, `bleOuis` | MAC prefixes seen with this layout |
| `name` | Model to log when the label has no model barcode |
| `noSn` | The label has a MAC but no serial barcode |

A layout contains no scanned devices: only shapes, positions and MAC vendor prefixes.
