from dataclasses import dataclass

from nacl.bindings import (
    crypto_sign_ed25519_pk_to_curve25519,
    crypto_sign_ed25519_sk_to_curve25519,
)
from nacl.exceptions import CryptoError
from nacl.public import Box, PrivateKey, PublicKey
from nacl.utils import random


NONCE_LEN = Box.NONCE_SIZE
EPHEMERAL_PK_LEN = 32
MAC_LEN = 16


class EncryptionError(ValueError):
    """Raised when a Solana key cannot be used for message encryption."""


@dataclass(frozen=True)
class EncryptedMessage:
    ephemeral_pk: bytes
    nonce: bytes
    ciphertext: bytes


def encrypt_for_receiver(
    receiver_ed25519_public_key: bytes,
    plaintext: bytes,
) -> EncryptedMessage:
    """Encrypt plaintext for a Solana keypair public key.

    Solana wallet keys are Ed25519 signing keys. NaCl public-key encryption uses
    X25519 keys, so the receiver public key is converted before encryption.
    This only works for real wallet/keypair public keys, not PDAs.
    """
    try:
        receiver_curve_pk = crypto_sign_ed25519_pk_to_curve25519(
            receiver_ed25519_public_key
        )
    except (CryptoError, ValueError) as exc:
        raise EncryptionError(
            "receiver public key cannot be converted for encryption; "
            "use a wallet/keypair pubkey, not a PDA"
        ) from exc

    ephemeral_sk = PrivateKey.generate()
    nonce = random(NONCE_LEN)
    box = Box(ephemeral_sk, PublicKey(receiver_curve_pk))
    encrypted = box.encrypt(plaintext, nonce)

    return EncryptedMessage(
        ephemeral_pk=bytes(ephemeral_sk.public_key),
        nonce=bytes(encrypted.nonce),
        ciphertext=bytes(encrypted.ciphertext),
    )


def decrypt_for_receiver(
    receiver_ed25519_secret_key: bytes,
    ephemeral_pk: bytes,
    nonce: bytes,
    ciphertext: bytes,
) -> bytes:
    """Decrypt a message using the receiver's Solana keypair secret bytes."""
    try:
        receiver_curve_sk = crypto_sign_ed25519_sk_to_curve25519(receiver_ed25519_secret_key)
    except (CryptoError, ValueError) as exc:
        raise EncryptionError("receiver keypair cannot be converted for decryption") from exc

    box = Box(PrivateKey(receiver_curve_sk), PublicKey(ephemeral_pk))
    return bytes(box.decrypt(ciphertext, nonce))


def max_plaintext_len(max_ciphertext_len: int) -> int:
    return max_ciphertext_len - MAC_LEN
