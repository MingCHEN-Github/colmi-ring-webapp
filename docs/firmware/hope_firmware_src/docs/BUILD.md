# Building and signing an image

1. Pick a released base (`fw/releases/V1.0/...`) or the recovered factory
   image. The header model must match the ring: `RF20CA_V2.0` for Aero.
2. Add a patch spec in `firmware/hope/`, one entry per change, with `expect`
   bytes and a reason. `fw_build` refuses a spec whose base hash, offsets or
   expected bytes do not match, and refuses overlapping patches.
3. Build:
   `tools/fw_build.py firmware/hope/V1.1.json`
4. Recompute the image hash and sign with the owner's private key:
   `tools/fw_container.py sign IMG --key PRIVATE.pem --out OUT`
5. Verify:
   `tools/fw_container.py verify OUT --key keys/our_signing_key.pub.pem`
6. Flash from the app.
7. After reconnecting, the app compares the DIS firmware string with the one
   in the image and reports whether it installed. Never trust "transfer
   complete" alone.

Container rules: magic `e5c3bd81`, body length at `0x04`/`0x08` = size−0x50,
additive 32-bit sum at `0x0C`, model string at `0x30`. The MCUboot image and
TLV area start at `0x50`; do not touch them by hand.
