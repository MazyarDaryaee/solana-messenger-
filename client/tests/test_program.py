import base64
import json
import struct
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from solders.keypair import Keypair
from solders.pubkey import Pubkey

from messenger.program import (
    MAX_CIPHERTEXT_LEN,
    MESSAGE_DISCRIMINATOR,
    PROGRAM_ID,
    SENDER_STATE_DISCRIMINATOR,
    MessageAccount,
    ProgramError,
    decode_message_account,
    delete_message_instruction,
    encode_send_message_args,
    extract_account_data,
    fetch_message,
    fetch_messages,
    get_next_message_id,
    instruction_discriminator,
    load_keypair,
    message_pda,
    sender_state_pda,
)


def encode_message(
    sender: Pubkey,
    receiver: Pubkey,
    *,
    message_id: int = 7,
    timestamp: int = 1_700_000_000,
    reply_to: Pubkey | None = None,
    ciphertext: bytes = b"ciphertext",
) -> bytes:
    return b"".join(
        [
            MESSAGE_DISCRIMINATOR,
            struct.pack("<Q", message_id),
            bytes(sender),
            bytes(receiver),
            struct.pack("<q", timestamp),
            b"\x00" if reply_to is None else b"\x01" + bytes(reply_to),
            b"\x11" * 32,
            b"\x22" * 24,
            struct.pack("<I", len(ciphertext)),
            ciphertext,
        ]
    )


class ProgramTests(unittest.TestCase):
    def setUp(self) -> None:
        self.sender = Keypair()
        self.receiver = Keypair()
        self.message_key = Pubkey.new_unique()

    def test_loads_64_byte_list_and_32_byte_object_keypairs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            list_path = Path(directory) / "list.json"
            list_path.write_text(json.dumps(list(bytes(self.sender))))
            loaded = load_keypair(list_path)
            self.assertEqual(loaded.keypair.pubkey(), self.sender.pubkey())
            self.assertEqual(loaded.secret_key_bytes, bytes(self.sender))

            seed = bytes(self.receiver)[:32]
            object_path = Path(directory) / "object.json"
            object_path.write_text(json.dumps({"secretKey": list(seed)}))
            loaded_seed = load_keypair(object_path)
            self.assertEqual(loaded_seed.keypair.pubkey(), self.receiver.pubkey())
            self.assertEqual(len(loaded_seed.secret_key_bytes), 64)

    def test_rejects_unsupported_keypair_shapes_and_lengths(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bad.json"
            path.write_text("{}")
            with self.assertRaisesRegex(ProgramError, "unsupported"):
                load_keypair(path)
            path.write_text("[1, 2, 3]")
            with self.assertRaisesRegex(ProgramError, "expected 32 or 64"):
                load_keypair(path)

    def test_pdas_are_deterministic_and_message_ids_are_distinct(self) -> None:
        state = sender_state_pda(self.sender.pubkey())
        self.assertEqual(state, sender_state_pda(self.sender.pubkey()))
        first = message_pda(self.sender.pubkey(), self.receiver.pubkey(), 0)
        second = message_pda(self.sender.pubkey(), self.receiver.pubkey(), 1)
        self.assertNotEqual(first, second)

    def test_encodes_send_args_without_and_with_reply(self) -> None:
        ephemeral = b"\x01" * 32
        nonce = b"\x02" * 24
        ciphertext = b"payload"
        plain = encode_send_message_args(ephemeral, nonce, ciphertext, None)
        reply = encode_send_message_args(
            ephemeral, nonce, ciphertext, self.message_key
        )

        self.assertTrue(plain.startswith(instruction_discriminator("send_message")))
        self.assertEqual(plain[-1:], b"\x00")
        self.assertEqual(reply[-33:], b"\x01" + bytes(self.message_key))
        self.assertEqual(
            struct.unpack_from("<I", plain, 8 + 32 + 24)[0], len(ciphertext)
        )

    def test_rejects_invalid_send_argument_lengths(self) -> None:
        cases = [
            (b"x" * 31, b"n" * 24, b"c", "ephemeral"),
            (b"x" * 32, b"n" * 23, b"c", "nonce"),
            (
                b"x" * 32,
                b"n" * 24,
                b"c" * (MAX_CIPHERTEXT_LEN + 1),
                "max",
            ),
        ]
        for ephemeral, nonce, ciphertext, message in cases:
            with self.subTest(message=message):
                with self.assertRaisesRegex(ProgramError, message):
                    encode_send_message_args(
                        ephemeral, nonce, ciphertext, None
                    )

    def test_decodes_message_without_and_with_reply(self) -> None:
        for reply_to in (None, Pubkey.new_unique()):
            with self.subTest(reply_to=reply_to):
                decoded = decode_message_account(
                    self.message_key,
                    encode_message(
                        self.sender.pubkey(),
                        self.receiver.pubkey(),
                        reply_to=reply_to,
                    ),
                )
                self.assertEqual(decoded.id, 7)
                self.assertEqual(decoded.sender, self.sender.pubkey())
                self.assertEqual(decoded.receiver, self.receiver.pubkey())
                self.assertEqual(decoded.reply_to, reply_to)
                self.assertEqual(decoded.ephemeral_pk, b"\x11" * 32)
                self.assertEqual(decoded.nonce, b"\x22" * 24)
                self.assertEqual(decoded.ciphertext, b"ciphertext")

    def test_rejects_non_message_invalid_option_and_truncated_accounts(self) -> None:
        valid = encode_message(self.sender.pubkey(), self.receiver.pubkey())
        with self.assertRaisesRegex(ProgramError, "not a Message"):
            decode_message_account(self.message_key, b"not-message")

        invalid_option = bytearray(valid)
        invalid_option[8 + 8 + 32 + 32 + 8] = 2
        with self.assertRaisesRegex(ProgramError, "invalid reply_to"):
            decode_message_account(self.message_key, bytes(invalid_option))

        with self.assertRaisesRegex(ProgramError, "truncated"):
            decode_message_account(self.message_key, valid[:-1])

    def test_extracts_account_data_from_rpc_shapes(self) -> None:
        raw = b"account bytes"
        encoded = base64.b64encode(raw).decode()
        self.assertEqual(extract_account_data({"data": [encoded, "base64"]}), raw)
        self.assertEqual(extract_account_data({"data": encoded}), raw)
        self.assertEqual(extract_account_data(SimpleNamespace(data=raw)), raw)

    def test_next_id_handles_missing_valid_and_wrong_accounts(self) -> None:
        class Client:
            value = None

            def get_account_info(inner_self, _pubkey):
                return SimpleNamespace(value=inner_self.value)

        client = Client()
        self.assertEqual(get_next_message_id(client, self.sender.pubkey()), 0)
        client.value = SimpleNamespace(
            data=SENDER_STATE_DISCRIMINATOR + struct.pack("<Q", 42)
        )
        self.assertEqual(get_next_message_id(client, self.sender.pubkey()), 42)
        client.value = SimpleNamespace(data=b"wrong" + struct.pack("<Q", 42))
        with self.assertRaisesRegex(ProgramError, "unexpected discriminator"):
            get_next_message_id(client, self.sender.pubkey())

    def test_fetch_message_and_filter_program_accounts(self) -> None:
        raw = encode_message(self.sender.pubkey(), self.receiver.pubkey())

        class Client:
            def get_account_info(inner_self, _pubkey):
                return SimpleNamespace(value=SimpleNamespace(data=raw))

            def get_program_accounts(inner_self, _program_id):
                return SimpleNamespace(
                    value=[
                        SimpleNamespace(
                            pubkey=self.message_key,
                            account=SimpleNamespace(data=raw),
                        ),
                        SimpleNamespace(
                            pubkey=Pubkey.new_unique(),
                            account=SimpleNamespace(data=b"other"),
                        ),
                    ]
                )

        client = Client()
        self.assertEqual(fetch_message(client, self.message_key).id, 7)
        messages = fetch_messages(client)
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0].pubkey, self.message_key)

    def test_delete_instruction_returns_rent_to_original_sender(self) -> None:
        message = MessageAccount(
            pubkey=self.message_key,
            id=0,
            sender=self.sender.pubkey(),
            receiver=self.receiver.pubkey(),
            timestamp=0,
            reply_to=None,
            ephemeral_pk=b"\0" * 32,
            nonce=b"\0" * 24,
            ciphertext=b"",
        )
        instruction = delete_message_instruction(self.receiver.pubkey(), message)
        self.assertEqual(instruction.program_id, PROGRAM_ID)
        self.assertEqual(instruction.accounts[0].pubkey, self.receiver.pubkey())
        self.assertTrue(instruction.accounts[0].is_signer)
        self.assertEqual(instruction.accounts[2].pubkey, self.sender.pubkey())


if __name__ == "__main__":
    unittest.main()
