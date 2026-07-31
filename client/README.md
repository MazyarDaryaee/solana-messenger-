# Python command-line client

This optional client sends, reads, and deletes Solana Messenger accounts with a
local Solana keypair file. It is useful for testing the program without a browser.

The CLI converts a receiver's Ed25519 wallet key to X25519 for encryption. This
is different from the browser's Profile-based key, so the two clients cannot
decrypt each other's messages. A receiver must be a real keypair address rather
than a PDA.

## Install

From the repository root:

```bash
cd client
python3 -m venv .venv
.venv/bin/python -m pip install -e .
cd ..
```

Python 3.10 or newer is required. The RPC defaults to
`http://127.0.0.1:8899`; use `--rpc-url` or `SOLANA_RPC_URL` to change it.

## Commands

Send up to 496 bytes:

```bash
client/.venv/bin/messenger \
  --keypair ~/.config/solana/id.json \
  send <RECEIVER_WALLET_PUBKEY> --message "hello"
```

Read the configured wallet's inbox or one known message:

```bash
client/.venv/bin/messenger --keypair <RECEIVER_KEYPAIR> inbox
client/.venv/bin/messenger --keypair <RECEIVER_KEYPAIR> \
  show <MESSAGE_ACCOUNT_PUBKEY>
```

The sender or receiver can close a message account. Remaining rent always goes
back to the original sender:

```bash
client/.venv/bin/messenger --keypair <SENDER_OR_RECEIVER_KEYPAIR> \
  delete <MESSAGE_ACCOUNT_PUBKEY>
```

Run the CLI tests from the repository root with `npm run test:python`.

For the cryptographic difference between clients, read
[How the system works](../docs/HOW_IT_WORKS.md#the-python-client). General setup
and deployment instructions are in [Setup and deployment](../docs/SETUP.md).
