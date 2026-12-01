# Signing and fleet key

The bootloader only accepts images signed by the key it trusts. The factory
trusts Colmi's key, so an image signed by HOPE is turned away until the ring
is switched to HOPE's key.

That switch is done once per ring, over Bluetooth, before HOPE is installed.
It is a few bytes and is verified by read-back. After it, every update is an
ordinary signed image and no cable or opening is involved.

* Private signing key: held by the owner, never shipped.
* Public key: `keys/our_signing_key.pub.pem`, for verification only.
* Stock images stop installing on a switched ring; that is expected.
* Keep a copy of the factory image to restore a ring if needed (sign it with
  the HOPE key first if the ring is already switched).
