#!/usr/bin/env python3
"""Guarded offline HOPE IMU candidate builder; never signs or flashes a ring.

Build produces an explicitly unsigned container and manifest. An owner's
separate signer may add a signature; verify-release checks that signed output
against the exact candidate and the pinned HOPE public-key fingerprint.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import struct
import sys

BASE_SHA256 = "204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec"
TRUSTED_PUBLIC_KEY_SHA256 = "15a2bcb3ff355bd93fe87b469610e297e877ff3ba23f20c28ec175cafe1909dd"
BASE_FIRMWARE = "HOPE_Vdev____260709"
TARGET_FIRMWARE = "HOPE_Vimu1___261201"
MODEL = "RF20_V2.0"
VA_OFFSET = 0xffb0
BROKER_BYTE_ADDRESS = 0x200156fd


class CandidateError(ValueError):
    pass


def digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


@dataclass(frozen=True)
class Image:
    raw: bytes
    payload_offset: int
    tlv_offset: int
    model: str
    tlvs: dict[int, bytes]

    @property
    def payload(self) -> bytes:
        return self.raw[self.payload_offset:self.tlv_offset]

    @property
    def image_digest(self) -> bytes:
        return hashlib.sha256(self.raw[0x50:self.tlv_offset]).digest()


def parse_image(raw: bytes) -> Image:
    """Validate both wrapper lengths, all bounds, the sum, and MCUboot digest."""
    if len(raw) < 0x850 or raw[:4] != bytes.fromhex("e5c3bd81"):
        raise CandidateError("Not a supported plaintext Colmi/MCUboot container")
    length1, length2, checksum = struct.unpack_from("<III", raw, 4)
    if length1 != len(raw) - 0x50 or length2 != len(raw) - 0x50:
        raise CandidateError("Both container length fields must reach EOF")
    if checksum != sum(raw[0x50:]) & 0xffffffff:
        raise CandidateError("Container additive checksum mismatch")
    magic, load_address, header_size, protected_size, image_size, flags = struct.unpack_from("<IIHHII", raw, 0x50)
    if (magic, load_address, header_size, protected_size, flags) != (0x96f3b83d, 0, 0x800, 0, 0):
        raise CandidateError("Unsupported MCUboot header, flags, or protected TLVs")
    payload_offset = 0x50 + header_size
    tlv_offset = payload_offset + image_size
    if not image_size or tlv_offset + 4 > len(raw):
        raise CandidateError("Application payload or TLV area is out of bounds")
    tlv_magic, tlv_length = struct.unpack_from("<HH", raw, tlv_offset)
    if tlv_magic != 0x6907 or tlv_length < 4 or tlv_offset + tlv_length != len(raw):
        raise CandidateError("MCUboot TLV length must reach EOF")
    tlvs: dict[int, bytes] = {}
    position = tlv_offset + 4
    while position < len(raw):
        if position + 4 > len(raw):
            raise CandidateError("Truncated MCUboot TLV header")
        tag, size = struct.unpack_from("<HH", raw, position)
        position += 4
        if tag in tlvs or position + size > len(raw):
            raise CandidateError("Duplicate or truncated MCUboot TLV")
        tlvs[tag] = raw[position:position + size]
        position += size
    if set(tlvs) - {0x10, 0x01, 0x22}:
        raise CandidateError("Unexpected MCUboot TLV type")
    if len(tlvs.get(0x01, b"")) != 32:
        raise CandidateError("Missing or invalid MCUboot public key hash")
    if tlvs.get(0x10) != hashlib.sha256(raw[0x50:tlv_offset]).digest():
        raise CandidateError("MCUboot image SHA256 mismatch")
    try:
        model = raw[0x30:0x50].split(b"\0", 1)[0].decode("ascii")
    except UnicodeDecodeError as error:
        raise CandidateError("Invalid model string") from error
    return Image(raw, payload_offset, tlv_offset, model, tlvs)


def rebuild_container(image: Image, payload: bytes, keyhash: bytes, signature: bytes | None) -> bytes:
    if len(payload) != len(image.payload) or len(keyhash) != 32:
        raise CandidateError("Rebuild must preserve payload size and use a 32-byte key hash")
    raw = bytearray(image.raw[:image.tlv_offset])
    raw[image.payload_offset:image.tlv_offset] = payload
    items = [(0x10, hashlib.sha256(raw[0x50:]).digest()), (0x01, keyhash)]
    if signature is not None:
        items.append((0x22, signature))
    tlv = b"".join(struct.pack("<HH", tag, len(value)) + value for tag, value in items)
    raw.extend(struct.pack("<HH", 0x6907, len(tlv) + 4) + tlv)
    struct.pack_into("<II", raw, 4, len(raw) - 0x50, len(raw) - 0x50)
    struct.pack_into("<I", raw, 12, sum(raw[0x50:]) & 0xffffffff)
    result = bytes(raw)
    parse_image(result)
    return result


def integer(value, label: str) -> int:
    if isinstance(value, bool):
        raise CandidateError(f"{label} must be an integer")
    if isinstance(value, int):
        return value
    if not isinstance(value, str):
        raise CandidateError(f"{label} must be an integer")
    try:
        return int(value, 0)
    except ValueError as error:
        raise CandidateError(f"{label} must be an integer") from error

def field_bytes(patch: dict, field: str) -> bytes:
    try:
        if isinstance(patch.get(field), str):
            return bytes.fromhex(patch[field])
        if isinstance(patch.get(field + "_ascii"), str):
            return patch[field + "_ascii"].encode("ascii")
    except (ValueError, UnicodeEncodeError) as error:
        raise CandidateError(f"Invalid {field} bytes") from error
    raise CandidateError(f"Patch requires {field} hex or {field}_ascii")


def ram_reservations(spec: dict) -> list[dict]:
    reservations = spec.get("ram_reservations")
    if not isinstance(reservations, list) or not reservations:
        raise CandidateError("RAM reservations and their audit evidence are required")
    result = []
    for entry in reservations:
        if not isinstance(entry, dict) or not isinstance(entry.get("why"), str) or not entry["why"].strip():
            raise CandidateError("Each RAM reservation requires audit evidence")
        start = integer(entry.get("start"), "RAM start")
        size = integer(entry.get("size"), "RAM size")
        # This exact audited byte preserves the stock gyro-flag bit while
        # carrying ownership/busy bits. It is not a generic unaligned-RAM grant.
        alignment = 1 if (start, size) == (BROKER_BYTE_ADDRESS, 1) else 4
        if start % alignment or not 0 < size <= 4096 or not 0x20000000 <= start < start + size <= 0x20040000:
            raise CandidateError("RAM reservation alignment or bounds are invalid")
        if any(start < int(other["start"], 16) + other["size"] and int(other["start"], 16) < start + size for other in result):
            raise CandidateError("RAM reservations overlap")
        result.append({"start": hex(start), "size": size, "alignment": alignment, "why": entry["why"]})
    return result


def build_candidate(base: bytes, spec: dict, spec_directory: Path) -> tuple[bytes, dict]:
    if digest(base) != BASE_SHA256 or spec.get("base_sha256") != BASE_SHA256:
        raise CandidateError("Exact inspected DEV1 base SHA256 is required")
    image = parse_image(base)
    if spec.get("schemaVersion") != 1 or spec.get("model") != MODEL or image.model != MODEL:
        raise CandidateError("Unsupported spec schema or hardware model")
    if spec.get("base_firmware_revision") != BASE_FIRMWARE or image.payload.count(BASE_FIRMWARE.encode() + b"\0") != 1:
        raise CandidateError("Base runtime firmware identity mismatch")
    if spec.get("firmware_revision") != TARGET_FIRMWARE:
        raise CandidateError("Candidate must use the assigned distinct runtime firmware identity")
    reservations = ram_reservations(spec)
    patches = spec.get("patches")
    if not isinstance(patches, list) or not patches:
        raise CandidateError("A nonempty expected-byte patch list is required")
    raw = bytearray(base)
    ranges: list[tuple[int, int]] = []
    reports = []
    identifiers: set[str] = set()
    for entry in patches:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"]:
            raise CandidateError("Every patch requires an id")
        name = entry["id"]
        if name in identifiers:
            raise CandidateError("Patch ids must be unique")
        identifiers.add(name)
        if not isinstance(entry.get("why"), str) or not entry["why"].strip():
            raise CandidateError(f"{name}: patch reason is required")
        va = integer(entry.get("va"), "Patch VA")
        offset = va - VA_OFFSET
        artifact = None
        if "expect_fill" in entry:
            fill = integer(entry["expect_fill"], "Expected fill byte")
            size = integer(entry.get("length"), "Expected fill length")
            if not 0 <= fill <= 255 or not 0 < size <= len(image.payload):
                raise CandidateError(f"{name}: invalid expected fill")
            old = bytes([fill]) * size
        else:
            old = field_bytes(entry, "expect")
        if "new_file" in entry:
            if not isinstance(entry["new_file"], str) or not entry["new_file"].endswith(".bin"):
                raise CandidateError(f"{name}: artifact must be a .bin file")
            artifact_path = (spec_directory / entry["new_file"]).resolve()
            new = artifact_path.read_bytes()
            if digest(new) != entry.get("new_sha256"):
                raise CandidateError(f"{name}: compiled artifact SHA256 mismatch")
            artifact = {"file": entry["new_file"], "sha256": digest(new), "size": len(new)}
            if "pad_byte" in entry:
                padding = integer(entry["pad_byte"], "Padding byte")
                if not 0 <= padding <= 255 or len(new) > len(old):
                    raise CandidateError(f"{name}: artifact padding or size is invalid")
                new += bytes([padding]) * (len(old) - len(new))
        else:
            new = field_bytes(entry, "new")
        if not old or len(old) != len(new):
            raise CandidateError(f"{name}: replacement length must match expected bytes")
        end = offset + len(old)
        if not image.payload_offset <= offset < end <= image.tlv_offset:
            raise CandidateError(f"{name}: patch lies outside the application payload")
        if any(offset < other_end and other_start < end for other_start, other_end in ranges):
            raise CandidateError(f"{name}: patch overlap")
        if base[offset:end] != old:
            raise CandidateError(f"{name}: expected bytes do not match the inspected base")
        raw[offset:end] = new
        ranges.append((offset, end))
        reports.append({"id": name, "va": hex(va), "fileOffset": hex(offset), "length": len(old),
                        "beforeSha256": digest(old), "afterSha256": digest(new), "why": entry["why"],
                        **({"artifact": artifact} if artifact else {})})
    payload = bytes(raw[image.payload_offset:image.tlv_offset])
    if payload.count(TARGET_FIRMWARE.encode() + b"\0") != 1 or BASE_FIRMWARE.encode() + b"\0" in payload:
        raise CandidateError("Patched payload must contain exactly the distinct candidate runtime identity")
    unsigned = rebuild_container(image, payload, image.tlvs[0x01], None)
    manifest = {
        "schemaVersion": 1, "stage": "unsigned-offline-candidate", "otaEligible": False,
        "signatureValid": False, "signaturePresent": False, "physicalValidationPerformed": False,
        "flashPerformed": False, "model": MODEL, "firmwareRevision": TARGET_FIRMWARE,
        "baseSha256": BASE_SHA256, "sha256": digest(unsigned), "sizeBytes": len(unsigned),
        "payloadSha256": digest(payload), "specSha256": digest(json.dumps(spec, sort_keys=True, separators=(",", ":")).encode()),
        "builderSha256": digest(Path(__file__).read_bytes()), "vaToFileSubtract": hex(VA_OFFSET),
        "trustedPublicKeySha256": TRUSTED_PUBLIC_KEY_SHA256, "ramReservations": reservations,
        "ramReservationEvidenceVerifiedByBuilder": False, "patches": reports,
        "limits": ["Unsigned: bootloader signature acceptance is not established and this is not an OTA release.",
                   "RAM evidence is recorded, not a proof of runtime noncollision.",
                   "No physical sensor, power, timing, or fall-detection validation has been performed."],
    }
    return unsigned, manifest


def verify_release(unsigned: bytes, manifest: dict, signed: bytes, public_pem: bytes) -> dict:
    """Accept only an owner-signed version of the exact reviewed candidate."""
    if manifest.get("sha256") != digest(unsigned) or manifest.get("stage") != "unsigned-offline-candidate":
        raise CandidateError("Candidate manifest does not match the unsigned image")
    candidate = parse_image(unsigned)
    release = parse_image(signed)
    if 0x22 in candidate.tlvs or 0x22 not in release.tlvs:
        raise CandidateError("Unsigned candidate and owner signature are required")
    if candidate.raw[0x50:candidate.tlv_offset] != release.raw[0x50:release.tlv_offset]:
        raise CandidateError("Signed image payload/header differs from the reviewed candidate")
    if candidate.raw[0x10:0x50] != release.raw[0x10:0x50] or release.model != MODEL:
        raise CandidateError("Signed image outer version/model differs from the candidate")
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec, utils
    try:
        public = serialization.load_pem_public_key(public_pem)
    except (ValueError, TypeError) as error:
        raise CandidateError("A public PEM key is required; no private key is loaded") from error
    if not isinstance(public, ec.EllipticCurvePublicKey) or not isinstance(public.curve, ec.SECP256R1):
        raise CandidateError("Trusted signing key must be ECDSA P-256")
    spki = public.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    if digest(spki) != TRUSTED_PUBLIC_KEY_SHA256:
        raise CandidateError("Public key is not the pinned trusted HOPE key")
    if release.tlvs[0x01] != hashlib.sha256(spki).digest():
        raise CandidateError("Signed image key hash does not match the trusted public key")
    try:
        public.verify(release.tlvs[0x22], release.image_digest, ec.ECDSA(utils.Prehashed(hashes.SHA256())))
    except Exception as error:
        raise CandidateError("Owner signature does not verify") from error
    return {**manifest, "stage": "signature-verified-candidate", "otaEligible": True,
            "signatureValid": True, "signaturePresent": True, "unsignedSha256": digest(unsigned),
            "sha256": digest(signed), "sizeBytes": len(signed),
            "limits": ["Signature/container eligibility does not establish installation or hardware validation.",
                       "Only a matching RF20_V2.0 ring that trusts the HOPE key can accept this candidate.",
                       "Flashing requires a separate explicit action; no ring operation was performed."]}


def write_new(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as file:
        file.write(data)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("build")
    build.add_argument("spec", type=Path)
    build.add_argument("--base", type=Path, required=True)
    build.add_argument("--output", type=Path, required=True)
    build.add_argument("--manifest", type=Path, required=True)
    verify = commands.add_parser("verify-release")
    verify.add_argument("--candidate", type=Path, required=True)
    verify.add_argument("--manifest", type=Path, required=True)
    verify.add_argument("--signed", type=Path, required=True)
    verify.add_argument("--public-key", type=Path, required=True)
    verify.add_argument("--output-manifest", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == "build":
            if not args.output.name.endswith(".unsigned.bin"):
                raise CandidateError("Offline output must be named *.unsigned.bin")
            if args.output.exists() or args.manifest.exists() or args.output.resolve() == args.manifest.resolve():
                raise CandidateError("Output files must be distinct and must not already exist")
            spec = json.loads(args.spec.read_text())
            raw, manifest = build_candidate(args.base.read_bytes(), spec, args.spec.resolve().parent)
            write_new(args.output, raw)
            write_new(args.manifest, (json.dumps(manifest, indent=2) + "\n").encode())
            print(f"Built UNSIGNED offline candidate: {args.output}; OTA eligible: false")
        else:
            manifest = verify_release(args.candidate.read_bytes(), json.loads(args.manifest.read_text()),
                                      args.signed.read_bytes(), args.public_key.read_bytes())
            write_new(args.output_manifest, (json.dumps(manifest, indent=2) + "\n").encode())
            print(f"Signature and exact candidate verified: {args.output_manifest}; no flashing performed")
    except (CandidateError, OSError, json.JSONDecodeError) as error:
        sys.exit(f"Candidate check failed: {error}")


if __name__ == "__main__":
    main()
