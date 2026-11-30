# MAC & Serial Scan Station

Reads every barcode on a box label from one picture, picks out the MAC address and serial number, and logs them as a table you can paste into Excel.

Sources, picked from the small **Source** menu under the live view:

| Source | Where it works | Needs |
|---|---|---|
| **Camera** (default) | Phone or PC webcam | Page opened over HTTPS (GitHub Pages), or from the helper at `http://localhost:8737` |
| **Zebra SNAPI imager** | The PC a Zebra imager (e.g. DS3678) is plugged into | Zebra CoreScanner driver, the helper in `helper/`, scanner in SNAPI-with-Imaging mode |
| **Keyboard scanner** | Anywhere | The scanner in normal USB keyboard mode, ideally with Picklist on |

The log has a column each for MAC, serial and **model / SKU**. Barcodes are decoded in the browser by [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) (in `vendor/`, MIT licence). Nothing is sent anywhere.

The look follows HPE's colour and layout conventions. This is an independent tool, not an HPE product, and uses no HPE logos or marks.

## Set up the Zebra SNAPI imager (Windows)

1. **Install the Zebra CoreScanner driver.** It comes with the *Zebra Scanner SDK for Windows* (zebra.com → Support → Scanner Software). After installing, this file should exist:
   `C:\Program Files\Zebra Technologies\Barcode Scanners\Common\Interop.CoreScanner.dll`
2. **Switch the scanner to "USB SNAPI with Imaging".** Scan that barcode in the *USB Device Type* section of the DS36X8 Product Reference Guide, or change the host type in 123Scan. For the cordless DS3678, scan it with the scanner seated in its cradle.
   In this mode the scanner stops typing into other programs. To go back, scan **USB HID Keyboard** from the same section.
3. **Copy this whole folder to the PC**, anywhere you like.
4. **Double-click `helper\Start-ScanStation.cmd`.** A window shows what the helper is doing, and your browser opens `http://localhost:8737/#imager`.
5. **Hold the trigger** to stream what the scanner sees into the page, or press **Start live view** to keep it streaming without holding the trigger. Every barcode is outlined, and boxes are read and saved exactly as with the camera.

Close the helper window to stop it.

You can also run the helper on its own (just `helper\ScanStationHelper.ps1` and `Start-ScanStation.cmd`, without the rest of the folder). It then opens the GitHub Pages copy, which connects to the helper at `http://localhost:8737`. Chrome or Edge may ask to allow access to devices on your local network: allow it.

### Helper options

```
powershell -ExecutionPolicy Bypass -File helper\ScanStationHelper.ps1 -Port 8737 -NoBrowser
```

`-AllowOrigin https://scan.example.com` sets which hosted copy of the page may talk to the helper. The default is `https://megahertzok.github.io`. Pages on `localhost`, including the one the helper serves, are always allowed; other websites are refused. The helper only serves the page's own files (`index.html`, `app.js`, `decoder-worker.js`, `vendor/`).

### If something goes wrong

- **"Can't find Interop.CoreScanner.dll"**: the CoreScanner driver isn't installed (step 1).
- **"… is in HIDKB mode"** (or another mode): the scanner isn't in SNAPI with Imaging (step 2).
- **"No Zebra scanner found"**: check the USB cable or cradle. Unplug and replug, then wait a few seconds.
- **The view streams but codes aren't found**: the imager's video is lower resolution than a phone camera. Hold the label closer so it fills most of the view.
- **No picture at all**: check the window says `Listening for VideoEvent`. If it says the CoreScanner version has no VideoEvent, copy the window text and send it over.
- **"The scanner sends TIFF pictures"**: set the image file format to JPEG in 123Scan.
- The helper window logs every step. Copy its text if you need help.

## Use a phone camera

This repository is set up for GitHub Pages, which serves the page over HTTPS (live camera needs HTTPS). Open the Pages address on the phone, choose **Camera** and press **Start camera** once.

Then move from box to box:
- When the MAC and serial are read in two frames in a row, the box is saved with a beep and a green bar, and scanning continues.
- A box already in the log is skipped, so leaving it in view doesn't log it twice.
- The first box of a new label layout pauses once: tap the serial's outline, then the model / SKU barcode (or **Skip**). The page remembers the serial's length, barcode type and **where it and the model sit relative to the MAC barcode**, so country of origin, quantities and the like are ignored on later boxes even when they're read first. It works at any distance or angle, and upside down.
- Layouts without a model barcode can be given a model name under Matching rules; it fills the Model column for those boxes.
- Labels with two MAC addresses (device labels with a BLE MAC) ask once which is the main MAC. The other goes in the **BLE MAC** column, for reference only: it is not included in the import files.
- Until a layout is trained the page never guesses a serial. Codes shorter than 5 characters are never taken as serials.
- Trained layouts are listed under **Matching rules**. Forget one there if it was taught wrong.
- Use **Zoom** (on phones that offer it) instead of holding the phone very close, and **Light** in dim spots.
- Tick **Pause after each box** if you'd rather check each read before moving on.

### Where scans are kept

Scans and trained layouts are stored in the browser's local storage on that device only. There is no server and nothing is shared. They survive closing the page, but are erased when browsing or site data is cleared, a private window forgets them when it closes, and Safari (every browser on iPhone) may erase them if the page isn't opened for 7 days. Each device keeps its own log.

Press **Download CSV** when you finish a batch. The page shows how many boxes haven't been downloaded yet, and warns before **Clear all** removes any of them.

## Import files

Under the log, **Import file for** downloads a file ready to import into a cloud management portal:

| Portal | Columns | Notes |
|---|---|---|
| Aruba Central | `Serial_No`, `MAC_Address` | MAC as `11:22:33:44:AA:BB`. Boxes without a MAC are left out. |
| ExtremeCloud IQ | `SerialNumber` | Only the required column, as the template asks for unused columns to be removed. |

Each serial appears once and boxes without a serial are left out. The files include every box in the log, so clear the log between batches for different vendors.

## Files

- `index.html`: the page (layout and styles)
- `app.js`: MAC/serial sorting, sources, live camera, log
- `decoder-worker.js`: runs the barcode decoder off the main thread
- `vendor/`: the zxing-wasm barcode decoder
- `helper/ScanStationHelper.ps1`: the Windows helper; `helper/Start-ScanStation.cmd` starts it
