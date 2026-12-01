#!/usr/bin/env python3
"""Colmi/MCUboot OTA container parser, verifier and re-signer.

The RF20 (and RF20CA) `.bin` files are a thin Colmi wrapper around a standard
MCUboot image:

  0x000  Colmi header (0x50 bytes)
  0x050  MCUboot image header (0x800 bytes, 0x7E0 of 0xFF filler)
  0x850  application payload (ih_img_size bytes)
  ...    MCUboot TLV area (SHA-256, key hash, ECDSA P-256 signature)

The Colmi header is outside the signed image.  Its 0x0C field is a 32-bit
additive checksum of every byte from 0x50 to EOF, and the model string is
enforced by the bootloader.  The stock bootloader does not enforce the
signature on the OTA path, but the TLV hash and signature are kept valid so
the image is also acceptable to a bootloader that does check.

Usage:
  fw_container.py inspect FILE
  fw_container.py verify FILE [--key PUB.pem]
  fw_container.py rehash FILE --out FILE          # update SHA-256 TLV only
  fw_container.py sign FILE --key PRIV.pem --out FILE
  fw_container.py resign-stock FILE --out FILE    # rehash, keep vendor sig
  fw_container.py extract-key FILE --out DIR
  fw_container.py recover-key FILE --out DIR      # recover signer public key

`sign` replaces the key-hash TLV with SHA-256(DER SPKI) of the signer and
signs the image digest.  This is the format a re-keyed MCUboot expects.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import struct
import sys

MAGIC = b"\xe5\xc3\xbd\x81"
MCUBOOT_MAGIC = 0x96F3B83D
TLV_MAGIC = 0x6907
HDR = 0x50
IH = 0x50  # MCUboot header starts right after the Colmi header
IH_HDR_SIZE_OFF = 0x58
IH_IMG_SIZE_OFF = 0x5C

TLV_KEYHASH = 0x01
TLV_PUBKEY = 0x02
TLV_SHA256 = 0x10
TLV_SIG = 0x22


class ContainerError(Exception):
    pass


class Image:
    def __init__(self, raw: bytes):
        self.raw = bytearray(raw)
        if len(self.raw) < HDR + 0x40:
            raise ContainerError("file too short")
        if self.raw[:4] != MAGIC:
            raise ContainerError("not a Colmi A0x container")
        if struct.unpack_from("<I", self.raw, 0x04)[0] != len(self.raw) - HDR:
            raise ContainerError("declared length does not match file size")
        if struct.unpack_from("<I", self.raw, IH)[0] != MCUBOOT_MAGIC:
            raise ContainerError("missing MCUboot image magic")
        self.hdr_size = struct.unpack_from("<H", self.raw, IH + 8)[0]
        if self.hdr_size != 0x800:
            raise ContainerError(f"unexpected MCUboot header size {self.hdr_size:#x}")
        self.img_size = struct.unpack_from("<I", self.raw, IH + 12)[0]
        self.payload_off = IH + self.hdr_size
        self.tlv_off = self.payload_off + self.img_size
        if self.tlv_off + 4 > len(self.raw):
            raise ContainerError("TLV area lies outside the file")
        if struct.unpack_from("<H", self.raw, self.tlv_off)[0] != TLV_MAGIC:
            raise ContainerError("missing TLV magic")
        self.tlv_len = struct.unpack_from("<H", self.raw, self.tlv_off + 2)[0]
        # The length field counts the whole TLV area, including its 4-byte header.
        if self.tlv_len < 4 or self.tlv_off + self.tlv_len != len(self.raw):
            raise ContainerError("TLV length does not reach EOF")

    @property
    def version(self) -> str:
        return bytes(self.raw[0x10:0x30]).split(b"\0")[0].decode("latin1")

    @property
    def model(self) -> str:
        return bytes(self.raw[0x30:0x50]).split(b"\0")[0].decode("latin1")

    def sums(self) -> tuple[int, int]:
        return (
            struct.unpack_from("<I", self.raw, 0x0C)[0],
            sum(self.raw[HDR:]) & 0xFFFFFFFF,
        )

    def tlvs(self) -> list[tuple[int, bytes]]:
        out = []
        p = self.tlv_off + 4
        end = self.tlv_off + self.tlv_len
        while p < end:
            if p + 4 > end:
                raise ContainerError("truncated TLV header")
            t, n = struct.unpack_from("<HH", self.raw, p)
            p += 4
            if p + n > end:
                raise ContainerError("truncated TLV data")
            out.append((t, bytes(self.raw[p : p + n])))
            padded = (n + 3) & ~3
            p = p + padded if p + padded <= end else end
        return out

    def tlv(self, kind: int) -> bytes:
        for t, v in self.tlvs():
            if t == kind:
                return v
        raise ContainerError(f"missing TLV {kind:#x}")

    def image_digest(self) -> bytes:
        return hashlib.sha256(self.raw[IH : self.tlv_off]).digest()

    def keyhash_ok(self) -> tuple[bool, str]:
        """Return whether the stored key hash matches the stored pubkey (if any)."""
        try:
            kh = self.tlv(TLV_KEYHASH)
        except ContainerError:
            return False, "missing key hash"
        try:
            pk = self.tlv(TLV_PUBKEY)
        except ContainerError:
            return True, "hash-only image"
        return hashlib.sha256(pk).digest() == kh, "pubkey TLV present"

    def rebuild_tlv(self, keyhash: bytes, sig: bytes | None) -> bytearray:
        tlvs = bytearray()
        digest = self.image_digest()

        def add(t: int, v: bytes) -> None:
            tlvs.extend(struct.pack("<HH", t, len(v)))
            tlvs.extend(v)
            tlvs.extend(b"\0" * ((-len(v)) & 3))

        # Digest and key hash are 4-byte sized.  The trailing signature is not
        # padded in the stock images, so add it without padding.
        add(TLV_SHA256, digest)
        add(TLV_KEYHASH, keyhash)
        if sig is not None:
            tlvs.extend(struct.pack("<HH", TLV_SIG, len(sig)))
            tlvs.extend(sig)
        body = struct.pack("<HH", TLV_MAGIC, len(tlvs) + 4) + tlvs
        out = bytearray(self.raw[: self.tlv_off]) + body
        struct.pack_into("<I", out, 0x04, len(out) - HDR)
        struct.pack_into("<I", out, 0x08, len(out) - HDR)
        struct.pack_into("<I", out, 0x0C, sum(out[HDR:]) & 0xFFFFFFFF)
        return out


def load_key(path: pathlib.Path):
    from cryptography.hazmat.primitives import serialization

    return serialization.load_pem_private_key(path.read_bytes(), password=None)


def spki_of_private(key) -> bytes:
    from cryptography.hazmat.primitives import serialization

    return key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )


def sign_digest(key, digest: bytes) -> bytes:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils

    return key.sign(digest, ec.ECDSA(utils.Prehashed(hashes.SHA256())))


def verify_digest(pub, digest: bytes, sig: bytes) -> None:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils

    pub.verify(sig, digest, ec.ECDSA(utils.Prehashed(hashes.SHA256())))


def recover_pubkey(image: Image, digest: bytes, sig_der: bytes, keyhash: bytes):
    """Recover the P-256 public key from one ECDSA signature and its key hash."""
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from ecdsa import NIST256p, VerifyingKey, util
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    r, s = decode_dss_signature(sig_der)
    for vk in VerifyingKey.from_public_key_recovery_with_digest(
        sig_der, digest, NIST256p, sigdecode=util.sigdecode_der
    ):
        raw = vk.to_string()
        pub = ec.EllipticCurvePublicNumbers(
            int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"),
            ec.SECP256R1(),
        ).public_key()
        spki = pub.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
        if hashlib.sha256(spki).digest() == keyhash:
            return pub, spki
    raise ContainerError("no recovered key matches the key hash")


def cmd_inspect(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    stored, calc = im.sums()
    info = {
        "file": a.file,
        "bytes": len(im.raw),
        "model": im.model,
        "version": im.version,
        "sum": f"{stored:#010x}",
        "sum_calculated": f"{calc:#010x}",
        "sum_ok": stored == calc,
        "payload": f"{im.payload_off:#x}..{im.tlv_off:#x}",
        "image_sha256": im.image_digest().hex(),
        "stored_sha256": im.tlv(TLV_SHA256).hex(),
        "hash_ok": im.tlv(TLV_SHA256) == im.image_digest(),
        "keyhash": im.tlv(TLV_KEYHASH).hex(),
        "has_signature": any(t == TLV_SIG for t, _ in im.tlvs()),
        "tlvs": [f"{t:#06x}:{len(v)}" for t, v in im.tlvs()],
    }
    print(json.dumps(info, indent=1))


def cmd_verify(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    stored, calc = im.sums()
    lv, _ = im.keyhash_ok()
    problems = []
    if stored != calc:
        problems.append("Colmi checksum mismatch")
    if im.tlv(TLV_SHA256) != im.image_digest():
        problems.append("image SHA-256 mismatch")
    if not lv:
        problems.append("key hash does not match public key")
    if a.key:
        from cryptography.hazmat.primitives import serialization

        raw = pathlib.Path(a.key).read_bytes()
        try:
            pub = serialization.load_pem_public_key(raw)
        except ValueError:
            pub = serialization.load_pem_private_key(raw, password=None).public_key()
        try:
            verify_digest(pub, im.tlv(TLV_SHA256), im.tlv(TLV_SIG))
        except Exception:
            problems.append("signature does not verify with supplied key")
    if problems:
        print("REJECT: " + "; ".join(problems))
        sys.exit(1)
    if a.key:
        print("OK: checksum, image hash and signature verify")
    else:
        print("OK: checksum and image hash are consistent (signature not checked)")


def _write(path: pathlib.Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    print(f"wrote {path} ({len(data)} bytes)")


def cmd_rehash(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    out = im.rebuild_tlv(im.tlv(TLV_KEYHASH), None)
    _write(pathlib.Path(a.out), out)


def cmd_sign(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    key = load_key(pathlib.Path(a.key))
    kh = hashlib.sha256(spki_of_private(key)).digest()
    # Rebuild once to get the final digest, then sign that exact digest.
    digest = Image(bytes(im.rebuild_tlv(kh, None))).image_digest()
    sig = sign_digest(key, digest)
    out = im.rebuild_tlv(kh, sig)
    verify_digest(key.public_key(), Image(bytes(out)).image_digest(), sig)
    _write(pathlib.Path(a.out), out)


def cmd_resign_stock(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    out = im.rebuild_tlv(im.tlv(TLV_KEYHASH), im.tlv(TLV_SIG))
    _write(pathlib.Path(a.out), out)


def cmd_extract_key(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "keyhash.bin").write_bytes(im.tlv(TLV_KEYHASH))
    (out / "signature.der").write_bytes(im.tlv(TLV_SIG))
    (out / "image_sha256.bin").write_bytes(im.tlv(TLV_SHA256))
    print(f"extracted key hash and signature to {out}")


def cmd_recover_key(a) -> None:
    im = Image(pathlib.Path(a.file).read_bytes())
    digest = im.tlv(TLV_SHA256)
    pub, spki = recover_pubkey(im, digest, im.tlv(TLV_SIG), im.tlv(TLV_KEYHASH))
    verify_digest(pub, digest, im.tlv(TLV_SIG))
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "pubkey.der").write_bytes(spki)
    (out / "pubkey.pem").write_bytes(
        pub.public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo)
    )
    (out / "keyhash.bin").write_bytes(im.tlv(TLV_KEYHASH))
    print(f"recovered and verified signer key, wrote {out}/pubkey.pem")


def main() -> None:
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="cmd", required=True)
    for name, fn in [
        ("inspect", cmd_inspect), ("verify", cmd_verify), ("rehash", cmd_rehash),
        ("sign", cmd_sign), ("resign-stock", cmd_resign_stock),
        ("extract-key", cmd_extract_key), ("recover-key", cmd_recover_key),
    ]:
        p = sp.add_parser(name)
        p.add_argument("file")
        p.set_defaults(fn=fn)
        if name in ("rehash", "resign-stock", "sign", "extract-key", "recover-key"):
            p.add_argument("--out", required=True)
        if name == "verify":
            p.add_argument("--key")
        if name == "sign":
            p.add_argument("--key", required=True, dest="key")
    a = ap.parse_args()
    try:
        a.fn(a)
    except ContainerError as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
