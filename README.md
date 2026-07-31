# Solana Messenger

Solana Messenger is a small decentralized messaging system built on Solana. Its
main purpose is to show that two people can exchange private text without a
company owning the message database, deciding who may join, or asking users to
create conventional accounts.

The project is an academic prototype, but it is a working blockchain
application rather than only a design. Its program is publicly deployed on
Solana devnet at
[`7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA`](https://explorer.solana.com/address/7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA?cluster=devnet).

## Why this project was built

### 1. Anyone should be able to send a message

There is no central server that creates users or approves conversations. A
Solana wallet is the user's identity, and the on-chain program has no owner
allowlist. Any wallet can call it and send an encrypted message to a receiver
whose encryption key is available.

This does not mean that using Solana is free. The sender pays the network fee and
the cost of the account that holds the message. It means that access is decided
by the public protocol, not by an application administrator.

### 2. The blockchain is the shared message transport

Messages are stored in accounts owned by the Solana program. The devnet
deployment above can be used by anyone with a compatible client and devnet SOL;
there is no username, password, application database, or centralized signup.

For the browser client, a receiver connects once to publish an encryption public
key on-chain. This is not a registration with a company: it is a wallet-signed
blockchain transaction, and the wallet remains the user's identity.

The source is cluster-independent. Anyone can deploy their own instance to
Solana mainnet, normally under a new program address, then point a client at that
address. A mainnet deployer must fund the deployment and should arrange a
security review first. See [Setup and deployment](docs/SETUP.md) for the exact
distinction between using this devnet instance and deploying another one.

### 3. The record is public, but the content is private

Every Solana observer can find a message account and see its sender, receiver,
timestamp, reply reference, and encrypted bytes. They cannot read the original
text from those bytes.

Encryption happens on the sender's device before a transaction is created. The
receiver's public encryption key can lock the message, but only the matching
private key can unlock it. In the browser, that private encryption key is derived
locally from a signature that only the receiver's wallet can produce. The key
and plaintext are not sent to the program or RPC server.

The full implementation is explained in [How the system works](docs/HOW_IT_WORKS.md),
including what is public, how the keys are derived, and why another wallet cannot
decrypt the ciphertext.

## What happens when a message is sent

1. The sender enters a receiver wallet address and some text.
2. The client reads the receiver's public encryption key from Solana.
3. The client creates a one-time encryption key and encrypts the text locally.
4. The wallet signs a transaction containing the ciphertext and public metadata.
5. The program creates a deterministic message account on Solana.
6. The receiver fetches that account and decrypts it locally with their private
   encryption key.

The program treats the encrypted body as opaque data. Its job is to verify the
sender, enforce the size limit, keep message IDs consistent, and control who may
close a message account.

## Project contents

- `programs/solana_messenger/` contains the Anchor program and the protocol's
  authorization rules.
- `app/` is the primary browser client. It connects a wallet and performs all
  encryption and decryption on the user's device.
- `client/` is an optional Python command-line client for local Solana keypairs.
- `tests/` and the client test directories cover the program, encryption,
  transactions, wallet changes, replies, and deletion permissions.

The two clients use different ways of deriving encryption keys, so their
messages are not mutually decryptable. This is documented in
[How the system works](docs/HOW_IT_WORKS.md#the-python-client).

## Important boundaries

This design hides message bodies, not activity. Wallet addresses, timing,
account creation, ciphertext size, and transaction history remain public.
Closing a message account recovers its remaining rent but cannot erase older
ledger history or copies held by RPC providers. Messages are limited to 496
bytes of UTF-8 text, and the code has not received a production security audit.

For a local demonstration, public-devnet use, mainnet deployment, or test
commands, continue with [Setup and deployment](docs/SETUP.md).
