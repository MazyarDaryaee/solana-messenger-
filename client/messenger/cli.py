from datetime import datetime
from pathlib import Path

import click
from nacl.exceptions import CryptoError
from solana.rpc.api import Client
from solders.pubkey import Pubkey

from .crypto import (
    EncryptionError,
    decrypt_for_receiver,
    encrypt_for_receiver,
    max_plaintext_len,
)
from .program import (
    MAX_CIPHERTEXT_LEN,
    ProgramError,
    delete_message_instruction,
    fetch_message,
    fetch_messages,
    get_next_message_id,
    load_keypair,
    message_pda,
    pubkey_bytes,
    send_message_instruction,
    send_signed_instruction,
    sender_state_pda,
)


DEFAULT_RPC_URL = "http://127.0.0.1:8899"
DEFAULT_KEYPAIR = "~/.config/solana/id.json"


@click.group()
@click.option(
    "--rpc-url",
    default=DEFAULT_RPC_URL,
    envvar="SOLANA_RPC_URL",
    show_default=True,
)
@click.option("--keypair", default=DEFAULT_KEYPAIR, show_default=True)
@click.pass_context
def main(ctx: click.Context, rpc_url: str, keypair: str) -> None:
    """CLI for sending and reading encrypted solana_messenger messages."""
    ctx.obj = {
        "client": Client(rpc_url),
        "keypair_path": keypair,
    }


@main.command()
@click.argument("receiver")
@click.option(
    "-m",
    "--message",
    help="Message text. If omitted, the CLI prompts for it.",
)
@click.option(
    "--message-file",
    type=click.Path(exists=True, dir_okay=False),
    help="Read message bytes from a file.",
)
@click.option("--reply-to", help="Optional message account pubkey this message replies to.")
@click.pass_context
def send(
    ctx: click.Context,
    receiver: str,
    message: str | None,
    message_file: str | None,
    reply_to: str | None,
) -> None:
    """Encrypt a message for RECEIVER and store it on-chain."""
    client: Client = ctx.obj["client"]
    try:
        loaded = load_keypair(ctx.obj["keypair_path"])
        sender = loaded.keypair.pubkey()
        receiver_pubkey = Pubkey.from_string(receiver)
        reply_to_pubkey = Pubkey.from_string(reply_to) if reply_to else None
    except (ProgramError, ValueError) as exc:
        raise click.ClickException(str(exc)) from exc

    plaintext = read_plaintext(message, message_file)
    try:
        encrypted = encrypt_for_receiver(pubkey_bytes(receiver_pubkey), plaintext)
    except EncryptionError as exc:
        raise click.ClickException(str(exc)) from exc

    if len(encrypted.ciphertext) > MAX_CIPHERTEXT_LEN:
        raise click.ClickException(
            f"encrypted ciphertext is {len(encrypted.ciphertext)} bytes; "
            f"program max is {MAX_CIPHERTEXT_LEN}. "
            "With this encryption, plaintext should be at most "
            f"{max_plaintext_len(MAX_CIPHERTEXT_LEN)} bytes."
        )

    try:
        next_id = get_next_message_id(client, sender)
        state = sender_state_pda(sender)
        message_account = message_pda(sender, receiver_pubkey, next_id)
        instruction = send_message_instruction(
            sender=sender,
            receiver=receiver_pubkey,
            sender_state=state,
            message=message_account,
            ephemeral_pk=encrypted.ephemeral_pk,
            nonce=encrypted.nonce,
            ciphertext=encrypted.ciphertext,
            reply_to=reply_to_pubkey,
        )
        signature = send_signed_instruction(client, loaded.keypair, instruction)
    except ProgramError as exc:
        raise click.ClickException(str(exc)) from exc

    click.echo(f"signature: {signature}")
    click.echo(f"message:   {message_account}")
    click.echo(f"id:        {next_id}")


@main.command()
@click.option(
    "--include-failed",
    is_flag=True,
    help="Show messages addressed to this key that fail decryption.",
)
@click.pass_context
def inbox(ctx: click.Context, include_failed: bool) -> None:
    """Fetch and decrypt messages addressed to the local keypair."""
    client: Client = ctx.obj["client"]
    try:
        loaded = load_keypair(ctx.obj["keypair_path"])
        receiver = loaded.keypair.pubkey()
        messages = [msg for msg in fetch_messages(client) if msg.receiver == receiver]
    except ProgramError as exc:
        raise click.ClickException(str(exc)) from exc

    messages.sort(key=lambda msg: (msg.timestamp, msg.id))

    if not messages:
        click.echo("No messages found.")
        return

    for msg in messages:
        try:
            plaintext = decrypt_for_receiver(
                loaded.secret_key_bytes,
                msg.ephemeral_pk,
                msg.nonce,
                msg.ciphertext,
            )
        except (CryptoError, ProgramError, ValueError) as exc:
            if include_failed:
                print_message(msg, f"[could not decrypt: {exc}]")
            continue

        print_message(msg, plaintext.decode("utf-8", errors="replace"))


@main.command()
@click.argument("message_pubkey")
@click.pass_context
def show(ctx: click.Context, message_pubkey: str) -> None:
    """Fetch and decrypt one message account."""
    client: Client = ctx.obj["client"]
    try:
        loaded = load_keypair(ctx.obj["keypair_path"])
        msg = fetch_message(client, Pubkey.from_string(message_pubkey))
    except (ProgramError, ValueError) as exc:
        raise click.ClickException(str(exc)) from exc

    if msg.receiver != loaded.keypair.pubkey():
        raise click.ClickException("this message is not addressed to the configured keypair")

    try:
        plaintext = decrypt_for_receiver(
            loaded.secret_key_bytes,
            msg.ephemeral_pk,
            msg.nonce,
            msg.ciphertext,
        )
    except (CryptoError, EncryptionError) as exc:
        raise click.ClickException(f"could not decrypt message: {exc}") from exc

    print_message(msg, plaintext.decode("utf-8", errors="replace"))


@main.command()
@click.argument("message_pubkey")
@click.pass_context
def delete(ctx: click.Context, message_pubkey: str) -> None:
    """Delete a message if the local keypair is its sender or receiver."""
    client: Client = ctx.obj["client"]
    try:
        loaded = load_keypair(ctx.obj["keypair_path"])
        msg = fetch_message(client, Pubkey.from_string(message_pubkey))
        signer = loaded.keypair.pubkey()
    except (ProgramError, ValueError) as exc:
        raise click.ClickException(str(exc)) from exc

    if signer != msg.sender and signer != msg.receiver:
        raise click.ClickException("configured keypair is neither the message sender nor receiver")

    try:
        instruction = delete_message_instruction(signer, msg)
        signature = send_signed_instruction(client, loaded.keypair, instruction)
    except ProgramError as exc:
        raise click.ClickException(str(exc)) from exc

    click.echo(f"signature: {signature}")


def read_plaintext(message: str | None, message_file: str | None) -> bytes:
    if message is not None and message_file is not None:
        raise click.ClickException("use either --message or --message-file, not both")
    if message_file is not None:
        return Path(message_file).read_bytes()
    if message is None:
        message = click.prompt("Message")
    return message.encode("utf-8")


def print_message(msg, plaintext: str) -> None:
    timestamp = datetime.fromtimestamp(msg.timestamp).isoformat(sep=" ", timespec="seconds")
    click.echo("")
    click.echo(f"message:  {msg.pubkey}")
    click.echo(f"id:       {msg.id}")
    click.echo(f"from:     {msg.sender}")
    click.echo(f"to:       {msg.receiver}")
    click.echo(f"time:     {timestamp}")
    if msg.reply_to is not None:
        click.echo(f"reply-to: {msg.reply_to}")
    click.echo("body:")
    click.echo(plaintext)


if __name__ == "__main__":
    main()
