# MAC & Serial Scan Station

### ▶ Open the app: **<https://megahertzok.github.io/scan-station/>**

Point a phone camera at the label on a network device or its box. The page reads every barcode in view, picks out the **MAC address**, **serial number**, **model / SKU** and (optionally) **BLE MAC**, and logs each device once, hands-free. Download the log as a CSV, or as an import file for Aruba Central or ExtremeCloud IQ.

Nothing to install and no account. It runs in the browser, and your scans stay on your device.

## Quick start

1. Open **<https://megahertzok.github.io/scan-station/>** on your phone (or a PC with a webcam).
2. Press **Start camera** and allow camera access.
3. Point at a label. The first time the page sees a label layout, it freezes and asks you to tap the serial number (then the model barcode, or **Skip**). You do this once per layout.
4. Move from label to label. Each device saves itself with a beep and a green bar. Several labels in view are all saved.
5. Press **Download CSV** when you finish.

The page's own **How it works** section (at the bottom) explains everything in more detail.

## Features

- **Hands-free scanning** from a phone or webcam, on boxes or on the devices themselves.
- **Trained label layouts**: the serial, model and BLE MAC are found by where they sit relative to the MAC barcode, so other barcodes (country of origin, quantity, part numbers, UPC) are ignored. Works at any distance or angle, and upside down.
- **Batches**: give a job a name; download, import files and Clear work per batch.
- **Undo** the last save, and **Edit** any row.
- **Import files** for Aruba Central (`Serial_No,MAC_Address`) and ExtremeCloud IQ (`SerialNumber`).
- **Setup files**: download your layouts and matching rules as one file and load them again later or on another device.
- **Optional photo** of each label, downloadable as a ZIP.
- **Works offline** and can be added to the phone's Home Screen like an app.
- Other sources: a Zebra imager scanner on Windows, or any barcode scanner in keyboard mode.

## Where scans are kept

Scans, layouts and photos are stored in the browser on that device only. There is no server and nothing is shared or uploaded. They survive closing the page, but are erased when browsing or site data is cleared, a private window forgets them when it closes, and Safari (every browser on iPhone) may erase them if the page isn't opened for 7 days. A copy added to the Home Screen is exempt from that, but keeps its own separate log.

Press **Download CSV** when you finish a batch. The page shows how many devices haven't been downloaded yet and warns before clearing any of them. Keep a **setup file** (Matching rules → Download setup) so your trained layouts can be restored.

## Label layouts

- A new layout asks once: tap the serial, then the model barcode (or Skip). Labels with two MAC addresses first ask which is the main one; the other is logged as the BLE MAC (turn this off under Matching rules if you don't need it).
- A label with a MAC but no serial barcode: press **No serial number**.
- If a label is in view but nothing happens for a few seconds, press **Teach this label**.
- Teach one label at a time, with other labels out of view.
- Under **Matching rules** you can name each layout, set a model to log when the label has no model barcode, or Forget a layout.

### Common layouts

The [`layouts/`](layouts/) folder is for layouts worth sharing. Any listed there appear on the page as **Add common layouts**. See [`layouts/README.md`](layouts/README.md) for how to add one from a setup file.

## Import files

| Portal | Columns | Notes |
|---|---|---|
| Aruba Central | `Serial_No`, `MAC_Address` | MAC as `11:22:33:44:AA:BB`. Devices without a MAC are left out. |
| ExtremeCloud IQ | `SerialNumber` | Only the required column, as the template asks for unused columns to be removed. |

Each serial appears once and devices without a serial are left out. The files cover the batch being shown. The BLE MAC is never included.

## Set up the Zebra SNAPI imager (Windows only)

This uses a Zebra imager scanner (for example a DS3678) as the camera, showing what the scanner sees in the page. It needs a **Windows PC**: Zebra's driver and the helper program don't run on Mac, Linux, phones or tablets.

1. **Install Zebra's CoreScanner driver**: <https://www.zebra.com/us/en/support-downloads/software/scanner-software/corescanner-driver.html>
2. **Switch the scanner to "USB SNAPI with Imaging" mode.** The easy way is Zebra's free **123Scan** utility: <https://www.zebra.com/us/en/support-downloads/software/scanner-software/123scan-utility.html>. Plug in the scanner (a cordless one in its cradle), open its configuration and change the USB host type. You can also scan the "SNAPI with Imaging" barcode in the scanner's Product Reference Guide.
3. **Download this project**: [ZIP file](https://github.com/megahertzok/scan-station/archive/refs/heads/main.zip). Unzip it anywhere.
4. Open the `helper` folder and **double-click `Start-ScanStation.cmd`**. A window opens showing what the helper is doing (leave it open), and the page opens in your browser at `http://localhost:8737`.
5. In the page, choose **Zebra SNAPI imager** as the Source and press **Connect**. Hold the trigger to show what the scanner sees, or press **Start live view** to keep it going without holding the trigger. Devices are read and saved exactly as with the camera.

Close the helper window to stop. While the scanner is in SNAPI mode it doesn't type into other programs; set **USB HID Keyboard** in 123Scan to go back.

### If something goes wrong

- **"Can't find Interop.CoreScanner.dll"**: the CoreScanner driver isn't installed (step 1).
- **"… is in HIDKB mode"** (or another mode): the scanner isn't in SNAPI with Imaging (step 2).
- **"No Zebra scanner found"**: check the USB cable or cradle. Unplug and replug, then wait a few seconds.
- **"Port 8737 is already in use"**: the helper is already running in another window.
- **The view shows but codes aren't found**: the scanner's video is lower resolution than a phone camera. Hold the label closer so it fills most of the view.
- **No picture at all**: check the helper window says `Listening for VideoEvent`. If it doesn't, please [open an issue](https://github.com/megahertzok/scan-station/issues) and paste the window's text.

### Helper options

```
powershell -ExecutionPolicy Bypass -File helper\ScanStationHelper.ps1 -Port 8737 -NoBrowser
```

`-AllowOrigin` sets which hosted copy of the page may talk to the helper (default `https://megahertzok.github.io`). Pages on `localhost` are always allowed; other websites are refused. The helper only listens on this PC and only serves the page's own files.

## Keyboard scanner

Any barcode scanner in its normal USB keyboard mode works on any computer: choose **Keyboard scanner** as the Source. Turn on Picklist mode (in 123Scan, for Zebra scanners) so only the code under the aiming dot is read, then scan the MAC and the serial one at a time. Each scan should end with Enter or Tab.

## Files

- `index.html`: the page
- `app.js`: label reading, layouts, live view, log and exports
- `decoder-worker.js`, `vendor/`: the [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) barcode decoder (MIT) and the IBM Plex Sans and JetBrains Mono fonts (OFL)
- `sw.js`, `manifest.webmanifest`, `icons/`: offline use and Home Screen install
- `layouts/`: shared label layouts
- `helper/`: the Windows helper for Zebra imagers

The look follows HPE's colour and layout conventions. This is an independent tool, not an HPE product, and uses no HPE logos or marks.
