# HOPE source package

Source for the on-ring fall detection work on the COLMI Aero (nRF54L15).

The vendor firmware is not available as source. HOPE is built by applying a
reviewed, byte-level patch spec to a released base image, so the patch specs
in `firmware/hope/` are the firmware source of record. The detector and the
phone app are ordinary source.

## Layout

```
firmware/fall/     fall detector C, host tests, Cortex-M33 blob builder
firmware/hope/     firmware patch specs (every change with old bytes, new bytes, reason)
app/               phone client (Web Bluetooth), protocol codec and tests
tools/             build/verify tools: fw_build, fw_container, fw_release, fw_patch, dev server
docs/              signal format, detector notes, patch ABI, signing
keys/              our public signing key (private key stays with the owner)
```

## Detector

`firmware/fall/fall.c` is portable C: no libc, no heap, no globals, caller
supplies a context. It is compiled to a position-independent Thumb blob and
installed through a stub at the accelerometer FIFO consumer.

```
cd firmware/fall
make run              # host unit tests
python3 build_blob.py # blob + symbol table
python3 emu_test.py   # emulate the compiled blob
```

Host tests use 1000 counts/g; the ring build is compiled with
`-DFALL_CPG=8192` because the sensor runs at ±4 g (0.122 mg/LSB).
`docs/SIGNAL_FORMAT.md` defines the real signal.

## Firmware images

```
tools/fw_build.py firmware/hope/V1.1.json            # build + self-check
tools/fw_build.py firmware/hope/V1.1.json --release  # also register under fw/releases
tools/fw_container.py verify IMG --key keys/our_signing_key.pub.pem
```

Every image is signed before flashing; the private key is held by the owner.
The container must carry the ring's model string (`RF20CA_V2.0` for this
hardware). `docs/BUILD.md` has the details.

## Data and labels

The phone app records raw accelerometer frames and lets you label events
(see `docs/SIGNAL_FORMAT.md`). Recorded drops, walks, sits and false-positive
cases are the tuning set; replay them through the detector tests.
