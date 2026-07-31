import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import sodium from "libsodium-wrappers";
import { SolanaMessenger } from "../target/types/solana_messenger";
import { assert } from "chai";

const MSG_SEED = Buffer.from("msg");
const STATE_SEED = Buffer.from("state");
const PROFILE_SEED = Buffer.from("profile");

function senderStatePda(programId: PublicKey, sender: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [STATE_SEED, sender.toBuffer()],
    programId
  )[0];
}

function messagePda(
  programId: PublicKey,
  sender: PublicKey,
  receiver: PublicKey,
  id: bigint
): PublicKey {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64LE(id);
  return PublicKey.findProgramAddressSync(
    [MSG_SEED, sender.toBuffer(), receiver.toBuffer(), idBuf],
    programId
  )[0];
}

function profilePda(programId: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [PROFILE_SEED, owner.toBuffer()],
    programId
  )[0];
}

function fakeBytes(len: number, fill: number): number[] {
  return Array.from(Buffer.alloc(len, fill));
}

describe("solana_messenger", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.SolanaMessenger as Program<SolanaMessenger>;
  const programId = program.programId;

  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const stranger = Keypair.generate();

  before(async () => {
    for (const publicKey of [
      provider.wallet.publicKey,
      alice.publicKey,
      bob.publicKey,
      stranger.publicKey,
    ]) {
      const latest = await provider.connection.getLatestBlockhash();
      const sig = await provider.connection.requestAirdrop(
        publicKey,
        2 * LAMPORTS_PER_SOL
      );
      await provider.connection.confirmTransaction(
        { signature: sig, ...latest },
        "confirmed"
      );
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if ((await provider.connection.getBalance(publicKey)) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.isAbove(
        await provider.connection.getBalance(publicKey),
        0,
        `airdrop did not fund ${publicKey.toBase58()}`
      );
    }
  });

  async function send(
    sender: Keypair,
    receiver: PublicKey,
    ciphertext: Buffer,
    replyTo: PublicKey | null = null,
    payload: { ephemeralPk: Uint8Array; nonce: Uint8Array } = {
      ephemeralPk: new Uint8Array(32).fill(0xab),
      nonce: new Uint8Array(24).fill(0xcd),
    }
  ): Promise<{ pda: PublicKey; id: bigint }> {
    const statePda = senderStatePda(programId, sender.publicKey);
    let nextId = 0n;
    const stateAcct = await program.account.senderState.fetchNullable(statePda);
    if (stateAcct) nextId = BigInt(stateAcct.nextId.toString());

    const msgPda = messagePda(programId, sender.publicKey, receiver, nextId);
    await program.methods
      .sendMessage(
        Array.from(payload.ephemeralPk),
        Array.from(payload.nonce),
        Buffer.from(ciphertext),
        replyTo
      )
      .accountsPartial({
        sender: sender.publicKey,
        receiver,
        senderState: statePda,
        message: msgPda,
      })
      .signers([sender])
      .rpc();

    return { pda: msgPda, id: nextId };
  }

  it("registers and updates a browser encryption profile", async () => {
    const profile = profilePda(programId, bob.publicKey);
    const firstKey = fakeBytes(32, 0x11);
    const secondKey = fakeBytes(32, 0x22);

    await program.methods
      .registerProfile(firstKey)
      .accountsPartial({
        owner: bob.publicKey,
        profile,
      })
      .signers([bob])
      .rpc();

    const first = await program.account.profile.fetch(profile);
    assert.ok(first.owner.equals(bob.publicKey));
    assert.deepEqual(first.encryptionPk, firstKey);

    await program.methods
      .registerProfile(secondKey)
      .accountsPartial({
        owner: bob.publicKey,
        profile,
      })
      .signers([bob])
      .rpc();

    const second = await program.account.profile.fetch(profile);
    assert.ok(second.owner.equals(bob.publicKey));
    assert.deepEqual(second.encryptionPk, secondKey);
  });

  it("cannot register a profile PDA belonging to another owner", async () => {
    try {
      await program.methods
        .registerProfile(fakeBytes(32, 0x33))
        .accountsPartial({
          owner: alice.publicKey,
          profile: profilePda(programId, bob.publicKey),
        })
        .signers([alice])
        .rpc();
      assert.fail("expected profile seed validation to fail");
    } catch (err: any) {
      assert.match(err.toString(), /ConstraintSeeds|seeds constraint|2006/);
    }
  });

  it("sends a message and persists fields", async () => {
    const ciphertext = Buffer.from("hello bob");
    const { pda, id } = await send(alice, bob.publicKey, ciphertext);

    const m = await program.account.message.fetch(pda);
    assert.strictEqual(m.id.toString(), id.toString());
    assert.ok(m.sender.equals(alice.publicKey));
    assert.ok(m.receiver.equals(bob.publicKey));
    assert.isNull(m.replyTo);
    assert.deepEqual(Buffer.from(m.ciphertext), ciphertext);
    assert.deepEqual(m.ephemeralPk, fakeBytes(32, 0xab));
    assert.deepEqual(m.nonce, fakeBytes(24, 0xcd));
  });

  it("registers wallets A and B, sends encrypted A to B, and decrypts as B", async () => {
    await sodium.ready;
    const aliceEncryption = sodium.crypto_box_keypair();
    const bobEncryption = sodium.crypto_box_keypair();

    for (const [owner, encryptionPk] of [
      [alice, aliceEncryption.publicKey],
      [bob, bobEncryption.publicKey],
    ] as const) {
      await program.methods
        .registerProfile(Array.from(encryptionPk))
        .accountsPartial({
          owner: owner.publicKey,
          profile: profilePda(programId, owner.publicKey),
        })
        .signers([owner])
        .rpc();
    }

    const bobProfile = await program.account.profile.fetch(
      profilePda(programId, bob.publicKey)
    );
    const ephemeral = sodium.crypto_box_keypair();
    const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
    const plaintext = Buffer.from("private message from wallet A to wallet B");
    const ciphertext = sodium.crypto_box_easy(
      plaintext,
      nonce,
      new Uint8Array(bobProfile.encryptionPk),
      ephemeral.privateKey
    );

    const sent = await send(
      alice,
      bob.publicKey,
      Buffer.from(ciphertext),
      null,
      { ephemeralPk: ephemeral.publicKey, nonce }
    );
    const stored = await program.account.message.fetch(sent.pda);
    const decrypted = sodium.crypto_box_open_easy(
      new Uint8Array(stored.ciphertext),
      new Uint8Array(stored.nonce),
      new Uint8Array(stored.ephemeralPk),
      bobEncryption.privateKey
    );

    assert.ok(stored.sender.equals(alice.publicKey));
    assert.ok(stored.receiver.equals(bob.publicKey));
    assert.strictEqual(Buffer.from(decrypted).toString(), plaintext.toString());
  });

  it("accepts the exact ciphertext limit and increments sender ids", async () => {
    const first = await send(alice, bob.publicKey, Buffer.alloc(512, 0x5a));
    const second = await send(alice, bob.publicKey, Buffer.alloc(0));

    assert.strictEqual(second.id, first.id + 1n);
    const firstAccount = await program.account.message.fetch(first.pda);
    const secondAccount = await program.account.message.fetch(second.pda);
    assert.lengthOf(firstAccount.ciphertext, 512);
    assert.lengthOf(secondAccount.ciphertext, 0);
  });

  it("supports reply_to threading", async () => {
    const parent = await send(alice, bob.publicKey, Buffer.from("parent"));
    const child = await send(
      bob,
      alice.publicKey,
      Buffer.from("re: parent"),
      parent.pda
    );

    const m = await program.account.message.fetch(child.pda);
    assert.ok(m.replyTo!.equals(parent.pda));
  });

  it("rejects ciphertext over 512 bytes", async () => {
    const statePda = senderStatePda(programId, alice.publicKey);
    const before = await program.account.senderState.fetch(statePda);
    const oversized = Buffer.alloc(513, 0x55);
    try {
      await send(alice, bob.publicKey, oversized);
      assert.fail("expected CiphertextTooLong");
    } catch (err: any) {
      assert.match(err.toString(), /CiphertextTooLong|0x1770|6000/);
    }
    const after = await program.account.senderState.fetch(statePda);
    assert.strictEqual(
      after.nextId.toString(),
      before.nextId.toString(),
      "failed sends must not consume a message id"
    );
  });

  it("lets the sender delete their own message", async () => {
    const { pda } = await send(alice, bob.publicKey, Buffer.from("delete me"));
    await program.methods
      .deleteMessage()
      .accountsPartial({
        signer: alice.publicKey,
        message: pda,
        rentDestination: alice.publicKey,
      })
      .signers([alice])
      .rpc();
    const after = await program.account.message.fetchNullable(pda);
    assert.isNull(after);
  });

  it("lets the receiver delete a message addressed to them", async () => {
    const { pda } = await send(alice, bob.publicKey, Buffer.from("for bob"));
    await program.methods
      .deleteMessage()
      .accountsPartial({
        signer: bob.publicKey,
        message: pda,
        rentDestination: alice.publicKey,
      })
      .signers([bob])
      .rpc();
    const after = await program.account.message.fetchNullable(pda);
    assert.isNull(after);
  });

  it("rejects deletion by an unrelated signer", async () => {
    const { pda } = await send(
      alice,
      bob.publicKey,
      Buffer.from("not for stranger")
    );
    try {
      await program.methods
        .deleteMessage()
        .accountsPartial({
          signer: stranger.publicKey,
          message: pda,
          rentDestination: alice.publicKey,
        })
        .signers([stranger])
        .rpc();
      assert.fail("expected Unauthorized");
    } catch (err: any) {
      assert.match(err.toString(), /Unauthorized|0x1771|6001/);
    }
  });

  it("prevents redirecting closed-account rent away from the sender", async () => {
    const { pda } = await send(
      alice,
      bob.publicKey,
      Buffer.from("rent stays with alice")
    );
    try {
      await program.methods
        .deleteMessage()
        .accountsPartial({
          signer: bob.publicKey,
          message: pda,
          rentDestination: stranger.publicKey,
        })
        .signers([bob])
        .rpc();
      assert.fail("expected rent destination constraint to fail");
    } catch (err: any) {
      assert.match(err.toString(), /ConstraintAddress|address constraint|2012/);
    }
    assert.isNotNull(await program.account.message.fetchNullable(pda));
  });
});
