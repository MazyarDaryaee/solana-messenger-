import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from click.testing import CliRunner
from nacl.public import PrivateKey
from solders.keypair import Keypair
from solders.pubkey import Pubkey

from messenger.cli import main
from messenger.crypto import EncryptedMessage
from messenger.program import LoadedKeypair, MessageAccount, ProgramError


def message_account(
    *,
    sender: Pubkey,
    receiver: Pubkey,
    message_id: int = 1,
    timestamp: int = 1_700_000_000,
    ciphertext: bytes = b"cipher",
) -> MessageAccount:
    return MessageAccount(
        pubkey=Pubkey.new_unique(),
        id=message_id,
        sender=sender,
        receiver=receiver,
        timestamp=timestamp,
        reply_to=None,
        ephemeral_pk=b"\x01" * 32,
        nonce=b"\x02" * 24,
        ciphertext=ciphertext,
    )


class CliTests(unittest.TestCase):
    def setUp(self) -> None:
        self.runner = CliRunner()
        self.local = Keypair()
        self.other = Keypair()
        self.loaded = LoadedKeypair(self.local, bytes(self.local))
        self.keypair_patch = patch("messenger.cli.load_keypair", return_value=self.loaded)
        self.keypair_patch.start()
        self.addCleanup(self.keypair_patch.stop)

    def invoke(self, args: list[str], input_text: str | None = None):
        return self.runner.invoke(
            main,
            ["--keypair", "unused.json", *args],
            input=input_text,
        )

    @patch("messenger.cli.send_signed_instruction", return_value="signature-1")
    @patch("messenger.cli.get_next_message_id", return_value=3)
    @patch("messenger.cli.encrypt_for_receiver")
    def test_send_flow(
        self, encrypt, _next_id, send_signed
    ) -> None:
        encrypted = EncryptedMessage(
            ephemeral_pk=bytes(PrivateKey.generate().public_key),
            nonce=b"\x02" * 24,
            ciphertext=b"encrypted",
        )
        encrypt.return_value = encrypted

        result = self.invoke(
            ["send", str(self.other.pubkey()), "--message", "hello"]
        )

        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("signature: signature-1", result.output)
        self.assertIn("id:        3", result.output)
        encrypt.assert_called_once_with(bytes(self.other.pubkey()), b"hello")
        instruction = send_signed.call_args.args[2]
        self.assertEqual(instruction.accounts[0].pubkey, self.local.pubkey())
        self.assertEqual(instruction.accounts[1].pubkey, self.other.pubkey())

    @patch("messenger.cli.send_signed_instruction", return_value="signature-file")
    @patch("messenger.cli.get_next_message_id", return_value=0)
    @patch("messenger.cli.encrypt_for_receiver")
    def test_send_reads_binary_message_file(
        self, encrypt, _next_id, _send_signed
    ) -> None:
        encrypt.return_value = EncryptedMessage(
            b"\x01" * 32, b"\x02" * 24, b"cipher"
        )
        with self.runner.isolated_filesystem():
            Path("message.bin").write_bytes(b"\0binary")
            result = self.invoke(
                [
                    "send",
                    str(self.other.pubkey()),
                    "--message-file",
                    "message.bin",
                ]
            )

        self.assertEqual(result.exit_code, 0, result.output)
        encrypt.assert_called_once_with(bytes(self.other.pubkey()), b"\0binary")

    def test_send_rejects_message_and_file_together(self) -> None:
        with self.runner.isolated_filesystem():
            Path("message.txt").write_text("file")
            result = self.invoke(
                [
                    "send",
                    str(self.other.pubkey()),
                    "--message",
                    "inline",
                    "--message-file",
                    "message.txt",
                ]
            )

        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("either --message or --message-file", result.output)

    @patch("messenger.cli.encrypt_for_receiver")
    def test_send_rejects_plaintext_over_program_limit(self, encrypt) -> None:
        encrypt.return_value = EncryptedMessage(
            b"\x01" * 32, b"\x02" * 24, b"x" * 513
        )
        result = self.invoke(
            ["send", str(self.other.pubkey()), "--message", "too long"]
        )
        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("program max is 512", result.output)
        self.assertIn("at most 496 bytes", result.output)

    @patch("messenger.cli.decrypt_for_receiver", return_value=b"decrypted body")
    @patch("messenger.cli.fetch_messages")
    def test_inbox_filters_receiver_sorts_and_decrypts(
        self, fetch_messages, decrypt
    ) -> None:
        later = message_account(
            sender=self.other.pubkey(),
            receiver=self.local.pubkey(),
            message_id=2,
            timestamp=20,
        )
        earlier = message_account(
            sender=self.other.pubkey(),
            receiver=self.local.pubkey(),
            message_id=1,
            timestamp=10,
        )
        unrelated = message_account(
            sender=self.local.pubkey(),
            receiver=self.other.pubkey(),
            timestamp=1,
        )
        fetch_messages.return_value = [later, unrelated, earlier]

        result = self.invoke(["inbox"])

        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(result.output.count("decrypted body"), 2)
        self.assertLess(result.output.index("id:       1"), result.output.index("id:       2"))
        self.assertEqual(decrypt.call_count, 2)

    @patch("messenger.cli.fetch_messages", return_value=[])
    def test_empty_inbox(self, _fetch_messages) -> None:
        result = self.invoke(["inbox"])
        self.assertEqual(result.exit_code, 0)
        self.assertIn("No messages found.", result.output)

    @patch("messenger.cli.decrypt_for_receiver", side_effect=ValueError("bad box"))
    @patch("messenger.cli.fetch_messages")
    def test_inbox_can_show_or_hide_failed_decryption(
        self, fetch_messages, _decrypt
    ) -> None:
        fetch_messages.return_value = [
            message_account(sender=self.other.pubkey(), receiver=self.local.pubkey())
        ]
        hidden = self.invoke(["inbox"])
        shown = self.invoke(["inbox", "--include-failed"])

        self.assertNotIn("could not decrypt", hidden.output)
        self.assertIn("could not decrypt: bad box", shown.output)

    @patch("messenger.cli.decrypt_for_receiver", return_value=b"shown")
    @patch("messenger.cli.fetch_message")
    def test_show_decrypts_message_for_receiver(self, fetch_message, decrypt) -> None:
        message = message_account(
            sender=self.other.pubkey(), receiver=self.local.pubkey()
        )
        fetch_message.return_value = message

        result = self.invoke(["show", str(message.pubkey)])

        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("shown", result.output)
        decrypt.assert_called_once()

    @patch("messenger.cli.fetch_message")
    def test_show_rejects_message_for_another_receiver(self, fetch_message) -> None:
        message = message_account(
            sender=self.local.pubkey(), receiver=self.other.pubkey()
        )
        fetch_message.return_value = message
        result = self.invoke(["show", str(message.pubkey)])

        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("not addressed to the configured keypair", result.output)

    @patch("messenger.cli.send_signed_instruction", return_value="deleted")
    @patch("messenger.cli.fetch_message")
    def test_delete_allows_sender_or_receiver(
        self, fetch_message, send_signed
    ) -> None:
        for sender, receiver in (
            (self.local.pubkey(), self.other.pubkey()),
            (self.other.pubkey(), self.local.pubkey()),
        ):
            with self.subTest(sender=sender):
                fetch_message.return_value = message_account(
                    sender=sender, receiver=receiver
                )
                result = self.invoke(
                    ["delete", str(fetch_message.return_value.pubkey)]
                )
                self.assertEqual(result.exit_code, 0, result.output)
                self.assertIn("signature: deleted", result.output)
        self.assertEqual(send_signed.call_count, 2)

    @patch("messenger.cli.fetch_message")
    def test_delete_rejects_unrelated_signer(self, fetch_message) -> None:
        fetch_message.return_value = message_account(
            sender=self.other.pubkey(), receiver=Keypair().pubkey()
        )
        result = self.invoke(
            ["delete", str(fetch_message.return_value.pubkey)]
        )

        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("neither the message sender nor receiver", result.output)

    @patch("messenger.cli.fetch_messages", side_effect=ProgramError("RPC failed"))
    def test_rpc_program_errors_are_user_friendly(self, _fetch_messages) -> None:
        result = self.invoke(["inbox"])
        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("RPC failed", result.output)


if __name__ == "__main__":
    unittest.main()
