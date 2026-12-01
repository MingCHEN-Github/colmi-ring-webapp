# Firmware signing, verification and taking over the update chain

Status: 2026-11-24. This is the signing half of the on-ring fall work.

## What the image actually is

`RF20_V2.0.bin` is **not encrypted**. It is a Colmi wrapper around a standard
MCUboot image:

```
0x000  Colmi header                  0x50 bytes
0x050  MCUboot header                0x800 bytes (0x7E0 of 0xFF filler)
0x850  application payload           ih_img_size bytes
0x734B8 MCUboot TLV area             0x99 bytes
```

The TLV area is `SHA-256(image header + payload)`, `SHA-256(DER SPKI of the
signing key)`, and a 69-byte ECDSA P-256 signature over the image digest. This
is the stock MCUboot `EC256` scheme, key-hash variant.

Facts established from the shipped image:

| Fact | Evidence |
| --- | --- |
| Signature is ECDSA P-256 / SHA-256 | DER `30 43 02 20 … 02 20 …`, verifies with the recovered key |
| Signing key is **per model, shared by RF20 builds** | 2.00.31/32/35/36 all carry key hash `ee90e0c8…`; A0x models use different keys |
| The Colmi header is outside the signed image | header retarget RF20→RF20CA still boots |
| ~~The update path accepts a stale signature~~ **Wrong (2026-11-26):** the stock bootloader enforces it | V1.1 (correct SHA-256, stale signature) was flashed twice and never installed; the ring kept `RF20_2.00.36_260709`. The old evidence (`RF20_payloadpatch.bin` "ran") was only the ring going silent. See `FLEET_REKEY.md` for the re-key route |
| The Colmi `0x0C` field is an additive 32-bit sum, not CRC32 | all proof variants match `sum(bytes[0x50:]) & 0xffffffff` |

The vendor public key for RF20 is recoverable from one signature by ECDSA
public-key recovery, because the signed digest and key hash are known. It is
stored in `keys/vendor_rf20/` and verifies the stock signature. It cannot sign
new images; only the vendor private key can.

Consequence: **a patched image is accepted today because the bootloader does
not enforce the signature**, not because we can forge the vendor signature.
The signature is still kept structurally valid so a checking bootloader (or a
future vendor build) sees a consistent image.

## Tools

All operate offline; none execute vendor code.

```
tools/fw_container.py inspect  IMG
tools/fw_container.py verify   IMG [--key KEY]
tools/fw_container.py recover-key IMG --out DIR
tools/fw_container.py extract-key IMG --out DIR
tools/fw_container.py rehash   IMG --out OUT      # new digest, old signature
tools/fw_container.py resign-stock IMG --out OUT  # keep vendor sig, new digest
tools/fw_container.py sign     IMG --key KEY --out OUT
```

`sign` replaces the key-hash TLV with SHA-256 of our key's DER SPKI and signs
the image digest. `keys/our_signing_key.pem` is the ring-signing key; keep it
offline/backed up. Regenerate with:

```
openssl ecparam -name prime256v1 -genkey -noout -out keys/our_signing_key.pem
```

`sign` produces an image that **a bootloader holding our key hash will
enforce**. Against the stock bootloader it is still accepted because that
bootloader ignores the signature.

## The three operating modes

1. **Stock bootloader, patched image.** Update the TLV hash, leave the stock
   signature stale, recompute the Colmi sum. `resign-stock` does exactly this.
   Accepted today by observation. No key is needed.
2. **Re-keyed bootloader, our signature.** Replace the bootloader's embedded
   public key (or key hash) with ours once. From then on every image is
   `sign`ed with `keys/our_signing_key.pem` and verified. This is the
   "we are the signer" end state.
3. **Own application and own bootloader.** Same as 2, with a bootloader we
   build. More SWD work, no dependence on vendor internals.

Mode 1 proves the whole patch path. Mode 2 is the permanent takeover and only
needs one bootloader write.

## Re-keying the bootloader (SWD)

Do this only after the read-only dump in `docs/TWO_UNIT_PLAN.md` is complete.

1. Dump the bootloader from the reference unit and locate the MCUboot key
   store with `tools/find_mcuboot_key.py find bootloader.bin`. Vendor MCUboot with `MCUBOOT_HW_KEY` stores a 32-byte key hash; the
   non-HW-key build stores the 64-byte uncompressed public key or its DER SPKI.
   Locate it by searching for:
   - the TLV key hash from a stock image (`keys/vendor_rf20/keyhash.bin`),
   - the public key from `keys/vendor_rf20/pubkey.der` (raw X||Y tail),
   - MCUboot's `bootutil_keys[]` / `ea_pub_key` layout.
2. Generate our key hash with
   `python3 -c 'import hashlib; from cryptography...'` or `imgtool getpubhash`.
3. Replace the key hash/key bytes in a copy of the bootloader with
   `find_mcuboot_key.py replace bootloader.bin --with keys/our_signing_key.pem
   --out bootloader_rekeyed.bin`. Keep the exact
   length and alignment. If the bootloader image is itself validated by an
   immutable B0/secure-boot stage, either re-sign it or flash it through the
   path that B0 allows; otherwise it will not start.
4. Flash the patched bootloader to the dev unit, then power-cycle and verify:
   - `resign-stock` image: accepted but signature stale (bootloader may reject
     if validation is on),
   - our-signed image: accepted and verified,
   - a one-byte payload corruption: rejected.
5. Keep the untouched bootloader dump and a stock image on disk for rollback.

Until step 4 is proven, treat mode 1 as the only tested path.

## Applying the fall detector

The payload contains a 4096-byte `0xFF` code cave at VA `0x7500C`. The detector
blob is position independent, uses no globals and no libc, and takes a caller
owned `struct fall_ctx` in RAM. `tools/fw_patch.py` installs it, writes a save/
call/restore stub, patches one hook site, then signs the result.

```
firmware/fall/build_blob.py            # produces build/fall.bin + symbols
tools/fw_patch.py install STOCK \
  --blob firmware/fall/build/fall.bin \
  --cave 0x7500C --hook HOOK --resume RESUME \
  --ctx RAM_ADDR --alert ALERT_ADDR \
  --key keys/our_signing_key.pem --out fw/fall.bin
```

The default stub ABI is `x=r0, y=r1, z=r2, t_ms=r3`; `--map` changes it. The
stub calls `fall_init` once, then `fall_feed` on every invocation, and calls
`alert` when bit 0 is returned. `--replace 4` is required unless the hook is
within 2 KB of the cave.

The hook site, RAM context address and alert function are hardware-derived.

## Verification checklist before an OTA

```
tools/fw_container.py verify IMG --key keys/our_signing_key.pem
python3 - <<'PY'   # model string must equal the installed model
from tools.fw_container import Image
print(Image(open('IMG','rb').read()).model)
PY
```

Check the model string, the Colmi sum, the image hash, and that the hook and
cave bytes are what the build intended. Keep the previous known-good image.

## Evidence and limits

- Recovered vendor public key: `keys/vendor_rf20/pubkey.der`, matches the TLV
  key hash `ee90e0c8…d0e2` and verifies the signature in
  `fw/RF20_V2.0.bin`.
- The signature-not-enforced conclusion is from one observed successful run of
  a payload-patched image. It is not a proof about every bootloader build.
- A0x images are encrypted and carry no plaintext TLV, so the same recovery
  does not apply to them without decryption.
- Public-key recovery needs the exact signed digest. If a stock TLV hash is
  edited, recover the key before changing it.
