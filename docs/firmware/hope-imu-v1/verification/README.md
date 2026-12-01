# Independent offline candidate verification

These checks load the exact unsigned container bytes. They do not sign, flash, or validate a physical ring. Reports pin the candidate SHA256.

From the dashboard repository root, with Python packages `unicorn==2.1.4` and `pyelftools==0.33` available:

```bash
python3 -B docs/firmware/hope-imu-v1/verification/check_image_layout.py data_collection_test/HOPE_DEV1_oursigned.bin docs/firmware/hope-imu-v1/HOPE_IMU1.unsigned.bin docs/firmware/hope-imu-v1/hope_imu.spec.json docs/firmware/hope-imu-v1/hope_imu.symbols.json docs/firmware/hope-imu-v1/hope_imu.elf
python3 -B docs/firmware/hope-imu-v1/verification/check_image_device_arm.py docs/firmware/hope-imu-v1/HOPE_IMU1.unsigned.bin docs/firmware/hope-imu-v1/hope_imu.symbols.json
```

The device check includes the core check. It verifies actual Thumb instruction execution with mocked sensor/register callbacks, including ARM ABI preservation, independent packet fixtures, missing-channel rejection, clock wrap, warmup, TX loss, configuration readback, and restoration retry. The separate binding checks cover dispatcher lifecycle, ownership, trampolines and flash-fill preservation.

In the current workspace the temporary dependency directory can be selected with `PYTHONPATH=/tmp/hope-arm-toolchain/python`; scripts otherwise contain no temporary-path dependency. Reports are written beside these scripts.

The layout report `specSha256` hashes the exact JSON file bytes. The candidate manifest `specSha256` hashes canonical JSON with sorted keys and compact separators. Their values intentionally differ; both describe the same spec content.

`toolchain-manifest.json` records compiler and Python package versions. `download-manifest.json` records SHA256 fingerprints of the Ubuntu LLVM packages extracted into a temporary directory without system installation. These are provenance records, not an installation requirement for running the checks above.
