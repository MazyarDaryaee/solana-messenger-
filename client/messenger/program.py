import base64
import hashlib
import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

from solana.rpc.api import Client
from solders.hash import Hash
from solders.instruction import AccountMeta, Instruction
from solders.keypair import Keypair
from solders.message import Message
from solders.pubkey import Pubkey
from solders.transaction import Transaction


PROGRAM_ID = Pubkey.from_string("7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA")
SYSTEM_PROGRAM_ID = Pubkey.from_string("11111111111111111111111111111111")

MAX_CIPHERTEXT_LEN = 512
STATE_SEED = b"state"
MSG_SEED = b"msg"


class ProgramError(ValueError):
    pass


@dataclass(frozen=True)
class LoadedKeypair:
    keypair: Keypair
    secret_key_bytes: bytes


@dataclass(frozen=True)
class MessageAccount:
    pubkey: Pubkey
    id: int
    sender: Pubkey
    receiver: Pubkey
    timestamp: int
    reply_to: Pubkey | None
    ephemeral_pk: bytes
    nonce: bytes
    ciphertext: bytes


def instruction_discriminator(name: str) -> bytes:
    return hashlib.sha256(f"global:{name}".encode("utf-8")).digest()[:8]


def account_discriminator(name: str) -> bytes:
    return hashlib.sha256(f"account:{name}".encode("utf-8")).digest()[:8]


MESSAGE_DISCRIMINATOR = account_discriminator("Message")
SENDER_STATE_DISCRIMINATOR = account_discriminator("SenderState")


def pubkey_bytes(pubkey: Pubkey) -> bytes:
    return bytes(pubkey)


def pubkey_from_bytes(raw: bytes) -> Pubkey:
    if hasattr(Pubkey, "from_bytes"):
        return Pubkey.from_bytes(raw)
    return Pubkey(raw)


def load_keypair(path: str | Path) -> LoadedKeypair:
    keypair_path = Path(path).expanduser()
    data = json.loads(keypair_path.read_text())

    if isinstance(data, list):
        raw = bytes(data)
    elif isinstance(data, dict) and "secretKey" in data:
        raw = bytes(data["secretKey"])
    else:
        raise ProgramError(f"unsupported keypair file format: {keypair_path}")

    if len(raw) == 64:
        keypair = Keypair.from_bytes(raw)
        secret_key = raw
    elif len(raw) == 32:
        keypair = Keypair.from_seed(raw)
        secret_key = bytes(keypair)
    else:
        raise ProgramError(f"expected 32 or 64 keypair bytes, got {len(raw)}")

    return LoadedKeypair(keypair=keypair, secret_key_bytes=secret_key)


def sender_state_pda(sender: Pubkey) -> Pubkey:
    return Pubkey.find_program_address([STATE_SEED, pubkey_bytes(sender)], PROGRAM_ID)[0]


def message_pda(sender: Pubkey, receiver: Pubkey, message_id: int) -> Pubkey:
    return Pubkey.find_program_address(
        [
            MSG_SEED,
            pubkey_bytes(sender),
            pubkey_bytes(receiver),
            struct.pack("<Q", message_id),
        ],
        PROGRAM_ID,
    )[0]


def encode_send_message_args(
    ephemeral_pk: bytes,
    nonce: bytes,
    ciphertext: bytes,
    reply_to: Pubkey | None,
) -> bytes:
    if len(ephemeral_pk) != 32:
        raise ProgramError("ephemeral public key must be 32 bytes")
    if len(nonce) != 24:
        raise ProgramError("nonce must be 24 bytes")
    if len(ciphertext) > MAX_CIPHERTEXT_LEN:
        raise ProgramError(
            f"ciphertext is {len(ciphertext)} bytes; max is {MAX_CIPHERTEXT_LEN}"
        )

    option_reply_to = (
        b"\x00" if reply_to is None else b"\x01" + pubkey_bytes(reply_to)
    )
    return (
        instruction_discriminator("send_message")
        + ephemeral_pk
        + nonce
        + struct.pack("<I", len(ciphertext))
        + ciphertext
        + option_reply_to
    )


def send_message_instruction(
    sender: Pubkey,
    receiver: Pubkey,
    sender_state: Pubkey,
    message: Pubkey,
    ephemeral_pk: bytes,
    nonce: bytes,
    ciphertext: bytes,
    reply_to: Pubkey | None,
) -> Instruction:
    return Instruction(
        PROGRAM_ID,
        encode_send_message_args(ephemeral_pk, nonce, ciphertext, reply_to),
        [
            AccountMeta(sender, True, True),
            AccountMeta(receiver, False, False),
            AccountMeta(sender_state, False, True),
            AccountMeta(message, False, True),
            AccountMeta(SYSTEM_PROGRAM_ID, False, False),
        ],
    )


def delete_message_instruction(signer: Pubkey, message: MessageAccount) -> Instruction:
    return Instruction(
        PROGRAM_ID,
        instruction_discriminator("delete_message"),
        [
            AccountMeta(signer, True, True),
            AccountMeta(message.pubkey, False, True),
            AccountMeta(message.sender, False, True),
        ],
    )


def get_next_message_id(client: Client, sender: Pubkey) -> int:
    data = fetch_account_data(client, sender_state_pda(sender))
    if data is None:
        return 0
    if not data.startswith(SENDER_STATE_DISCRIMINATOR):
        raise ProgramError("sender state account has an unexpected discriminator")
    return struct.unpack_from("<Q", data, 8)[0]


def fetch_account_data(client: Client, pubkey: Pubkey) -> bytes | None:
    response = client.get_account_info(pubkey)
    value = getattr(response, "value", None)
    if isinstance(response, dict):
        value = response.get("result", {}).get("value")
    if value is None:
        return None
    return extract_account_data(value)


def extract_account_data(account) -> bytes:
    if isinstance(account, dict):
        data = account["data"]
        if isinstance(data, list):
            return base64.b64decode(data[0])
        if isinstance(data, str):
            return base64.b64decode(data)
        raise ProgramError("unsupported account data shape")

    data = account.data
    if isinstance(data, bytes):
        return data
    return bytes(data)


def decode_message_account(pubkey: Pubkey, data: bytes) -> MessageAccount:
    if not data.startswith(MESSAGE_DISCRIMINATOR):
        raise ProgramError("not a Message account")

    offset = 8
    message_id = struct.unpack_from("<Q", data, offset)[0]
    offset += 8
    sender = pubkey_from_bytes(data[offset : offset + 32])
    offset += 32
    receiver = pubkey_from_bytes(data[offset : offset + 32])
    offset += 32
    timestamp = struct.unpack_from("<q", data, offset)[0]
    offset += 8

    reply_tag = data[offset]
    offset += 1
    if reply_tag == 0:
        reply_to = None
    elif reply_tag == 1:
        reply_to = pubkey_from_bytes(data[offset : offset + 32])
        offset += 32
    else:
        raise ProgramError(f"invalid reply_to option tag: {reply_tag}")

    ephemeral_pk = data[offset : offset + 32]
    offset += 32
    nonce = data[offset : offset + 24]
    offset += 24
    ciphertext_len = struct.unpack_from("<I", data, offset)[0]
    offset += 4
    ciphertext = data[offset : offset + ciphertext_len]

    if len(ephemeral_pk) != 32 or len(nonce) != 24 or len(ciphertext) != ciphertext_len:
        raise ProgramError("message account data is truncated")
    if ciphertext_len > MAX_CIPHERTEXT_LEN:
        raise ProgramError("message account ciphertext is larger than program max")

    return MessageAccount(
        pubkey=pubkey,
        id=message_id,
        sender=sender,
        receiver=receiver,
        timestamp=timestamp,
        reply_to=reply_to,
        ephemeral_pk=bytes(ephemeral_pk),
        nonce=bytes(nonce),
        ciphertext=bytes(ciphertext),
    )


def fetch_message(client: Client, pubkey: Pubkey) -> MessageAccount:
    data = fetch_account_data(client, pubkey)
    if data is None:
        raise ProgramError(f"message account does not exist: {pubkey}")
    return decode_message_account(pubkey, data)


def fetch_messages(client: Client) -> list[MessageAccount]:
    response = client.get_program_accounts(PROGRAM_ID)
    value = getattr(response, "value", None)
    if isinstance(response, dict):
        value = response.get("result", [])
    if value is None:
        return []

    messages: list[MessageAccount] = []
    for pubkey, data in iter_program_account_data(value):
        if not data.startswith(MESSAGE_DISCRIMINATOR):
            continue
        messages.append(decode_message_account(pubkey, data))
    return messages


def iter_program_account_data(value: Iterable) -> Iterable[tuple[Pubkey, bytes]]:
    for keyed_account in value:
        if isinstance(keyed_account, dict):
            yield Pubkey.from_string(keyed_account["pubkey"]), extract_account_data(
                keyed_account["account"]
            )
            continue

        yield keyed_account.pubkey, extract_account_data(keyed_account.account)


def latest_blockhash(client: Client) -> Hash:
    response = client.get_latest_blockhash()
    if isinstance(response, dict):
        blockhash = response["result"]["value"]["blockhash"]
        return Hash.from_string(blockhash)
    return response.value.blockhash


def send_signed_instruction(client: Client, payer: Keypair, instruction: Instruction) -> str:
    blockhash = latest_blockhash(client)
    message = Message.new_with_blockhash([instruction], payer.pubkey(), blockhash)
    transaction = Transaction([payer], message, blockhash)
    response = client.send_raw_transaction(bytes(transaction))

    if isinstance(response, dict):
        result = response.get("result")
        if result is None:
            raise ProgramError(str(response))
        return str(result)

    return str(response.value)
