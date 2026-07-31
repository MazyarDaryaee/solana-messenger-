import unittest

from nacl.exceptions import CryptoError
from solders.keypair import Keypair

from messenger.crypto import (
    EPHEMERAL_PK_LEN,
    MAC_LEN,
    NONCE_LEN,
    decrypt_for_receiver,
    encrypt_for_receiver,
    max_plaintext_len,
)


class CryptoTests(unittest.TestCase):
    def setUp(self) -> None:
        self.receiver = Keypair()

    def test_encrypt_decrypt_round_trip(self) -> None:
        plaintext = "hello from Solana 👋".encode()
        encrypted = encrypt_for_receiver(bytes(self.receiver.pubkey()), plaintext)

        self.assertEqual(len(encrypted.ephemeral_pk), EPHEMERAL_PK_LEN)
        self.assertEqual(len(encrypted.nonce), NONCE_LEN)
        self.assertEqual(len(encrypted.ciphertext), len(plaintext) + MAC_LEN)
        self.assertEqual(
            decrypt_for_receiver(
                bytes(self.receiver),
                encrypted.ephemeral_pk,
                encrypted.nonce,
                encrypted.ciphertext,
            ),
            plaintext,
        )

    def test_same_plaintext_uses_fresh_ephemeral_key_and_nonce(self) -> None:
        first = encrypt_for_receiver(bytes(self.receiver.pubkey()), b"same")
        second = encrypt_for_receiver(bytes(self.receiver.pubkey()), b"same")

        self.assertNotEqual(first.ephemeral_pk, second.ephemeral_pk)
        self.assertNotEqual(first.nonce, second.nonce)
        self.assertNotEqual(first.ciphertext, second.ciphertext)

    def test_wrong_receiver_cannot_decrypt(self) -> None:
        encrypted = encrypt_for_receiver(bytes(self.receiver.pubkey()), b"secret")

        with self.assertRaises(CryptoError):
            decrypt_for_receiver(
                bytes(Keypair()),
                encrypted.ephemeral_pk,
                encrypted.nonce,
                encrypted.ciphertext,
            )

    def test_tampered_ciphertext_is_rejected(self) -> None:
        encrypted = encrypt_for_receiver(bytes(self.receiver.pubkey()), b"secret")
        tampered = bytearray(encrypted.ciphertext)
        tampered[-1] ^= 1

        with self.assertRaises(CryptoError):
            decrypt_for_receiver(
                bytes(self.receiver),
                encrypted.ephemeral_pk,
                encrypted.nonce,
                bytes(tampered),
            )

    def test_max_plaintext_accounts_for_authentication_tag(self) -> None:
        self.assertEqual(max_plaintext_len(512), 496)


if __name__ == "__main__":
    unittest.main()
