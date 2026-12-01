# Colmi Ring Dashboard

A real-time web dashboard for Qring-compatible Colmi R-series rings, with an AERO discovery and connection path, built with Next.js 16, React 19, and Web Bluetooth API. Available measurements depend on the ring's firmware. R-series motion tools use the existing decoder. The inspected HOPE custom firmware has a separate native XYZ acceleration test; stock AERO raw motion is not yet verified.

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Next.js](https://img.shields.io/badge/Next.js-16.0-black)
![React](https://img.shields.io/badge/React-19.2-blue)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue)

## Features

### Health Monitoring
- **Real-time Heart Rate** - Continuous BPM tracking with status indicators
- **SpO2 Blood Oxygen** - Blood oxygen saturation monitoring with visual feedback
- **Step Tracking** - Daily steps, calories, and distance with live updates
- **Battery Monitoring** - Real-time battery level with status alerts
- **Activity Analytics** - Detailed 15-minute interval activity breakdown

### Gesture Training & Motion Tracking
- **Accelerometer Visualization** - Real-time 3-axis motion data with pitch, roll, and yaw
- **Gesture Recording** - Record and save custom hand gestures
- **Pattern Recognition** - AI-powered gesture matching with confidence scoring
- **Action Triggers** - Set custom actions (messages, images, sounds, URLs) for detected gestures
- **Data Smoothing** - Adjustable smoothing levels for stable gesture detection
- **Import/Export** - Save and share gesture libraries

### User Experience
- **Direct Bluetooth Connection** - No backend or server required, pure Web Bluetooth API
- **Professional UI** - Clean, modern interface following open-source design principles
- **Responsive Design** - Optimized for desktop, tablet, and mobile
- **Dark Mode** - Full dark mode support throughout the application
- **Tabbed Navigation** - Organized tabs for Overview, Health, Activity, Sensors, Gestures, and Advanced settings

## 🚀 Quick Start

### Prerequisites

- **Node.js** 18.x or higher
- **npm** or **yarn**
- A **Colmi R-series** ring, or **COLMI AERO** exposing the supported Qring Bluetooth service
- A **Web Bluetooth compatible browser**:
  - Chrome 56+
  - Edge 79+
  - Opera 43+
  - Chrome for Android 56+

> **Note**: Web Bluetooth is not supported in Firefox or Safari.

For Bluetooth testing, open the dashboard in the standalone Chrome or Edge app
on the computer near the ring, including when Next.js runs on a remote server.
If connection fails in VS Code's embedded browser, compare the same forwarded
URL in the standalone browser; exposing the Bluetooth API does not by itself
verify that the embedded browser can establish a GATT connection.

### Installation

1. **Clone the repository**

```bash
git clone https://github.com/yourusername/colmi-ring-dashboard.git
cd colmi-ring-dashboard
```

2. **Install dependencies**

```bash
npm install
# or
yarn install
```

3. **Run the development server**

```bash
npm run dev
# or
yarn dev
```

4. **Open your browser**

Navigate to [http://localhost:3000](http://localhost:3000)

## Usage

### Getting Started

1. Leave **Ring model** on **Auto**, or select **COLMI AERO** for a renamed AERO ring.
2. Click **Connect Ring** and select your ring in the Bluetooth chooser.
3. If it is missing, cancel, enable **Show all nearby devices**, and click **Connect Ring** again.
4. Grant permissions when prompted. Use the dashboard's measurement controls; responses depend on the ring's firmware.

### AERO Connection Scope

AERO discovery includes name variants and a user-selected all-device scan. A connection is accepted only when the ring exposes the dashboard's Qring UART service and write/notify characteristics:

| Role | UUID |
| --- | --- |
| Service | `6e40fff0-b5a3-f393-e0a9-e50e24dcca9e` |
| Write | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` |
| Notify | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` |

The service and command handling follow the supplied Qring reverse-engineering evidence. The supplied **COLMI AREO Specification Sheet.xlsx** identifies AERO as Nordic NRF54L15 / Qring, but gives no GATT UUIDs or raw packet format. Its six-axis sensor remark conflicts with a separate "Gyroscope: No" row. Neither chip vendor nor advertised name establishes protocol compatibility.

**AERO connection and battery refresh have been confirmed by the user.** Heart-rate, SpO2, and step readings still need physical verification. The AERO profile follows the inspected Qring app's measurement requests (`69 01 00` for heart rate, `69 03 25` for SpO2), current-day step request (`48`), and response routing; the existing R-series requests are retained. Received packets update individual metrics without clearing unrelated readings.

The Advanced tab displays the selected name and available hardware/firmware/software revisions. Use **Download Bluetooth diagnostics** there to save the connection details and recent received packets when investigating a missing response. Stock AERO continuous motion decoding is not established. The motion trainer, drawing, and pointer tools require verified scale, axis conventions, and sampling behavior.

#### HOPE custom firmware: native XYZ test

The supplied `HOPE_V1.1_oursigned.bin` and `HOPE_DEV1_oursigned.bin` both contain the raw acceleration path. The dashboard enables its separate test for hardware **`RF20_V2.0`** reporting either **`HOPE_V1.1____260709`** or **`HOPE_Vdev____260709`**. Both protocol profiles have now been inspected in their supplied binaries. This identity check is a compatibility guard, not verification of the installed binary. Device names such as `R20_83D1` and an unknown model do not hide this hardware/firmware-specific panel. It does not enable this protocol on stock `RF20CA` firmware.

`HOPE_DEV1_oursigned.bin` contains the reported Vdev revision. Its C9 control, raw XYZ batching, frame builder, and UART notify code match V1.1 byte for byte. DEV1 changes six FIFO read timer arguments from 800 to 100 ms and adjusts sensor configuration in the `0x6c` sensor branch. That timer is not the per-sample interval, and the configuration changes do not establish a fixed physical scale or sampling rate. The panel identifies the connected revision and confirms static protocol analysis; physical reception still needs testing on the ring.

Refresh the dashboard, reconnect the flashed ring, and open **Sensors** or **Advanced → HOPE custom firmware: raw acceleration test**. Start packet recording, then select **Start HOPE raw test**. Hold the ring still briefly, then gently rotate and move it. Valid received `C9` frames increase the packet count and display two XYZ samples per packet. Stop the raw test, stop recording, and download both **packet JSON** and **XYZ CSV**. The test attempts to stop after 30 seconds; keep the page open until stopping completes.

Static analysis establishes `C9 00` as stop and `C9 63` as start. Repeating start can toggle the stream off, so the dashboard sends stop before start. Both commands use the normal 16-byte checksum format. Received raw frames contain two signed little-endian acceleration triplets, not acceleration plus gyroscope. The test displays native counts without conversion to g, angles, or angular rate. Physical scale, native axis orientation, acquisition behavior at rest, and sensor sampling times still require validation on the ring. Each CSV sample retains its packet's browser arrival time; that time is not an individual sensor timestamp or proof of sampling frequency.

The protocol was recovered from both supplied binaries and tested in software. The supplied DEV1 trial in `data_collection_test/` contains 799 valid received C9 frames and 1,598 native acceleration samples; every exported XYZ CSV row matches the original packets. This confirms raw reception for that trial, while physical scale, sensor timing and gyro access remain unverified. The analysis did not flash or change the firmware. See [the DEV1 firmware evidence](docs/firmware/hope-dev1-analysis.json), [the V1.1 evidence](docs/firmware/hope-v1.1-analysis.json), and [the collection steps](GETTING_STARTED.md#testing-the-hope-custom-firmware).

#### HOPE six-axis research firmware

The new research source under `docs/firmware/hope_firmware_src/firmware/imu/` adds a separate, versioned acceleration/gyro stream for the exact DEV1 base image. The dashboard recognizes `RF20_V2.0` / `HOPE_Vimu1___261201` and shows **HOPE custom firmware: six-axis IMU test** in Sensors and Advanced. Existing V1.1 and Vdev images still use their original acceleration-only C9 format.

For the new revision, start packet recording **before** the IMU test so the recording includes sensor identity, register readback, scale and clock metadata. After the test, download packet JSON and **six-axis CSV**. CSV contains `sequence`, `device_time_us`, `ax_raw`, `ay_raw`, `az_raw`, `gx_raw`, `gy_raw`, `gz_raw`, and `quality_flags`, with session, loss and conversion metadata. Device time comes from the sensor clock; browser arrival times are separate columns. Incomplete records and missing sensor channels are never filled with invented values.

Build and emulator checks do not establish physical reception or calibration. A new image must be signed with the ring's accepted team key and tested on the matching hardware. See the acquisition source README for build and validation instructions. Stock AERO firmware is not enabled by this identity guard.

The **AERO gesture events and packet recording** panel in Sensors, Gestures, and Advanced provides a separate investigation path. It follows the inspected Android Qring game's discrete-event protocol: capability query `3C`, gesture-setting read `3B 01 01`, game mode `3B 02 01 07 01`, and events `73 25` with a big-endian 32-bit device counter. It also recognizes counterless game actions `73 29`, observed in a recording from `RF20CA_2.00.02_260825`, and the SDK's music-action notifications (`1D`, actions 1–5) without switching to music mode. The game test reads the prior mode/strength before changing mode, restores them on Stop, and attempts restoration after 30 seconds. These events are not XYZ samples. Compatibility still needs physical confirmation on each AERO firmware; the inspected Android source does not establish the iOS app's complete behavior.

Start **packet recording** before querying or testing. Recording itself sends no commands and preserves the original UART notification boundaries, including unknown opcodes and lengths, plus transmitted commands and write errors. Export includes the session's device revisions, host arrival times, and raw hex. It stops explicitly at 10,000 packets or 1 MiB of raw bytes, or on disconnection; it does not silently overwrite old frames. Download before starting a new recording. Browser arrival times are not sensor timestamps or evidence of the sensor sampling rate.

Local reference material supplied for this implementation is under `/SSD_LLM/rea_reverse_engineering/colmi_qring/`, particularly `AERO_IMU_README.md`, the Qring connection analysis, and `notebooks/COLMI AREO Specification Sheet.xlsx`. No ring firmware change is required by this connection path. See [the AERO setup steps](GETTING_STARTED.md#connecting-a-colmi-aero) for a hardware check.

### Health Monitoring

- **Heart Rate**: Navigate to Health tab, click "Start Monitoring" for continuous tracking
- **SpO2**: Click "Start SpO2" to begin blood oxygen monitoring
- **Battery**: Click refresh icon to update battery level
- **Steps**: Automatically synced on connection and updated in real-time
- **Activity**: View 15-minute interval breakdown in the Activity tab

### Gesture Training

1. **Navigate to Gestures tab**
2. **Start Raw Data Mode** to begin receiving accelerometer data
3. **Record a Gesture**:
   - Click "Start Recording"
   - Perform your gesture (e.g., point up, tilt left, twist clockwise)
   - Click "Stop Recording" (aim for 30-50+ samples)
4. **Name and Save** your gesture
5. **Add Actions** (optional):
   - Click on a saved gesture to expand details
   - Select "Add Action" to configure triggers
   - Choose action type: Message, Image, Sound, or URL
   - Actions trigger when gesture is detected with 80%+ confidence
6. **Toggle Actions** on/off using the Action Triggers switch
7. **Export/Import** gestures for backup or sharing

### Advanced Features

- **Data Smoothing**: Adjust smoothing level (1-10) for stable gesture detection
- **Calibration**: Use the calibrate button to set current position as zero reference
- **Emergency Stop**: Stop all monitoring with one click (stops ring flashing)
- **Ring Reboot**: Restart the ring device if needed

## 🏗️ Project Structure

```
colmi-ring-dashboard/
├── app/                          # Next.js App Router
│   ├── layout.tsx               # Root layout
│   ├── page.tsx                 # Home page
│   └── globals.css              # Global styles
├── components/                   # React components
│   ├── AccelerometerCard.tsx    # 3-axis motion visualization
│   ├── ActivityCard.tsx         # Activity tracking and analytics
│   ├── BatteryCard.tsx          # Battery level monitoring
│   ├── ConnectionAlert.tsx      # Connection status alerts
│   ├── ConnectionStatusCard.tsx # Detailed connection info
│   ├── DailyStepsCard.tsx       # 15-minute interval breakdown
│   ├── DashboardHeader.tsx      # Main dashboard header
│   ├── DataDashboard.tsx        # Main dashboard component
│   ├── DataQualityCard.tsx      # Data quality metrics
│   ├── DebugInfo.tsx            # Debug information panel
│   ├── GestureTrainer.tsx       # Gesture recording & recognition
│   ├── HeartRateCard.tsx        # Heart rate monitoring
│   ├── LiveStepsCard.tsx        # Real-time step updates
│   ├── RingConnector.tsx        # Bluetooth connection UI
│   ├── SpO2Card.tsx             # Blood oxygen monitoring
│   ├── StatusFooter.tsx         # Dashboard footer
│   ├── StepsCard.tsx            # Step counter display
│   ├── Tabs.tsx                 # Tab navigation component
│   └── index.ts                 # Component exports
├── lib/                         # Core library code
│   ├── colmi-ring-service.ts   # Bluetooth service implementation
│   ├── constants.ts             # Protocol constants and commands
│   ├── types.ts                 # TypeScript type definitions
│   └── index.ts
├── public/                      # Static assets
├── .gitignore                   # Git ignore rules
├── CODE_OF_CONDUCT.md          # Community guidelines
├── CONTRIBUTING.md             # Contribution guidelines
├── LICENSE                      # MIT License
├── next.config.ts              # Next.js configuration
├── package.json                # Dependencies and scripts
├── postcss.config.mjs          # PostCSS configuration
├── README.md                   # This file
└── tsconfig.json               # TypeScript configuration
```

## Tech Stack

- **Framework**: [Next.js 16](https://nextjs.org/) with App Router and Turbopack
- **UI Library**: [React 19.2](https://react.dev/) with Server Components
- **Language**: [TypeScript 5](https://www.typescriptlang.org/)
- **Styling**: [Tailwind CSS 4](https://tailwindcss.com/) with custom design system
- **Icons**: [Lucide React](https://lucide.dev/) - Modern icon library
- **Bluetooth**: [Web Bluetooth API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API)
- **Storage**: Browser LocalStorage for gesture persistence

## Key Features in Detail

### Gesture Training System

The gesture training system allows you to:

1. **Record gestures** by capturing raw accelerometer data in real-time
2. **Analyze patterns** with automatic averaging and range calculation
3. **Match gestures** using Euclidean distance algorithms with confidence scoring
4. **Trigger actions** when gestures are detected (80%+ confidence threshold)
5. **Persist data** with automatic localStorage saving and JSON import/export

**Use Cases:**
- Quick actions (e.g., tilt left to open a URL)
- Accessibility shortcuts
- Silent notifications
- Custom alert systems
- Prototype development for wearable interactions

### Accelerometer Visualization

- **Pitch (X-axis)**: Forward/backward hand tilt
- **Roll (Y-axis)**: Left/right hand tilt  
- **Yaw (Z-axis)**: Clockwise/counter-clockwise wrist twist
- **G-Force Display**: Real-time gravity force on each axis
- **Motion History**: Visual graph of last 20 readings per axis
- **Calibration**: Set any position as zero reference point

## 🔧 Development

### Available Scripts

```bash
# Start development server
npm run dev

# Build for production
npm run build

# Start production server
npm run start

# Run linter
npm run lint
```

### Environment Variables

No environment variables required! This app runs entirely in the browser.

## 📱 Browser Compatibility

| Browser        | Support | Notes                       |
| -------------- | ------- | --------------------------- |
| Chrome         | ✅ Yes  | Full support (56+)          |
| Edge           | ✅ Yes  | Full support (79+)          |
| Opera          | ✅ Yes  | Full support (43+)          |
| Firefox        | ❌ No   | Web Bluetooth not supported |
| Safari         | ❌ No   | Web Bluetooth not supported |
| Chrome Android | ✅ Yes  | Full support (56+)          |

## 🤝 Contributing

Contributions are welcome! Please read our [Contributing Guidelines](CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md) before submitting a PR.

### How to Contribute

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit your changes (`git commit -m 'feat: add AmazingFeature'`)
4. Push to the branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

## 📝 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- **[@atc1441](https://github.com/atc1441)** - For reverse engineering the Colmi protocol
- **[colmi_r02_client](https://github.com/yourusername/colmi_r02_client)** - Python client that inspired this project
- **Colmi** - For creating these amazing smart rings

## 🐛 Known Issues

- Web Bluetooth requires HTTPS in production (works with localhost in development)
- Some browsers may require manual Bluetooth pairing before connection
- Connection stability may vary based on browser and device

## 📚 Related Projects

- [colmi_r02_client](https://github.com/yourusername/colmi_r02_client) - Python client for Colmi rings
- [Gadgetbridge](https://github.com/Freeyourgadget/Gadgetbridge) - Android app for various smart devices

## 📧 Support

If you encounter any issues or have questions:

1. Check the [Issues](https://github.com/yourusername/colmi-ring-dashboard/issues) page
2. Read the documentation in the `docs/` folder
3. Open a new issue with detailed information

## Roadmap

### Completed ✅
- [x] Gesture training and recognition system
- [x] Accelerometer visualization with pitch/roll/yaw
- [x] Data export (JSON for gestures)
- [x] Real-time step tracking with live updates
- [x] Professional UI with dark mode
- [x] SpO2 monitoring
- [x] Action triggers for gestures

### Planned 🚀
- [ ] Add automated tests (Jest, React Testing Library)
- [ ] Historical data storage with IndexedDB
- [ ] CSV export for health metrics
- [ ] Create Progressive Web App (PWA)
- [ ] Add more chart visualizations (trends, comparisons)
- [ ] Support for additional Colmi models (R06, etc.)
- [ ] Multi-language support (i18n)
- [ ] Cloud sync for gesture libraries
- [ ] Advanced gesture analytics
- [ ] Gesture collision detection

---


