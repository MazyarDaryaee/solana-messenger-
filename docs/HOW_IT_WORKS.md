# How the system works

The system has one rule that shapes the whole design: Solana is public, so no
plaintext message or private decryption key should be included in a transaction.
The clients handle cryptography; the on-chain program stores and validates the
result.

## What Solana stores

The program uses three account types:

- A **Profile** connects a wallet address to its browser encryption public key.
  Only that wallet can create or update the profile.
- A **SenderState** keeps the next message number for one sender.
- A **Message** stores the sender, receiver, timestamp, optional reply address,
  one-time public key, nonce, and ciphertext.

These are Program Derived Addresses (PDAs), so the same inputs always lead to
the same account address. A message PDA is derived from the sender, receiver, and
sender's next message number. This prevents two successful messages from using
the same identity.

The program exposes three instructions. `register_profile` publishes or updates
a browser encryption public key. `send_message` creates a message account and
rejects ciphertext larger than 512 bytes. `delete_message` lets either participant
close the account, while returning the remaining account rent to the sender who
originally paid it.

## How a browser message stays private

Browser wallets deliberately do not reveal their Solana private keys. The
client therefore asks the connected wallet to sign a fixed, application-specific
message:

```text
solana_messenger:derive_encryption_key:v1:localnet
```

The word `localnet` is a legacy label kept for compatibility; it does not limit
the program to a local validator.

The client combines that signature with the wallet address and fixed message,
then hashes the result with BLAKE2b to produce a 32-byte private encryption key.
Its matching X25519 public key is saved in the wallet's Profile account. The
private key stays in browser memory and is discarded when the page or wallet
session ends.

When Alice writes to Bob, the browser performs these steps:

1. Read Bob's public encryption key from his Profile.
2. Generate a fresh one-time X25519 keypair and a random 24-byte nonce.
3. Encrypt and authenticate the text with NaCl `crypto_box_easy`, using Bob's
   public key and the one-time private key.
4. Discard the one-time private key and submit only its public half, the nonce,
   and the ciphertext.

Bob's browser derives his private encryption key again after his wallet signs
the same fixed message. `crypto_box_open_easy` combines Bob's private key with
the one-time public key stored on-chain. A different wallet derives a different
private key, so authentication fails and no plaintext is returned.

In short, anyone can inspect or copy the message account, but possession of the
receiver wallet is what provides the secret needed to read its body. The program
never receives that secret.

## Public and private information

Public on Solana:

- sender and receiver wallet addresses;
- message account, numeric ID, timestamp, and reply address;
- ciphertext, nonce, one-time public key, and ciphertext length;
- transaction fees, creation time, deletion transaction, and activity patterns.

Kept off-chain by this implementation:

- plaintext message bodies;
- the receiver's private encryption key;
- the sender's one-time private encryption key.

Encryption therefore provides content confidentiality, not anonymity. It also
does not make deletion retroactive: historical ledger data and third-party
copies may remain after an account is closed.

## The Python client

The optional command-line client can read a local Solana keypair file. Instead
of using a wallet signature and Profile account, it converts the receiver's
Ed25519 Solana key to X25519 and uses NaCl `Box` directly.

That approach only works for a real keypair address, not a PDA, and it is not
compatible with the browser scheme. A browser cannot decrypt CLI messages, and
the CLI cannot decrypt browser messages. The two clients demonstrate two valid
key-management approaches, but a production version should standardize one
protocol.

## Limits and trust assumptions

- NaCl adds a 16-byte authentication tag. With the program's 512-byte ciphertext
  limit, the maximum plaintext is 496 bytes.
- A receiver profile must exist before the browser can encrypt to that wallet.
- Updating a profile key does not re-encrypt old messages and may make them
  unreadable.
- The program accepts any byte sequence within the size limit; it cannot prove
  that a client encrypted it correctly.
- A compromised receiver key can expose messages encrypted to that key.
- Reply addresses are informational. The program does not validate a complete
  conversation thread.
- The implementation is suitable for demonstration and study, but it has not
  been audited for production use.

The on-chain source of truth is
[`programs/solana_messenger/src/lib.rs`](../programs/solana_messenger/src/lib.rs).
Operational instructions are in [Setup and deployment](SETUP.md).
