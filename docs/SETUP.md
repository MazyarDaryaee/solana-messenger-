# Setup and deployment

There are three useful ways to run this project: connect to the existing devnet
program, start a completely local demonstration, or deploy a separate instance.

## Use the devnet deployment

The public development program is deployed at:

```text
7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA
```

It is visible in the
[Solana Explorer](https://explorer.solana.com/address/7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA?cluster=devnet).
Any wallet can call it; the program has no allowlist. Users still need devnet SOL
for transaction fees and account rent.

The browser client defaults to devnet and the program address above. Start it
with:

```bash
yarn install
yarn web:dev --port 5173
```

Then open:

```text
http://127.0.0.1:5173/
```

The connected wallet must support message signing and transaction signing. A
receiver should connect once and publish a Profile before another browser wallet
sends to it.

## Run a local demonstration

Install a Solana CLI with `solana-test-validator`, an Anchor toolchain compatible
with `anchor-lang 0.32.1`, Node.js supported by Vite 8, and Yarn 1.x. A local
Solana keypair is also required. Python 3.10 or newer is only needed for the
optional CLI.

Build the program if the deployment artifacts do not already exist:

```bash
anchor build
```

Install JavaScript dependencies and start the validator, program, and browser
client:

```bash
yarn install
./scripts/dev.sh
```

The local browser URL includes an RPC override:

```text
http://127.0.0.1:5173/?rpc=http%3A%2F%2F127.0.0.1%3A8899
```

The script starts the validator with `--reset`, so its local profiles and
messages are intentionally removed each time it restarts.

To demonstrate a conversation, fund each browser wallet from another terminal:

```bash
solana airdrop 5 <WALLET_ADDRESS> --url http://127.0.0.1:8899
```

Connect the receiver wallet first and approve the message-signing request so its
Profile can be created. Switch to a funded sender wallet, enter the receiver
address, and send. Switching back to the receiver loads and decrypts the message
locally.

## Deploy another instance

The program does not depend on local-validator behavior. It can be deployed to
devnet or mainnet by anyone who has the Solana tools, a deployment keypair, and
enough SOL on the chosen cluster.

The address in this repository belongs to the included program keypair. A person
who does not control that keypair cannot deploy a replacement at the same
address. An independent deployment should generate its own program keypair and
update every occurrence of the program ID:

```bash
rg "7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA"
```

The important locations are the Anchor program's `declare_id!`, `Anchor.toml`,
both clients, and the program-test script. After updating them, rebuild and
deploy with a funded authority. For mainnet, the final command has this form:

```bash
anchor build
solana program deploy target/deploy/solana_messenger.so \
  --program-id target/deploy/solana_messenger-keypair.json \
  --url mainnet-beta \
  --keypair /path/to/deployment-authority.json
```

The browser must then use a mainnet RPC and the newly compiled program ID. There
is no faucet on mainnet: the deployer, profile owners, and senders all pay real
SOL. A security audit is strongly recommended before presenting an instance as
production-ready.

## Verification

Run every available check with:

```bash
npm test
```

That command runs browser tests, Python tests, on-chain integration tests,
TypeScript checking, and a production browser build. Individual checks are also
available:

```bash
npm run test:web
npm run test:python
npm run test:program
npm run typecheck
npm run web:build
```

The program test starts its own local validator. Stop another process using port
`8899`, or select a different port with `RPC_PORT=8896 npm run test:program`.

## Repository guide

- `programs/solana_messenger/src/lib.rs` — on-chain accounts, instructions, and
  authorization.
- `app/src/main.ts` — wallet connection, browser cryptography, and transactions.
- `client/messenger/` — optional local-keypair CLI.
- `tests/solana_messenger.ts` — on-chain behavior and encrypted round trips.
- `app/src/main.test.ts` and `client/tests/` — client behavior and cryptography.

During development, AI-assisted tools were used for parts of implementation and
documentation; responsibility for the final design and verification remains
with the project author.
