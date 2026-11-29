# MAC & Serial Scan Station

Reads every barcode on a box label from one picture, picks out the MAC address and serial number, and logs them as a table you can paste into Excel.

Picture sources:

| Source | Where it works | Needs |
|---|---|---|
| **DS3678 imager** | The PC the scanner is plugged into | Zebra CoreScanner driver, the helper in `helper/`, scanner in SNAPI-with-Imaging mode |
| **Camera** (live, hands-free) | Phone or PC webcam | Page opened over HTTPS (GitHub Pages), or from the helper at `http://localhost:8737` |
| **Photo** | Anywhere, including the Claude artifact | Nothing |
| **Scanner (keyboard)** | Anywhere | The scanner in normal USB keyboard mode, ideally with Picklist on |

Barcodes are decoded in the browser by [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) (in `vendor/`, MIT licence). Nothing is sent anywhere.

## Set up the DS3678 imager (Windows)

1. **Install the Zebra CoreScanner driver.** It comes with the *Zebra Scanner SDK for Windows* (zebra.com → Support → Scanner Software). After installing, this file should exist:
   `C:\Program Files\Zebra Technologies\Barcode Scanners\Common\Interop.CoreScanner.dll`
2. **Switch the scanner to "USB SNAPI with Imaging".** Scan that barcode in the *USB Device Type* section of the DS36X8 Product Reference Guide, or change the host type in 123Scan. For the cordless DS3678, scan it with the scanner seated in its cradle.
   In this mode the scanner stops typing into other programs. To go back, scan **USB HID Keyboard** from the same section.
3. **Copy this whole folder to the PC**, anywhere you like.
4. **Double-click `helper\Start-ScanStation.cmd`.** A window shows what the helper is doing, and your browser opens `http://localhost:8737/#imager`.
5. **Aim at the whole label and pull the trigger.** The picture appears with every barcode outlined. The first box of a new product asks you which code is the serial (**Learn as serial**); after that, boxes save on their own.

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
- **Pictures arrive but codes aren't found**: move closer so the label fills most of the picture, and hold still. The imager's pictures are about 1 megapixel, black and white.
- **"The scanner sends TIFF pictures"**: set the image file format to JPEG in 123Scan.
- The helper window logs every step. Copy its text if you need help.

## Use a phone camera

This repository is set up for GitHub Pages, which serves the page over HTTPS (live camera needs HTTPS). Open the Pages address on the phone, choose **Camera** and press **Start camera** once.

Then move from box to box:
- When the MAC and serial are read in two frames in a row, the box is saved with a beep and a green bar, and scanning continues.
- A box already in the log is skipped, so leaving it in view doesn't log it twice.
- The first box of a new label layout pauses once: tap the serial's outline. The page remembers the serial's length, barcode type and **where it sits relative to the MAC barcode**, so country of origin, part numbers and quantities are ignored on later boxes even when they're read first. It works at any distance or angle, and upside down.
- Until a layout is trained the page never guesses a serial. Codes shorter than 5 characters are never taken as serials.
- Trained layouts are listed under **Matching rules**. Forget one there if it was taught wrong.
- Use **Zoom** (on phones that offer it) instead of holding the phone very close, and **Light** in dim spots.
- Tick **Pause after each box** if you'd rather check each read before moving on.

Each browser keeps its own log. Use **Copy for Excel** to move the data out.

## Files

- `index.html`: the page (layout and styles)
- `app.js`: MAC/serial sorting, sources, live camera, log
- `decoder-worker.js`: runs the barcode decoder off the main thread
- `vendor/`: the zxing-wasm barcode decoder
- `helper/ScanStationHelper.ps1`: the Windows helper; `helper/Start-ScanStation.cmd` starts it
