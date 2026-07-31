# Browser client

This is the primary client for Solana Messenger. It connects an injected Solana
wallet, derives an encryption key locally, publishes the public half in a Profile
account, and encrypts or decrypts message bodies in the browser.

The client needs a wallet provider with `signMessage` and `signTransaction`.
Receiving through this client requires the wallet to connect once so its public
encryption key is available to senders.

From the repository root, run only the client with:

```bash
yarn web:dev --port 5173
```

It uses Solana devnet (`https://api.devnet.solana.com`) and the public messenger
program `7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA` by default. To use a
different RPC, pass it in the page URL. For example, append
`?rpc=http%3A%2F%2F127.0.0.1%3A8899` for a local validator.

For the project purpose and public deployment, read the main
[README](../README.md). The private-message design is explained in
[How the system works](../docs/HOW_IT_WORKS.md), and all run and test commands
are in [Setup and deployment](../docs/SETUP.md).
