"""Offline candidate guard tests; no ring access or production signing key."""
import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "tools" / "hope_candidate.py"
SPEC = importlib.util.spec_from_file_location("hope_candidate", MODULE_PATH)
candidate = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = candidate
SPEC.loader.exec_module(candidate)

BASE = ROOT / "data_collection_test" / "HOPE_DEV1_oursigned.bin"
PUBLIC_KEY = ROOT / "docs/firmware/hope_firmware_src/keys/our_signing_key.pub.pem"


def spec_for_identity():
    return {
        "schemaVersion": 1,
        "base_sha256": candidate.BASE_SHA256,
        "model": "RF20_V2.0",
        "base_firmware_revision": "HOPE_Vdev____260709",
        "firmware_revision": "HOPE_Vimu1___261201",
        "ram_reservations": [{"start": "0x20015600", "size": 32, "why": "Test-only declared region, not a hardware allocation proof"}],
        "patches": [{
            "id": "runtime-identity",
            "va": "0x7d580",
            "expect_ascii": "HOPE_Vdev____260709",
            "new_ascii": "HOPE_Vimu1___261201",
            "why": "Test the guarded candidate container build",
        }],
    }


class CandidateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = BASE.read_bytes()

    def build(self, spec=None, directory=None):
        return candidate.build_candidate(self.base, spec or spec_for_identity(), Path(directory or "."))

    def test_unsigned_candidate_has_valid_hash_lengths_sum_and_no_signature(self):
        raw, manifest = self.build()
        image = candidate.parse_image(raw)
        self.assertNotIn(0x22, image.tlvs)
        self.assertFalse(manifest["otaEligible"])
        self.assertFalse(manifest["signatureValid"])
        self.assertEqual(image.model, "RF20_V2.0")
        self.assertEqual(image.payload.count(b"HOPE_Vimu1___261201\0"), 1)
        self.assertEqual(manifest["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(manifest["baseSha256"], candidate.BASE_SHA256)
        self.assertEqual(raw, self.build()[0])

    def test_wrong_base_is_rejected_before_modification(self):
        changed = bytearray(self.base)
        changed[0x1000] ^= 1
        with self.assertRaisesRegex(candidate.CandidateError, "base SHA256"):
            candidate.build_candidate(bytes(changed), spec_for_identity(), Path("."))
        spec = spec_for_identity()
        spec["base_sha256"] = "0" * 64
        with self.assertRaisesRegex(candidate.CandidateError, "base SHA256"):
            self.build(spec)

    def test_expected_bytes_bounds_overlap_and_replacement_length_are_guards(self):
        spec = spec_for_identity()
        spec["patches"][0]["expect_ascii"] = "wrong____________"
        with self.assertRaises(candidate.CandidateError):
            self.build(spec)
        spec = spec_for_identity()
        spec["patches"][0]["va"] = "0x10000"
        with self.assertRaisesRegex(candidate.CandidateError, "payload"):
            self.build(spec)
        spec = spec_for_identity()
        spec["patches"].append({**spec["patches"][0], "id": "overlap"})
        with self.assertRaisesRegex(candidate.CandidateError, "overlap"):
            self.build(spec)
        spec = spec_for_identity()
        spec["patches"][0]["new_ascii"] = "short"
        with self.assertRaisesRegex(candidate.CandidateError, "length"):
            self.build(spec)

    def test_blob_requires_exact_artifact_hash_and_blank_cave(self):
        with tempfile.TemporaryDirectory() as tmp:
            blob = Path(tmp) / "hook.bin"
            blob.write_bytes(b"\x00\xbf\x70\x47")
            # An FF fixture exercises byte guards; it does not claim this
            # region is unused or suitable for executable production code.
            image = candidate.parse_image(self.base)
            cave_offset = self.base.index(b"\xff" * 4096, image.payload_offset, image.tlv_offset)
            spec = spec_for_identity()
            spec["patches"].append({
                "id": "test-cave", "va": hex(cave_offset + candidate.VA_OFFSET), "expect_fill": 255,
                "length": 4096, "new_file": "hook.bin",
                "new_sha256": hashlib.sha256(blob.read_bytes()).hexdigest(),
                "pad_byte": 255, "why": "Test-only cave fixture",
            })
            raw, manifest = self.build(spec, tmp)
            self.assertEqual(len(manifest["patches"]), 2)
            self.assertEqual(raw[cave_offset:cave_offset + 4], blob.read_bytes())
            blob.write_bytes(b"\x01\xbf\x70\x47")
            with self.assertRaisesRegex(candidate.CandidateError, "artifact SHA256"):
                self.build(spec, tmp)
            spec["patches"][1]["new_sha256"] = hashlib.sha256(blob.read_bytes()).hexdigest()
            spec["patches"][1]["va"] = "0x10800"
            with self.assertRaisesRegex(candidate.CandidateError, "expected bytes"):
                self.build(spec, tmp)

    def test_model_base_identity_new_identity_and_ram_declarations_are_required(self):
        for key, value in [("model", "RF20CA_V2.0"), ("base_firmware_revision", "wrong"), ("firmware_revision", "wrong")]:
            spec = spec_for_identity()
            spec[key] = value
            with self.assertRaises(candidate.CandidateError):
                self.build(spec)
        spec = spec_for_identity()
        spec["ram_reservations"] = []
        with self.assertRaisesRegex(candidate.CandidateError, "RAM"):
            self.build(spec)

    def test_only_the_pinned_single_byte_broker_may_use_byte_alignment(self):
        spec = spec_for_identity()
        spec["ram_reservations"].append({
            "start": "0x200156fd", "size": 1,
            "why": "Audited byte broker preserves the original gyro flag bit",
        })
        _, manifest = self.build(spec)
        self.assertEqual(manifest["ramReservations"][-1]["alignment"], 1)
        for start, size in [("0x200156fe", 1), ("0x200156fd", 2), ("0x200156fd", 4)]:
            spec["ram_reservations"][-1].update(start=start, size=size)
            with self.assertRaisesRegex(candidate.CandidateError, "alignment"):
                self.build(spec)

    def test_parser_rejects_second_length_checksum_and_payload_hash_corruption(self):
        for position in (8, 12, 0x1000):
            raw = bytearray(self.base)
            raw[position] ^= 1
            if position == 0x1000:
                struct.pack_into("<I", raw, 12, sum(raw[0x50:]) & 0xffffffff)
            with self.assertRaises(candidate.CandidateError):
                candidate.parse_image(bytes(raw))

    def test_unsigned_image_is_never_accepted_as_a_release(self):
        unsigned, manifest = self.build()
        with self.assertRaisesRegex(candidate.CandidateError, "signature"):
            candidate.verify_release(unsigned, manifest, unsigned, PUBLIC_KEY.read_bytes())

    def test_real_unsigned_container_is_recognized_but_blocked_by_companion_flasher(self):
        unsigned, _ = self.build()
        protocol = (ROOT / "docs/firmware/hope_firmware_src/app/protocol.js").as_uri()
        script = f"""
import assert from 'node:assert/strict';
import {{ readFileSync }} from 'node:fs';
import {{ inspectImage, imageSigner, imageFlashAllowed }} from {json.dumps(protocol)};
const raw = new Uint8Array(readFileSync(0));
const image = inspectImage(raw);
assert.equal(image.ok, true);
assert.equal(image.fwRevision, 'HOPE_Vimu1___261201');
image.signer = await imageSigner(raw);
assert.equal(image.signer, null);
assert.equal(imageFlashAllowed(image, 'RF20_V2.0', true), false);
"""
        subprocess.run(["node", "--input-type=module", "-e", script], input=unsigned,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)

    def test_existing_signed_dev_is_not_the_modified_payload(self):
        unsigned, manifest = self.build()
        with self.assertRaisesRegex(candidate.CandidateError, "payload|header"):
            candidate.verify_release(unsigned, manifest, self.base, PUBLIC_KEY.read_bytes())

    def test_signature_keyhash_and_exact_candidate_are_checked_with_ephemeral_test_key(self):
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec, utils
        key = ec.generate_private_key(ec.SECP256R1())
        public = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
        spki = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        keyhash = hashlib.sha256(spki).digest()
        unsigned, manifest = self.build()
        image = candidate.parse_image(unsigned)
        signature = key.sign(image.image_digest, ec.ECDSA(utils.Prehashed(hashes.SHA256())))
        signed = candidate.rebuild_container(image, image.payload, keyhash, signature)
        with self.assertRaisesRegex(candidate.CandidateError, "trusted"):
            candidate.verify_release(unsigned, manifest, signed, public)
        with patch.object(candidate, "TRUSTED_PUBLIC_KEY_SHA256", keyhash.hex()):
            release = candidate.verify_release(unsigned, manifest, signed, public)
            self.assertTrue(release["signatureValid"])
            self.assertTrue(release["otaEligible"])
            self.assertFalse(release["physicalValidationPerformed"])
            wrong_keyhash = candidate.rebuild_container(image, image.payload, b"\0" * 32, signature)
            with self.assertRaisesRegex(candidate.CandidateError, "key hash"):
                candidate.verify_release(unsigned, manifest, wrong_keyhash, public)
            bad_signature = candidate.rebuild_container(image, image.payload, keyhash, signature[:-1] + bytes([signature[-1] ^ 1]))
            with self.assertRaisesRegex(candidate.CandidateError, "signature"):
                candidate.verify_release(unsigned, manifest, bad_signature, public)

    def test_altered_candidate_manifest_is_rejected(self):
        unsigned, manifest = self.build()
        manifest["sha256"] = "0" * 64
        with self.assertRaisesRegex(candidate.CandidateError, "manifest"):
            candidate.verify_release(unsigned, manifest, self.base, PUBLIC_KEY.read_bytes())


if __name__ == "__main__":
    unittest.main()
