# Getting Started Guide

Welcome to the Colmi Ring Dashboard! This guide will help you get up and running quickly.

## Quick Start (5 minutes)

### 1. Prerequisites Check

Before you begin, ensure you have:

- ✅ **Node.js 18.x or higher** - [Download here](https://nodejs.org/)
- ✅ **A Colmi R-series ring or COLMI AERO** - Charged and ready; the Qring Bluetooth service is required
- ✅ **A compatible browser**:
  - Chrome 56+ (Recommended)
  - Edge 79+
  - Opera 43+
  - Chrome for Android 56+

> **Note**: Firefox and Safari do not support Web Bluetooth.

Verify Node.js installation:
```bash
node --version  # Should show v18.x.x or higher
npm --version   # Should show 8.x.x or higher
```

### 2. Installation

```bash
# Clone the repository
git clone https://github.com/yourusername/colmi-ring-dashboard.git
cd colmi-ring-dashboard

# Install dependencies
npm install

# Start the development server
npm run dev
```

The dashboard will be available at [http://localhost:3000](http://localhost:3000)

### 3. Connect Your Ring

1. Open your browser to [http://localhost:3000](http://localhost:3000)
2. Leave **Ring model** on **Auto**, or choose **COLMI AERO** for a renamed AERO ring, then click **Connect Ring**
3. In the Bluetooth pairing dialog:
   - Look for your ring (e.g., "R02_4101" or an AERO name)
   - Click on it to pair
4. Grant permission when prompted
5. You're connected! 🎉

### 4. Explore the Dashboard

Once connected, you'll see:

- **Heart Rate Card** - Click "Start Monitoring" for continuous tracking
- **SpO2 Card** - Click "Measure SpO2" for blood oxygen levels
- **Steps Card** - Automatically syncs your step count
- **Battery Card** - Shows current battery level
- **Activity Card** - View detailed activity history
- **Accelerometer Card** - Raw motion on supported R-series firmware; the inspected HOPE custom build has a separate native XYZ test

## Detailed Setup

### System Requirements

#### Hardware
- Computer with Bluetooth 4.0+ (BLE) support
- Colmi R-series ring or COLMI AERO exposing the supported Qring service (fully charged)

#### Software
- **Node.js**: 18.x or 20.x (LTS versions)
- **npm**: 8.x or higher (comes with Node.js)
- **Operating System**: Windows 10+, macOS 10.15+, or Linux

#### Browser Support

| Browser | Version | Status |
|---------|---------|--------|
| Chrome | 56+ | ✅ Recommended |
| Edge | 79+ | ✅ Supported |
| Opera | 43+ | ✅ Supported |
| Chrome Android | 56+ | ✅ Supported |
| Firefox | Any | ❌ Not supported |
| Safari | Any | ❌ Not supported |

### Installation Options

#### Option 1: Git Clone (Recommended)

```bash
git clone https://github.com/yourusername/colmi-ring-dashboard.git
cd colmi-ring-dashboard
npm install
```

#### Option 2: Download ZIP

1. Download from [GitHub Releases](https://github.com/yourusername/colmi-ring-dashboard/releases)
2. Extract the ZIP file
3. Open terminal in the extracted folder
4. Run `npm install`

#### Option 3: Fork for Development

1. Fork the repository on GitHub
2. Clone your fork:
```bash
git clone https://github.com/YOUR-USERNAME/colmi-ring-dashboard.git
cd colmi-ring-dashboard
git remote add upstream https://github.com/original-owner/colmi-ring-dashboard.git
npm install
```

### Running the Application

#### Development Mode

```bash
npm run dev
```

- Hot reload enabled
- Source maps included
- Development tools available
- Runs on http://localhost:3000

#### Production Build

```bash
npm run build
npm run start
```

- Optimized for performance
- Minified JavaScript/CSS
- Production environment
- Runs on http://localhost:3000

#### Available Scripts

```bash
# Development
npm run dev          # Start dev server
npm run build        # Create production build
npm run start        # Start production server

# Code Quality
npm run lint         # Run ESLint
npm run lint:fix     # Fix ESLint issues automatically
npm run type-check   # Check TypeScript types
npm run format       # Format code with Prettier
npm run format:check # Check if code is formatted
```

## First-Time Connection

### Prepare Your Ring

1. **Charge your ring** (should be 20%+ battery)
2. **Enable Bluetooth** on your computer
3. **Remove previous pairings** (if any):
   - Windows: Settings > Bluetooth > Remove device
   - macOS: System Preferences > Bluetooth > Remove
   - Linux: Settings > Bluetooth > Forget device

### Connection Process

#### Step 1: Open the Dashboard

Navigate to http://localhost:3000 in Chrome or Edge.

#### Step 2: Initiate Pairing

Select the ring model, then click **Connect Ring** on the landing page.

#### Step 3: Select Your Device

A Bluetooth pairing dialog will appear showing available devices:

```
Devices found:
├─ R02_4101         ← Your ring (example name)
├─ R09_2384         ← Another ring
└─ Other devices...
```

Click on your Colmi ring. If it is missing, cancel the chooser, enable **Show all nearby devices**, and click **Connect Ring** again. The chooser opens once per click; cancellation never opens another chooser automatically.

#### Step 4: Grant Permissions

If prompted by your operating system:
- **Windows**: Allow the browser to use Bluetooth
- **macOS**: Grant Bluetooth permissions to your browser
- **Linux**: May require manual pairing first

#### Step 5: Wait for Connection

You'll see a loading indicator. Within 2-5 seconds:
- ✅ Connection successful → Dashboard appears
- ❌ Connection failed → Error message with retry option

### Connecting a COLMI AERO

1. Open the dashboard in the standalone Chrome or Edge application on the computer whose Bluetooth adapter will connect to the ring. For a remote development server, forward its port and copy the local forwarded address from VS Code's **Ports** panel into that browser (often `http://localhost:3000`). Close Qring and other apps or tabs using the ring.
2. Choose **COLMI AERO** under **Ring model**, particularly if your ring has a custom advertised name.
3. Click **Connect Ring** and select the AERO. Use **Show all nearby devices** if it is absent from the filtered chooser.
4. The dashboard checks for its Qring UART service (`6e40fff0-b5a3-f393-e0a9-e50e24dcca9e`) and writable/notifying characteristics. A different advertised name can be handled by the all-device scan; a different Bluetooth protocol needs a separate implementation.
5. In **Advanced**, inspect the device name and any reported hardware, firmware, and software revisions. Test battery refresh and individual health requests, and record which responses the ring actually supplies.

AERO connection and battery refresh have been confirmed by the user; health measurements remain under verification. The AERO profile uses Qring's single-measurement HR/SpO2 requests and its current-day step counter. Test one measurement at a time while wearing the ring, stop it before starting another, and retain diagnostics if no value arrives. A monitoring indicator means a request was sent, not that a valid sample was received. Battery refresh preserves previously received readings.

Stock AERO continuous raw motion is not established. The inspected HOPE custom build has a separate native acceleration test described below. Gyro, the motion trainer, drawing, and pointer tools still need verified units and sampling behavior. The specification sheet's Nordic processor and six-axis sensor claim do not justify decoding AERO samples as R02 packets.

#### Testing the HOPE custom firmware

This test is restricted to hardware **`RF20_V2.0`** and two exact runtime revisions: **`HOPE_V1.1____260709`**, found in `HOPE_V1.1_oursigned.bin`, and **`HOPE_Vdev____260709`**, now inspected in the supplied `HOPE_DEV1_oursigned.bin`. Their outer package labels are `RF20_2.00.38_261126` and `RF20_2.00.36_260709`, respectively; the dashboard uses the runtime revision reported by the ring. This test does not establish a raw interface for stock `RF20CA` AERO firmware.

The connected ring named `R20_83D1` reports Vdev, matching the runtime string in DEV1. The C9 control and raw frame code are unchanged from V1.1; six acquisition timer arguments change from 800 to 100 ms and some sensor register values change. The 100 ms FIFO read interval is not the sensor sample period. The panel now states **C9 protocol confirmed by static analysis**. Physical reception, scale, axes and sample timing still require validation. An unknown model or renamed ring does not prevent the panel from appearing when this exact hardware/revision pair matches.

1. Restart the development server with `npm run dev` after stopping an older instance. Hard-refresh Chrome on the Mac (**Command–Shift–R**) and reconnect the flashed ring. Keep other Bluetooth clients disconnected. Confirm `RF20_V2.0` / `HOPE_Vdev____260709` in Advanced for DEV1.
2. Open **Sensors** or **Advanced**, and find **HOPE custom firmware: raw acceleration test**. If absent, check the exact hardware and firmware revisions in Advanced.
3. Download any earlier recording, then click **Start packet recording** in the HOPE panel. Recording alone sends no commands and does not enable raw motion.
4. Click **Start HOPE raw test**. The dashboard stops other active tests/measurements and sends `C9 00` followed by `C9 63`. Both inspected builds send no acknowledgement for these commands; **waiting** means the start request completed, while **streaming** requires received frames matching the `C9` format.
5. Hold the ring still for about five seconds, then gently rotate and move it within the 30-second test. Watch **C9 packets**, **Acceleration samples**, and the two rows of native XYZ counts. Acquisition may change or pause at rest, so include movement before concluding that no stream is available.
6. Click **Stop HOPE raw test**, then **Stop recording**. The test also attempts to stop after 30 seconds. Keep the page open until stopping completes. If the connection drops, the service retains a stop request for the same ring on reconnection; it does not restart streaming automatically.
7. Download **packet JSON** and **XYZ CSV**. The JSON retains device identity and original frames. CSV contains valid received `C9` frames only, with two acceleration rows per frame. If CSV reports no valid samples, retain the JSON to diagnose the request and responses.

The **C9 packets** and **Acceleration samples** counters identify the raw stream; the separate recording packet count includes health replies and transmitted commands too. For example, 100 valid C9 packets produce 200 sample rows in CSV. Check that values respond coherently to movement and orientation changes. A successful write or growing health-packet recording alone does not confirm raw acceleration reception.

Files download to the computer running Chrome (the Mac's Downloads folder unless another destination is selected), not automatically to the Ubuntu server. Save both files before starting a new recording, which replaces the previous session. Each raw test attempts to stop after 30 seconds; recording may stop sooner on disconnection or capacity (10,000 packets / 1 MiB raw bytes). For another trial, download the current files and start a new recording and test. This is a bounded collection test rather than an unattended continuous logger.

| CSV column | Meaning |
| --- | --- |
| `host_received_at_ms` | Browser wall-clock arrival time for the packet |
| `host_elapsed_ms` | Monotonic elapsed host time since recording started |
| `packet_index` | Original recording index, including skipped health/TX records |
| `sample_in_packet` | First (`0`) or second (`1`) XYZ sample in wire order |
| `x_counts`, `y_counts`, `z_counts` | Signed native accelerometer counts |

The wire format is `C9 | X0 Y0 Z0 X1 Y1 Z1 | 00 00 | checksum`, where each axis is a signed little-endian 16-bit integer. These are two acceleration samples, not six acceleration/gyro axes. Repeating `C9 63` can disable the stream, which is why the dashboard resets it with `C9 00` first. `CA` is not the stop command in this image.

The displayed values and CSV are native counts. Their physical scale, axis orientation, and individual sensor timestamps have not been established. Both samples in a packet retain the same browser arrival time in CSV; do not infer the sensor frequency or fall-detection thresholds from those times. The legacy g-based motion tools remain gated. This implementation has software tests; actual `C9` notifications must still be verified on the ring. [DEV1 firmware evidence](docs/firmware/hope-dev1-analysis.json) and [V1.1 evidence](docs/firmware/hope-v1.1-analysis.json) record the analyzed file hashes and code locations. No firmware flashing is part of this test.

#### Collecting six-axis data with HOPE IMU1

This requires the **new** `RF20_V2.0` / `HOPE_Vimu1___261201` research image. Reinstalling `HOPE_DEV1_oursigned.bin` does not add gyro data. The acquisition source and its build instructions are in [`firmware/imu/`](docs/firmware/hope_firmware_src/firmware/imu/). The image must be signed by your team's accepted HOPE key before installation; the unsigned build is for offline review and emulation.

The built candidate is [`HOPE_IMU1.unsigned.bin`](docs/firmware/hope-imu-v1/HOPE_IMU1.unsigned.bin), accompanied by its [manifest](docs/firmware/hope-imu-v1/HOPE_IMU1.manifest.json). Your teammate can sign it on the machine that already holds the accepted team key. The following is a command template; the private key stays with its owner:

```bash
python3 docs/firmware/hope_firmware_src/tools/fw_container.py sign \
  docs/firmware/hope-imu-v1/HOPE_IMU1.unsigned.bin \
  --key /secure/path/team-signing-key.pem \
  --out docs/firmware/hope-imu-v1/HOPE_IMU1.signed.bin
```

Then verify both the signature and that the signed payload is exactly this reviewed candidate:

```bash
python3 tools/hope_candidate.py verify-release \
  --candidate docs/firmware/hope-imu-v1/HOPE_IMU1.unsigned.bin \
  --manifest docs/firmware/hope-imu-v1/HOPE_IMU1.manifest.json \
  --signed docs/firmware/hope-imu-v1/HOPE_IMU1.signed.bin \
  --public-key docs/firmware/hope_firmware_src/keys/our_signing_key.pub.pem \
  --output-manifest docs/firmware/hope-imu-v1/HOPE_IMU1.signed.manifest.json
```

The supplied companion uploader is separate from the dashboard:

```bash
python3 docs/firmware/hope_firmware_src/tools/serve_app.py --no-adb --port 8091
```

Forward remote port 8091 to your Mac and open `http://localhost:8091` in standalone Chrome. Stop recording and disconnect the dashboard and Qring, connect in the companion app, and select the **signed** image under Firmware. With the file picker, download the signed file onto the Mac first. Check that the image and ring both report `RF20_V2.0`, then select **Flash**. The new IMU image requires a verified HOPE signature and matching model; the override cannot bypass these checks. Keep a known-good recovery image and use a test ring for the initial physical validation. No bootloader change is part of this procedure.

After signing, signature verification and flashing on matching hardware:

1. Restart the dashboard if needed, hard-refresh Chrome on the Mac, reconnect, and confirm the exact new firmware revision in Advanced.
2. Open **Sensors** or **Advanced → HOPE custom firmware: six-axis IMU test**.
3. Download any previous recording. Select **Start packet recording**, then **Start HOPE raw test**. Recording must begin first to capture the session metadata.
4. Hold the ring still, then rotate it gently about each axis. The panel must receive sensor metadata and complete six-axis records; a successful start request alone is insufficient.
5. Select **Stop HOPE raw test**, then **Stop recording**. Download **packet JSON**, **six-axis CSV**, and Bluetooth diagnostics. The dashboard attempts to stop after 30 seconds, and the firmware has a separate 60-second limit.

The CSV includes:

```text
session_index,sequence,device_time_us,ax_raw,ay_raw,az_raw,gx_raw,gy_raw,gz_raw,quality_flags,...
```

The six axis columns are signed sensor counts. Conversion factors and register readback are included in the CSV; acceleration scales are in g/count and gyro scales in degrees/second/count. `device_time_us` comes from unwrapped hardware sensor ticks with a nominal 25 µs resolution. The sensor clock is independent of wall-clock time; browser timestamps remain separate columns. Sessions reset at the metadata boundary. Missing or corrupt fragments are discarded, and missing axes are not synthesized.

For initial physical validation, verify the configured rate and ranges against readback, stationary acceleration magnitude near 1 g, stable stationary gyro bias, and gyro responses to controlled axis rotations. Inspect quality flags and sequence gaps, including during stop/restart and a longer connection trial. Finger orientation and mounting must be recorded for later fall-detection experiments. A successful software test or firmware transfer does not establish sensor calibration or fall-detection accuracy.

#### Investigating AERO gestures and motion

The connected RF20CA ring has been observed returning battery and step readings.
Those responses establish the health-command path; motion data needs separate
verification. The inspected Android Qring APK 1.0.1.180 implements its games by
turning discrete ring notifications into taps (`handleTap(100, 150)`). It does
not decode XYZ samples along that game path. The user's iOS app may expose
additional features that require its own traffic evidence.

In **Sensors**, **Gestures**, or **Advanced**, use **AERO gesture events and packet
recording**:

1. Select **Start packet recording**. Keep the ring still briefly for a baseline.
2. Select **Read gesture capabilities** and retain the reported features.
3. Select **Start game event test**, then perform the taps/gestures used in Qring.
   The dashboard reads the existing gesture mode and strength before requesting
   game mode. A missing settings response prevents the mode change.
4. Select **Stop and restore gesture mode**. The test also attempts restoration
   after 30 seconds. Keep the page open until restoration completes; a lost link
   can leave restoration pending until reconnection. The test never resumes
   game mode automatically after a drop.
5. Select **Stop recording**, then **Download packet recording**. The export is
   read directly from the service at click time. Download before starting
   another recording, which replaces the previous session.

The recorder captures received UART frames before length/checksum parsing,
successful and failed writes, original frame boundaries, device revisions, and
host wall/monotonic timing. It stops on disconnect or capacity (10,000 packets
or 1 MiB raw bytes) with an explicit reason. It supplies neither sensor sampling
timestamps nor verified accelerometer/gyro units. No motion-trigger command is
sent merely by starting recording.

Source-backed commands are `3C` (capabilities), `3B 01 01` (gesture settings),
`3B 02 01 07 01` (game mode), and `3B 02 01 <savedMode> <savedStrength>`
(restoration), each padded to 16 bytes with the Qring additive checksum. Game
notifications use command `73`: subtype `25` includes a big-endian 32-bit device
counter, while subtype `29` is a game action without a decoded counter.
The latter was observed in the supplied `RF20CA_2.00.02_260825` recording.
Notification counts and device counters are displayed separately; a counterless
event clears the displayed counter to **—** rather than inventing zero.
Neither is an acceleration value.

The same capture contains periodic `73 3E` notifications. In the inspected
Android Qring code, subtype `3E` triggers a phone-motion/stillness exchange
using the phone's sensors; its zero-filled payload is not XYZ data from the
ring. It is retained in packet recordings without being counted as a game action.

The Android SDK also registers music notifications (`1D`, payload action 1–5).
Its `MusicCommandListener` maps these to play/pause, previous/next song, and
volume keys. The panel recognizes those actions if received in the existing
mode; it does not change the ring to music mode or dispatch OS media keys.

Evidence is in the supplied decompilation's `TouchControlReq.java`,
`TouchControlResp.java`, `DeviceSupportFunctionRsp.java`,
`HealthyFragment.java` (device notification type 37), and `GameWebActivity.java`.
The active Qring app also uses `A1` for calibration/revision operations; the
legacy R-series raw enable packet is therefore not applied to AERO. Orphaned
factory-test classes (`C9`/`CA`) do not establish an interface for stock AERO.
The HOPE-specific `C9` path above is supported by separate analysis of the
provided custom firmware binary, not by those orphaned app classes.

If connection fails, retain the exact error shown on the connection screen. If it succeeds but measurements do not respond, select **Advanced → Download Bluetooth diagnostics** to save the device revisions, GATT properties, and recent received packets, together with any relevant browser-console messages. No firmware flashing is part of these steps.

### Troubleshooting Connection

#### Ring Not Appearing

If Chrome shows **No compatible devices found**, no ring has been selected and
GATT connection has not started. Closing that chooser can produce
**Connection cancelled** even when the reason was an empty list. Select
**COLMI AERO**, enable **Show all nearby devices**, and click **Connect Ring**
again. The same broad scan is available as an explicit button on the error
card. It removes the dashboard's name/service discovery filters; it cannot make
a non-advertising ring visible. Choose only the ring you intend to test.

If the broad scan remains empty, check whether Qring can freshly discover that
same physical ring. If it can, disconnect it and turn phone Bluetooth off before
comparing Chrome again. If neither client finds it, check its charge and normal
power/activation procedure. An office ring and a home ring with the same name
need separate verification; a previous reading from one does not verify the
other's firmware or raw-data support.

If the ring is listed and you click **Pair**, but diagnostics still report
**Selecting device / NotFoundError / User cancelled the requestDevice() chooser**
with a null browser device ID, Chrome has not returned a device to the page.
That error does not establish that you deliberately cancelled. Use the error
card's **Open isolated Bluetooth test** link, or open
`http://localhost:3000/bluetooth-probe.html` using the actual forwarded port.
This static page has no React or Next.js client runtime:

1. Click **Select ring**, choose the intended AERO, and click **Pair** in Chrome.
2. Only if selection succeeds, click the separate **Connect GATT** button.
3. Download the probe log and disconnect before returning to the dashboard.

The test sends no characteristic writes or sensor-mode commands. Its bounded
log records the chooser outcome separately from GATT connection, plus page
load/hide and focus events. Log breadcrumbs survive a page reload when session
storage is available. A repeated chooser cancellation there reproduces the
problem independently of the dashboard's React lifecycle; a successful probe
directs investigation back to the dashboard context. Stored/paired entries in
the chooser can include devices that are no longer nearby, so a listed name is
not proof of a fresh advertisement.

1. **Check ring battery** - Charge if below 20%
2. **Check distance** - Keep ring within 1 meter
3. **Restart Bluetooth**:
   - Turn Bluetooth off and on
   - Or restart your computer
4. **Clear browser cache**:
   - Chrome: Settings > Privacy > Clear browsing data
   - Edge: Settings > Privacy > Choose what to clear
5. **Try different browser** (Chrome recommended)

#### Connection Fails

Error: "Failed to connect to ring"

**Solutions:**
1. Refresh the page and try again
2. Remove ring from system Bluetooth settings
3. Make sure ring isn't connected to another device
4. Try turning ring off/on (press button for 10 seconds)
5. Check browser console (F12) for detailed errors

#### Connection Drops

The dashboard keeps your last readings visible during a temporary disconnect.
It attempts to reconnect to the selected ring up to five times without reopening
the device chooser. After recovery, notifications restart and raw accelerometer
streaming resumes if it was enabled. Heart rate and SpO2 monitoring can be
started again using their controls. Select **Reconnect** if automatic retries
stop. **Disconnect** returns to device selection and cancels retries.

If connection drops frequently:

1. **Check signal strength** - Stay within 1 meter
2. **Check battery level** - Charge if low
3. **Close other Bluetooth apps** - May interfere
4. **Update browser** - Use latest version
5. **Check for interference** - WiFi routers, microwaves

#### Dashboard Shows a Bluetooth Error

- **VS Code embedded browser**: a diagnostic `browser.userAgent` containing both
  `Code/` and `Electron/` identifies VS Code's embedded browser. Test the same
  dashboard URL in standalone Chrome or Edge on the Mac before changing ring
  firmware or command handling. VS Code supports Web Bluetooth, but its embedded
  browser uses the host application's
  [Electron device-access integration](https://www.electronjs.org/docs/latest/tutorial/devices).
  The presence of `navigator.bluetooth` alone does not verify that a selected
  device can establish GATT. Comparing browsers isolates one variable; the user
  agent alone does not establish the cause of a connection failure. Use the local
  forwarded address from the **Ports** panel for this comparison: VS Code can
  [proxy a remote localhost URL](https://code.visualstudio.com/docs/debugtest/integrated-browser#_browse-over-remote-connections)
  directly, so its displayed URL may not be reachable in a standalone browser
  until the port is forwarded.

- **"Connecting to ring failed. NetworkError: Unsupported device."**: the
  browser rejected the selected device during `gatt.connect()`, before the
  dashboard could discover services or send sensor commands. This message alone
  does not establish that AERO is unsupported by the dashboard. Close Qring and
  other dashboard tabs. On the error screen, save **Download connection
  diagnostics** before changing browser permissions. If available, choose
  **Forget selected ring**, then click **Connect Ring** to select it again.
  **Scan Qring BLE services** opens a new chooser restricted to candidate Qring
  service advertisements. These include the UART UUID, Qring's confirmed FEE7
  scan UUID, and standard-base FE00/FE01/FE02 candidates inferred from its short
  family classifiers. The supplied material does not confirm those last three
  full UUIDs or AERO's actual advertisements. This can help exclude unrelated
  matching names; a ring that does not advertise those services needs the normal chooser. These actions
  never launch a second chooser automatically after cancellation or forgetting.
  On browsers without `BluetoothDevice.forget()`, remove the ring's permission
  for this site through the browser's site settings instead.

If the same GATT connection error persists in standalone Chrome, test Chrome's
own connection path before changing dashboard commands:

1. Disconnect Qring and any dashboard connection, then open
   `chrome://bluetooth-internals/#devices` in standalone Chrome on the computer
   near the ring.
2. Select **Start Scan**, wait several seconds, and **leave scanning active**
   while recording every AERO/COLMI entry's name, address, latest RSSI,
   advertised services, and manufacturer data. On macOS,
   [stopping discovery clears advertisement data](https://github.com/chromium/chromium/blob/main/device/bluetooth/bluetooth_low_energy_adapter_apple.mm#L378-L386),
   so unknown RSSI and empty advertisement fields after **Stop Scan** do not
   establish a stale entry or lack of BLE support. Capture the values before
   stopping or navigating away from the device list.
3. Select **Inspect** for the likely ring and record the connection button's
   state and any error notification immediately. Chrome's
   [Inspect action attempts GATT connection and service discovery](https://github.com/chromium/chromium/blob/main/chrome/browser/resources/bluetooth_internals/bluetooth_internals.ts#L100-L137)
   independently of the dashboard. If it connects, inspect the services to
   compare with the dashboard's configured UUIDs. If it also reports
   `UNSUPPORTED_DEVICE`, the failure reproduces outside dashboard code; focus
   further investigation on the selected device entry and browser/macOS
   Bluetooth state. Duplicate names need separate inspection. A blue service
   spinner alone does not establish that a connection is still retrying:
   [the service-list error path can leave it visible](https://github.com/chromium/chromium/blob/main/chrome/browser/resources/bluetooth_internals/service_list.ts#L49-L77).
4. Select **Stop Scan** after capturing the advertisement values if discovery
   is still running. A Mac's Chrome address can differ from Qring's MAC because
   [Chromium derives BLE addresses from CoreBluetooth identities](https://github.com/chromium/chromium/blob/main/device/bluetooth/bluetooth_low_energy_device_mac.mm#L40-L65).
   An address difference alone does not identify a different ring.

If a fresh diagnostic records `connectionRequest.discovery: "all"`, a selected
device, and **Connecting to ring / NetworkError / Unsupported device.**, the
unrestricted chooser reached selection but GATT setup failed before any service
lookup or sensor command. The configured UART UUIDs have not yet been tested by
that attempt. Changing command packets cannot address this failure stage.

If the isolated probe also selects the ring successfully and immediately
reports **Unsupported device** on **Connect GATT**, the failure reproduces
without the dashboard or its ring commands. One concrete macOS cause is a
remembered native device entry being represented by Chromium's Classic-device
object: in
[Chrome 158.0.8127.18, that object's GATT method immediately returns unsupported](https://github.com/chromium/chromium/blob/6449d9f9a6a906edff724b7b220199b3fde4615c/device/bluetooth/bluetooth_classic_device_mac.mm#L187-L191).
The same build
[imports macOS paired devices into those objects](https://github.com/chromium/chromium/blob/6449d9f9a6a906edff724b7b220199b3fde4615c/device/bluetooth/bluetooth_adapter_mac.mm#L604-L614).
This is evidence for investigating the selected native entry, not proof that
the physical AERO uses Classic Bluetooth or that its firmware lacks GATT.

For this specific case, perform one targeted comparison:

1. Fully quit Chrome.
2. In **Mac System Settings → Bluetooth**, use **Forget This Device** for the
   relevant **COLMI AERO** entries. This removes the Mac's saved ring pairing,
   which is separate from unbinding the ring in iPhone Qring or revoking a
   website permission. Limit this action to the intended ring entries.
3. With phone Bluetooth off, reopen Chrome and select the freshly discovered
   ring from the isolated probe's webpage, then select **Connect GATT**. Let the
   webpage perform selection after forgetting rather than first connecting the
   ring through Mac Bluetooth settings.
4. Retain the new probe result. Removing a remembered entry is a controlled
   recovery test, not a guarantee of a successful BLE connection. If the same
   failure persists, compare a Mac-native BLE connection as described below.

Web Bluetooth has no request option that forces a particular macOS transport
object. Service filters narrow the chooser but do not independently prove that
an entry is a fresh BLE advertisement. A Chrome build number can also appear
in multiple release channels; confirm its channel before labelling it Beta.

For a Mac-native comparison, use
[LightBlue by Punch Through](https://apps.apple.com/us/app/lightblue/id557428110)
on the same Mac, with the dashboard disconnected and phone Bluetooth off. Its
current Mac version requires macOS 13.3 or later; check the actual OS version in
**About This Mac**, rather than inferring it from Chrome's compatibility user
agent. [LightBlue supports scanning, connecting, and browsing GATT services](https://punchthrough.com/lightblue/).
Connect to the intended AERO and record either its service/characteristic UUIDs
or the exact native connection error. A successful native connection directs
further investigation toward Chromium's connection path; a native failure
requires the corresponding macOS error. A native success alone does not verify
Qring command compatibility or AERO raw-motion decoding.

- **"Must be handling a user gesture"**: device selection must start from a
  click on **Connect Ring**. Background retries reuse the previously selected
  device and must not call `requestDevice()`.
- **"GATT write not supported"**: the browser could not perform the characteristic
  write. This does not by itself establish that a step command is unsupported by
  the firmware. The service logs the ring's advertised write capabilities and
  uses the corresponding write method. A failed optional request appears as a
  dismissible message while the dashboard stays visible.

Connection diagnostics are downloadable on a failed connection as well as in
**Advanced** after success. They include the selected name/profile, opaque
browser device ID, browser/platform information, requested model and discovery
mode in `connectionRequest`, failure stage, and original browser error. The
request is retained even when the chooser closes without a selection; a null
browser device ID and **Selecting device** stage distinguish that attempt from
a GATT connection failure. The `protocol` UUIDs are the dashboard's configured targets, not
proof that those services were discovered. Null characteristic properties and
an empty notification list after a failure at **Connecting to ring** mean setup
never reached those steps; they do not establish missing sensor support. The
browser ID is not the ring's Qring MAC address; on macOS a
CoreBluetooth identity is used, so an Android/Qring MAC cannot select the device
directly through Web Bluetooth. Physical testing must run on the computer whose
Bluetooth adapter is near the ring; a remote Ubuntu server cannot operate a
MacBook's Bluetooth adapter without a separate connection to that local client.

For persistent drops, open the browser console and `chrome://bluetooth-internals`
on the computer running the browser. Record the first error before
**"Ring disconnected"**, the ring model/firmware, and its logged write
capabilities. Later reconnect errors do not explain the initial link loss.

When Next.js runs on a remote server, Web Bluetooth uses the Bluetooth adapter
of the computer running the browser. Keep the ring near that computer. An SSH
tunnel serving the app at `http://localhost:3000` allows local browser access;
remote access otherwise requires HTTPS for Web Bluetooth.

## Using the Dashboard

### Heart Rate Monitoring

1. Click **"Start Monitoring"** in Heart Rate card
2. Wait 5-10 seconds for first reading
3. Data updates every 2-3 seconds
4. Click **"Stop Monitoring"** when done

**Tips:**
- Wear ring snugly on finger
- Keep hand still for accurate readings
- First reading may take longer
- Normal range: 60-100 bpm (resting)

### SpO2 Measurement

1. Click **"Measure SpO2"** in SpO2 card
2. Keep hand completely still
3. Wait 10-15 seconds for reading
4. Results appear automatically

**Tips:**
- Sit still during measurement
- Ensure good ring contact with skin
- Warm hands improve accuracy
- Normal range: 95-100%

### Step Tracking

Steps sync automatically when connected.

**Features:**
- Total daily steps
- Calories burned
- Distance traveled
- Updates every 15 minutes

### Battery Monitoring

Battery level shown in battery card.

**Tips:**
- Click refresh icon to update
- Charge when below 20%
- Full charge takes ~1-2 hours
- Lasts 3-7 days per charge

### Activity Data

View detailed 15-minute interval data:

**Shows:**
- Steps per interval
- Calories per interval
- Distance per interval
- Time breakdown

**Tips:**
- Scroll to see full day
- Data organized chronologically
- May take time to load full history

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl/Cmd + R` | Refresh data |
| `Ctrl/Cmd + D` | Toggle debug info |
| `F12` | Open browser console |
| `Esc` | Close modals |

## Configuration

### Browser Settings

#### Chrome/Edge

1. Enable Web Bluetooth (usually on by default)
2. Settings > Privacy > Site settings > Bluetooth
3. Ensure localhost is allowed

#### Permissions

Allow these permissions:
- ✅ Bluetooth access
- ✅ Notifications (optional)

### Performance Settings

For better performance on slower computers:

1. Close unnecessary browser tabs
2. Disable browser extensions temporarily
3. Use lighter dashboard cards only
4. Reduce polling frequency (in code if needed)

## Data Privacy

### What Data is Stored?

**Nothing is stored permanently:**
- All data is in-memory only
- No cookies used
- No local storage
- No server communication
- Data cleared on page refresh

### Your Privacy

- ✅ All processing is client-side
- ✅ No data sent to external servers
- ✅ No tracking or analytics (by default)
- ✅ Open source - verify the code
- ✅ Bluetooth data encrypted at protocol level

## Next Steps

Now that you're set up:

1. **Explore features** - Try all dashboard cards
2. **Read documentation** - Check [ARCHITECTURE.md](ARCHITECTURE.md)
3. **Customize** - Modify the code to your needs
4. **Contribute** - See [CONTRIBUTING.md](CONTRIBUTING.md)
5. **Deploy** - Host it yourself ([DEPLOYMENT.md](DEPLOYMENT.md))
6. **Report issues** - Found a bug? [Open an issue](https://github.com/yourusername/colmi-ring-dashboard/issues)

## Getting Help

### Documentation

- **README.md** - Project overview
- **ARCHITECTURE.md** - Technical architecture
- **CONTRIBUTING.md** - How to contribute
- **DEPLOYMENT.md** - Deployment guide
- **FAQ.md** - Common questions (create if needed)

### Support Channels

1. **GitHub Issues** - Bug reports and features
2. **GitHub Discussions** - General questions
3. **Documentation** - Read the docs
4. **Browser Console** - Check for errors (F12)

### Common Issues

#### "Web Bluetooth not supported"
- Use Chrome, Edge, or Opera
- Update browser to latest version
- HTTPS required (not in localhost)

#### "No devices found"
- Check ring is charged
- Enable Bluetooth on computer
- Try restarting Bluetooth

#### "Cannot read heart rate"
- Start monitoring first
- Wait 10-15 seconds
- Check ring is on finger properly

#### "Connection lost"
- Check distance to ring
- Check battery level
- Wait for automatic recovery, or select **Reconnect** after retries stop

## Tips for Best Experience

### Hardware Tips

1. **Ring Placement**: Wear on index or middle finger
2. **Fit**: Should be snug but comfortable
3. **Clean**: Keep sensors clean for accuracy
4. **Charge**: Keep above 20% battery
5. **Distance**: Stay within 5 meters of computer

### Software Tips

1. **Browser**: Use Chrome for best compatibility
2. **Updates**: Keep dashboard updated
3. **Refresh**: Reload page if data stops updating
4. **Console**: Check console (F12) for issues
5. **Incognito**: Try incognito mode if issues persist

## Frequently Asked Questions

**Q: Does this work offline?**
A: Yes, once loaded. No internet needed for Bluetooth.

**Q: Can I use multiple rings?**
A: Currently one at a time. Disconnect to switch.

**Q: Is my data secure?**
A: Yes. All processing is local, no data sent anywhere.

**Q: Does this drain ring battery?**
A: Normal usage. Continuous monitoring uses more power.

**Q: Can I export data?**
A: Not yet. Planned feature. Data is ephemeral currently.

**Q: Works on phone?**
A: Yes, Chrome for Android supports Web Bluetooth.

**Q: Can I customize the dashboard?**
A: Yes! It's open source. Fork and modify freely.

## Resources

- [Web Bluetooth API Documentation](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API)
- [Next.js Documentation](https://nextjs.org/docs)
- [React Documentation](https://react.dev)
- [TypeScript Documentation](https://www.typescriptlang.org/docs/)
- [Colmi Ring Protocol](https://github.com/yourusername/colmi_r02_client)

---

**Ready to start?** Run `npm run dev` and visit [http://localhost:3000](http://localhost:3000)! 🚀
