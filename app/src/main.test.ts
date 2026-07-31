import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import sodium from "libsodium-wrappers";
import { Buffer } from "buffer";
import { Keypair, PublicKey } from "@solana/web3.js";

const state = vi.hoisted(() => ({
  accountByKey: new Map<string, { data: Buffer; executable?: boolean }>(),
  balance: 2_000_000_000,
  programAccounts: [] as Array<{
    pubkey: PublicKey;
    account: { data: Buffer };
  }>,
  rpcFailure: null as Error | null,
  simulationError: null as unknown,
  sentRawTransactions: [] as Buffer[],
  signedTransactions: [] as Array<{
    instructions: Array<{ keys: Array<{ pubkey: PublicKey }>; data: Buffer }>;
  }>,
}));

const connection = vi.hoisted(() => ({
  getVersion: vi.fn(async () => {
    if (state.rpcFailure) throw state.rpcFailure;
    return { "solana-core": "test-validator" };
  }),
  getAccountInfo: vi.fn(async (key: PublicKey) => {
    const value = state.accountByKey.get(key.toBase58());
    if (value) return value;
    if (key.toBase58() === "7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA") {
      return { data: Buffer.alloc(0), executable: true };
    }
    return null;
  }),
  getBalance: vi.fn(async () => state.balance),
  getProgramAccounts: vi.fn(async () => state.programAccounts),
  getLatestBlockhash: vi.fn(async () => ({
    blockhash: "11111111111111111111111111111111",
    lastValidBlockHeight: 100,
  })),
  simulateTransaction: vi.fn(async () => ({
    value: {
      err: state.simulationError,
      logs: state.simulationError ? ["Program log: simulated failure"] : [],
    },
  })),
  sendRawTransaction: vi.fn(async (raw: Buffer) => {
    state.sentRawTransactions.push(Buffer.from(raw));
    return `signature-${state.sentRawTransactions.length}`;
  }),
  confirmTransaction: vi.fn(async () => ({ value: { err: null } })),
}));

vi.mock("libsodium-wrappers", () => {
  const sodiumMock = {
    ready: Promise.resolve(),
    crypto_box_MACBYTES: 16,
    crypto_box_NONCEBYTES: 24,
    crypto_generichash: (length: number, message: Uint8Array) => {
      const output = new Uint8Array(length);
      for (let index = 0; index < message.length; index += 1) {
        output[index % length] ^= message[index];
      }
      return output;
    },
    crypto_scalarmult_base: (secret: Uint8Array) =>
      Uint8Array.from(secret, (byte) => byte ^ 0xaa),
    crypto_box_keypair: () => ({
      publicKey: new Uint8Array(32).fill(3),
      privateKey: new Uint8Array(32).fill(5),
    }),
    randombytes_buf: (length: number) => new Uint8Array(length).fill(4),
    crypto_box_easy: (plaintext: Uint8Array) =>
      concat(new Uint8Array(16).fill(9), plaintext),
    crypto_box_open_easy: (ciphertext: Uint8Array) =>
      new Uint8Array(ciphertext).subarray(16),
  };
  return { default: sodiumMock, ...sodiumMock };
});

vi.mock("@solana/web3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@solana/web3.js")>();
  class TestPublicKey extends actual.PublicKey {
    static findProgramAddressSync(seeds: Uint8Array[], programId: PublicKey) {
      const bytes = new Uint8Array(32);
      let cursor = 0;
      for (const source of [...seeds, programId.toBytes()]) {
        for (const byte of source) {
          bytes[cursor % 32] = (bytes[cursor % 32] + byte + cursor) & 0xff;
          cursor += 1;
        }
      }
      return [new TestPublicKey(bytes), 255] as [PublicKey, number];
    }
  }
  return {
    ...actual,
    PublicKey: TestPublicKey,
    TransactionInstruction: class {
      programId: PublicKey;
      keys: unknown[];
      data: Buffer;

      constructor(options: {
        programId: PublicKey;
        keys: unknown[];
        data: Buffer;
      }) {
        this.programId = options.programId;
        this.keys = options.keys;
        this.data = options.data;
      }
    },
    Transaction: class {
      feePayer?: PublicKey;
      recentBlockhash?: string;
      instructions: unknown[] = [];

      add(instruction: unknown) {
        this.instructions.push(instruction);
        return this;
      }

      compileMessage() {
        return {};
      }

      partialSign() {}

      serialize() {
        return Buffer.from("signed-test-transaction");
      }
    },
    Connection: class {
      constructor() {
        return connection;
      }
    },
  };
});

type MockWallet = {
  publicKey?: PublicKey;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  signMessage?: ReturnType<typeof vi.fn>;
  signTransaction?: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  emit: (
    event: "connect" | "disconnect" | "accountChanged",
    value?: unknown
  ) => void;
};

const encryptionMessage = new TextEncoder().encode(
  "solana_messenger:derive_encryption_key:v1:localnet"
);
const programId = new PublicKey("7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA");

function profilePdaFor(owner: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("profile"), owner.toBytes()],
    programId
  )[0];
}

async function walletEncryptionPublicKey(wallet: Keypair) {
  await sodium.ready;
  const signature = new Uint8Array(64).fill(7);
  const secret = sodium.crypto_generichash(
    32,
    concat(encryptionMessage, wallet.publicKey.toBytes(), signature),
    null
  );
  return sodium.crypto_scalarmult_base(secret);
}

async function profileAccount(wallet: Keypair) {
  return {
    data: Buffer.from(
      concat(
        await discriminator("account", "Profile"),
        wallet.publicKey.toBytes(),
        await walletEncryptionPublicKey(wallet)
      )
    ),
  };
}

function mockWallet(
  keypair: Keypair,
  options: { trusted?: boolean } = {}
): MockWallet {
  const trusted = options.trusted ?? true;
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const wallet: MockWallet = {
    publicKey: trusted ? keypair.publicKey : undefined,
    connect: vi.fn(async (connectOptions?: { onlyIfTrusted?: boolean }) => {
      if (connectOptions?.onlyIfTrusted && !trusted) {
        throw new Error("not trusted");
      }
      wallet.publicKey = keypair.publicKey;
      return { publicKey: keypair.publicKey };
    }),
    disconnect: vi.fn(async () => {
      wallet.publicKey = undefined;
    }),
    signMessage: vi.fn(async () => new Uint8Array(64).fill(7)),
    signTransaction: vi.fn(async (transaction) => {
      transaction.partialSign(keypair);
      state.signedTransactions.push(transaction);
      return transaction;
    }),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const callbacks = handlers.get(event) ?? [];
      callbacks.push(handler);
      handlers.set(event, callbacks);
    }),
    emit: (event, value) => {
      for (const handler of handlers.get(event) ?? []) handler(value);
    },
  };
  return wallet;
}

async function loadApp(wallet?: MockWallet) {
  document.body.innerHTML = '<div id="app"></div>';
  if (wallet) {
    Object.defineProperty(window, "solana", {
      configurable: true,
      value: wallet,
    });
  } else {
    delete (window as unknown as { solana?: MockWallet }).solana;
  }
  await import("./main");
  await vi.waitFor(() => {
    const status = document.querySelector("#networkStatus")?.textContent ?? "";
    if (status === "Initialization failed") {
      throw new Error(
        document.querySelector("#activityLog")?.textContent ??
          "Initialization failed without an activity log"
      );
    }
    expect(status).toContain(
      state.rpcFailure ? state.rpcFailure.message : "program ready"
    );
  });
}

function click(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  expect(element, `missing ${selector}`).not.toBeNull();
  element!.click();
}

function setValue(selector: string, value: string, event = "input") {
  const element = document.querySelector<
    HTMLInputElement | HTMLTextAreaElement
  >(selector);
  expect(element, `missing ${selector}`).not.toBeNull();
  element!.value = value;
  element!.dispatchEvent(new Event(event, { bubbles: true }));
}

function concat(...parts: Uint8Array[]) {
  const result = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0)
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function le64(value: bigint, signed = false) {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  if (signed) view.setBigInt64(0, value, true);
  else view.setBigUint64(0, value, true);
  return bytes;
}

function le32(value: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

async function discriminator(namespace: string, name: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${namespace}:${name}`)
  );
  return new Uint8Array(digest).subarray(0, 8);
}

async function encryptedMessageAccount(
  wallet: Keypair,
  sender: PublicKey,
  messagePubkey: PublicKey,
  plaintext: string,
  replyTo: PublicKey | null = null
) {
  await sodium.ready;
  const publicKey = await walletEncryptionPublicKey(wallet);
  const ephemeral = sodium.crypto_box_keypair();
  const nonce = new Uint8Array(sodium.crypto_box_NONCEBYTES).fill(4);
  const ciphertext = sodium.crypto_box_easy(
    new TextEncoder().encode(plaintext),
    nonce,
    publicKey,
    ephemeral.privateKey
  );
  const data = Buffer.from(
    concat(
      await discriminator("account", "Message"),
      le64(9n),
      sender.toBytes(),
      wallet.publicKey.toBytes(),
      le64(1_700_000_000n, true),
      replyTo
        ? concat(new Uint8Array([1]), replyTo.toBytes())
        : new Uint8Array([0]),
      ephemeral.publicKey,
      nonce,
      le32(ciphertext.length),
      ciphertext
    )
  );
  return { pubkey: messagePubkey, account: { data } };
}

beforeEach(() => {
  vi.resetModules();
  state.accountByKey.clear();
  state.balance = 2_000_000_000;
  state.programAccounts = [];
  state.rpcFailure = null;
  state.simulationError = null;
  state.sentRawTransactions = [];
  state.signedTransactions = [];
  connection.getVersion.mockClear();
  connection.getAccountInfo.mockClear();
  connection.getBalance.mockClear();
  connection.getProgramAccounts.mockClear();
  connection.getLatestBlockhash.mockClear();
  connection.simulateTransaction.mockClear();
  connection.sendRawTransaction.mockClear();
  connection.confirmTransaction.mockClear();
});

afterEach(() => {
  document.body.innerHTML = "";
  delete (window as unknown as { solana?: MockWallet }).solana;
});

describe("browser application flows", () => {
  it("renders the disconnected state and supports tabs, logging, and UTF-8 byte limits", async () => {
    await loadApp();

    expect(document.querySelector<HTMLInputElement>("#rpcUrl")?.value).toBe(
      "https://api.devnet.solana.com"
    );
    expect(document.querySelector(".program-strip")?.textContent).toContain(
      "7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA"
    );
    expect(document.querySelector("#airdropButton")).not.toBeInTheDocument();
    expect(document.querySelector("#connectButton")).toBeEnabled();
    expect(document.querySelector("#connectButton")?.textContent).toBe(
      "Wallet Not Found"
    );
    expect(document.querySelector("#sendState")?.textContent).toBe("No wallet");
    expect(document.querySelector("#messageList")?.textContent).toContain(
      "No received messages"
    );

    click("#activityTab");
    expect(document.querySelector("#activityView")).not.toHaveAttribute(
      "hidden"
    );
    expect(document.querySelector("#inboxView")).toHaveAttribute("hidden");
    click("#inboxTab");
    expect(document.querySelector("#inboxView")).not.toHaveAttribute("hidden");

    setValue("#messageInput", "👋".repeat(125));
    expect(document.querySelector("#byteCounter")?.textContent).toBe(
      "500 / 496 bytes"
    );
    expect(document.querySelector("#byteCounter")).toHaveClass("bad-text");

    click("#connectButton");
    await vi.waitFor(() => {
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "No injected Solana wallet found"
      );
    });
    expect(document.querySelector("#networkStatus")?.textContent).toContain(
      "program ready"
    );
  });

  it("connects a trusted wallet, registers its profile, fills self, and disconnects", async () => {
    const keypair = Keypair.generate();
    const wallet = mockWallet(keypair);
    await loadApp(wallet);

    await vi.waitFor(() => {
      expect(document.querySelector("#connectButton")?.textContent).toBe(
        "Disconnect"
      );
      if (state.sentRawTransactions.length !== 1) {
        throw new Error(
          document.querySelector("#activityLog")?.textContent ?? ""
        );
      }
    });
    expect(document.querySelector("#walletAddress")?.textContent).toBe(
      keypair.publicKey.toBase58()
    );
    expect(document.querySelector("#walletBalance")?.textContent).toBe(
      "2.0000 SOL"
    );
    expect(document.querySelector("#nextId")?.textContent).toBe("0");
    expect(wallet.signMessage).toHaveBeenCalledOnce();

    click("#selfButton");
    expect(
      document.querySelector<HTMLInputElement>("#receiverInput")?.value
    ).toBe(keypair.publicKey.toBase58());

    click("#connectButton");
    await vi.waitFor(() => {
      expect(wallet.disconnect).toHaveBeenCalledOnce();
      expect(document.querySelector("#walletAddress")?.textContent).toBe("-");
      expect(document.querySelector("#walletBalance")?.textContent).toBe("-");
      expect(document.querySelector("#nextId")?.textContent).toBe("-");
      expect(
        document.querySelector<HTMLInputElement>("#receiverInput")?.value
      ).toBe("");
      expect(document.querySelector("#messageList")?.textContent).toContain(
        "No received messages"
      );
    });
  });

  it("connects on demand when the wallet is not already trusted", async () => {
    const wallet = mockWallet(Keypair.generate(), { trusted: false });
    await loadApp(wallet);
    expect(document.querySelector("#connectButton")?.textContent).toBe(
      "Connect Wallet"
    );

    click("#connectButton");
    await vi.waitFor(() => {
      expect(document.querySelector("#connectButton")?.textContent).toBe(
        "Disconnect"
      );
    });
    expect(wallet.connect).toHaveBeenCalledWith();
    expect(wallet.signMessage).toHaveBeenCalledOnce();
  });

  it("encrypts and submits a self-addressed message", async () => {
    const keypair = Keypair.generate();
    const wallet = mockWallet(keypair);
    await loadApp(wallet);
    await vi.waitFor(() => expect(state.sentRawTransactions).toHaveLength(1));

    click("#selfButton");
    setValue("#messageInput", "private hello");
    click("#sendButton");

    await vi.waitFor(() => {
      expect(state.sentRawTransactions).toHaveLength(2);
      expect(document.querySelector("#activityLog")?.textContent).toContain(
        "Sent signature-2"
      );
    });
    expect(
      document.querySelector<HTMLTextAreaElement>("#messageInput")?.value
    ).toBe("");
    expect(connection.simulateTransaction).toHaveBeenCalledTimes(2);
  });

  it("shows actionable send errors for low balance and missing receiver profile", async () => {
    const wallet = mockWallet(Keypair.generate());
    await loadApp(wallet);
    await vi.waitFor(() => expect(state.sentRawTransactions).toHaveLength(1));
    const receiver = Keypair.generate().publicKey;
    setValue("#receiverInput", receiver.toBase58());
    setValue("#messageInput", "hello");

    state.balance = 0;
    click("#sendButton");
    await vi.waitFor(() => {
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "insufficient SOL"
      );
    });
    expect(document.querySelector("#networkStatus")?.textContent).toContain(
      "program ready"
    );

    state.balance = 2_000_000_000;
    click("#sendButton");
    await vi.waitFor(() => {
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "has no browser decryption profile"
      );
    });
  });

  it("stops submission when transaction simulation fails and restores controls", async () => {
    const wallet = mockWallet(Keypair.generate());
    await loadApp(wallet);
    await vi.waitFor(() => expect(state.sentRawTransactions).toHaveLength(1));
    click("#selfButton");
    setValue("#messageInput", "will fail simulation");
    state.simulationError = { InstructionError: [0, "Custom"] };
    click("#sendButton");

    await vi.waitFor(() => {
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "Transaction simulation failed"
      );
    });
    expect(state.sentRawTransactions).toHaveLength(1);
    expect(document.querySelector("#sendButton")).toBeEnabled();
    expect(document.querySelector("#networkStatus")?.textContent).toContain(
      "program ready"
    );
  });

  it("validates compose input before enabling send", async () => {
    const wallet = mockWallet(Keypair.generate());
    await loadApp(wallet);
    await vi.waitFor(() => expect(state.sentRawTransactions).toHaveLength(1));

    expect(document.querySelector("#sendButton")).toBeDisabled();
    setValue("#receiverInput", "not a public key");
    setValue("#messageInput", "hello");
    expect(document.querySelector("#receiverInput")).toHaveAttribute(
      "aria-invalid",
      "true"
    );
    expect(document.querySelector("#sendButton")).toBeDisabled();

    setValue("#receiverInput", Keypair.generate().publicKey.toBase58());
    expect(document.querySelector("#sendButton")).toBeEnabled();
    setValue("#messageInput", "👋".repeat(125));
    expect(document.querySelector("#sendButton")).toBeDisabled();
    expect(document.querySelector("#byteCounter")).toHaveClass("bad-text");
  });

  it("does not submit another profile transaction when the registered key matches", async () => {
    const keypair = Keypair.generate();
    state.accountByKey.set(
      profilePdaFor(keypair.publicKey).toBase58(),
      await profileAccount(keypair)
    );
    await loadApp(mockWallet(keypair));

    await vi.waitFor(() => {
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "Wallet ready"
      );
    });
    expect(state.sentRawTransactions).toHaveLength(0);
  });

  it("keeps the wallet connected when message signing is rejected", async () => {
    const keypair = Keypair.generate();
    const wallet = mockWallet(keypair);
    wallet.signMessage = vi.fn(async () => {
      throw new Error("User rejected message signing");
    });
    await loadApp(wallet);

    expect(document.querySelector("#walletAddress")?.textContent).toBe(
      keypair.publicKey.toBase58()
    );
    expect(document.querySelector("#composeFeedback")?.textContent).toContain(
      "User rejected message signing"
    );
    expect(document.querySelector("#networkStatus")?.textContent).toContain(
      "program ready"
    );
  });

  it("sends from wallet A, switches to wallet B, and decrypts B's inbox", async () => {
    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const wallet = mockWallet(alice);
    state.accountByKey.set(
      profilePdaFor(bob.publicKey).toBase58(),
      await profileAccount(bob)
    );
    await loadApp(wallet);
    await vi.waitFor(() => expect(state.sentRawTransactions).toHaveLength(1));

    setValue("#receiverInput", bob.publicKey.toBase58());
    setValue("#messageInput", "hello from wallet A");
    click("#sendButton");
    await vi.waitFor(() => expect(state.sentRawTransactions).toHaveLength(2));

    const sendTransaction =
      state.signedTransactions[state.signedTransactions.length - 1];
    const sendInstruction = sendTransaction.instructions[0];
    const instructionData = new Uint8Array(sendInstruction.data);
    const ciphertextLength = new DataView(
      instructionData.buffer,
      instructionData.byteOffset + 64,
      4
    ).getUint32(0, true);
    const messagePubkey = Keypair.generate().publicKey;
    const messageData = Buffer.from(
      concat(
        await discriminator("account", "Message"),
        le64(0n),
        alice.publicKey.toBytes(),
        bob.publicKey.toBytes(),
        le64(1_700_000_001n, true),
        new Uint8Array([0]),
        instructionData.subarray(8, 40),
        instructionData.subarray(40, 64),
        le32(ciphertextLength),
        instructionData.subarray(68, 68 + ciphertextLength)
      )
    );
    const messageAccount = {
      pubkey: messagePubkey,
      account: { data: messageData },
    };
    state.programAccounts = [messageAccount];
    state.accountByKey.set(messagePubkey.toBase58(), messageAccount.account);

    wallet.publicKey = bob.publicKey;
    wallet.emit("accountChanged", bob.publicKey);
    await vi.waitFor(() => {
      expect(document.querySelector("#walletAddress")?.textContent).toBe(
        bob.publicKey.toBase58()
      );
      expect(document.querySelector("#inboxCount")?.textContent).toBe(
        "1 message"
      );
      expect(document.querySelector(".message-body")?.textContent).toBe(
        "hello from wallet A"
      );
    });
    expect(wallet.signMessage).toHaveBeenCalledTimes(2);
  });

  it("detects a wallet change when focus returns even without an accountChanged event", async () => {
    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const wallet = mockWallet(alice);
    await loadApp(wallet);

    wallet.publicKey = bob.publicKey;
    window.dispatchEvent(new Event("focus"));

    await vi.waitFor(() => {
      expect(document.querySelector("#walletAddress")?.textContent).toBe(
        bob.publicKey.toBase58()
      );
    });
    expect(wallet.signMessage).toHaveBeenCalledTimes(2);
  });

  it("automatically detects a silent wallet switch", async () => {
    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const wallet = mockWallet(alice);
    await loadApp(wallet);

    wallet.publicKey = bob.publicKey;

    await vi.waitFor(
      () => {
        expect(document.querySelector("#walletAddress")?.textContent).toBe(
          bob.publicKey.toBase58()
        );
      },
      { timeout: 1_500 }
    );
    expect(wallet.signMessage).toHaveBeenCalledTimes(2);
  });

  it("reconnects when accountChanged omits a newly selected account", async () => {
    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const wallet = mockWallet(alice);
    await loadApp(wallet);
    wallet.connect.mockImplementationOnce(async () => {
      wallet.publicKey = bob.publicKey;
      return { publicKey: bob.publicKey };
    });

    wallet.emit("accountChanged", null);

    expect(document.querySelector("#walletAddress")?.textContent).toBe("-");
    expect(document.querySelector("#selfButton")).toBeDisabled();
    expect(document.querySelector("#sendButton")).toBeDisabled();
    await vi.waitFor(() => {
      expect(document.querySelector("#walletAddress")?.textContent).toBe(
        bob.publicKey.toBase58()
      );
    });
    expect(wallet.connect).toHaveBeenCalledTimes(2);
    expect(wallet.signMessage).toHaveBeenCalledTimes(2);
  });

  it("uses the provider's current wallet when Self is clicked after a silent switch", async () => {
    const alice = Keypair.generate();
    const bob = Keypair.generate();
    const wallet = mockWallet(alice);
    await loadApp(wallet);

    wallet.publicKey = bob.publicKey;
    click("#selfButton");

    await vi.waitFor(() => {
      expect(document.querySelector("#walletAddress")?.textContent).toBe(
        bob.publicKey.toBase58()
      );
      expect(
        document.querySelector<HTMLInputElement>("#receiverInput")?.value
      ).toBe(bob.publicKey.toBase58());
    });
    expect(wallet.signMessage).toHaveBeenCalledTimes(2);
  });

  it("decrypts inbox messages and opens and closes their modal", async () => {
    const keypair = Keypair.generate();
    const wallet = mockWallet(keypair);
    const messagePubkey = Keypair.generate().publicKey;
    const encoded = await encryptedMessageAccount(
      keypair,
      Keypair.generate().publicKey,
      messagePubkey,
      "full secret message"
    );
    state.programAccounts = [encoded];
    state.accountByKey.set(messagePubkey.toBase58(), encoded.account);

    await loadApp(wallet);
    await vi.waitFor(() => {
      expect(document.querySelector("#inboxCount")?.textContent).toBe(
        "1 message"
      );
      expect(document.querySelector(".message-body")?.textContent).toBe(
        "full secret message"
      );
    });

    click(".message-row");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(document.querySelector(".modal-body")?.textContent).toBe(
        "full secret message"
      );
    });
    click(".modal-close");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("replies to and deletes an inbox message through the modal", async () => {
    const receiver = Keypair.generate();
    const senderWallet = Keypair.generate();
    const sender = senderWallet.publicKey;
    const wallet = mockWallet(receiver);
    const messagePubkey = Keypair.generate().publicKey;
    const encoded = await encryptedMessageAccount(
      receiver,
      sender,
      messagePubkey,
      "original message"
    );
    state.programAccounts = [encoded];
    state.accountByKey.set(messagePubkey.toBase58(), encoded.account);
    state.accountByKey.set(
      profilePdaFor(sender).toBase58(),
      await profileAccount(senderWallet)
    );
    await loadApp(wallet);
    await vi.waitFor(() => {
      expect(document.querySelector("#inboxCount")?.textContent).toBe(
        "1 message"
      );
    });

    click(".message-row");
    await vi.waitFor(() =>
      expect(document.querySelector(".modal-reply")).not.toBeNull()
    );
    click(".modal-reply");
    expect(document.querySelector("#replyBanner")).not.toHaveAttribute(
      "hidden"
    );
    expect(
      document.querySelector<HTMLInputElement>("#receiverInput")?.value
    ).toBe(sender.toBase58());
    setValue("#messageInput", "reply body");
    click("#sendButton");
    await vi.waitFor(() => {
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "Message sent"
      );
    });
    const replyTransaction =
      state.signedTransactions[state.signedTransactions.length - 1];
    const replyData = new Uint8Array(replyTransaction.instructions[0].data);
    const replyCiphertextLength = new DataView(
      replyData.buffer,
      replyData.byteOffset + 64,
      4
    ).getUint32(0, true);
    expect(replyData[68 + replyCiphertextLength]).toBe(1);
    expect(
      new PublicKey(
        replyData.subarray(
          69 + replyCiphertextLength,
          101 + replyCiphertextLength
        )
      ).toBase58()
    ).toBe(messagePubkey.toBase58());

    click(".message-row");
    await vi.waitFor(() =>
      expect(document.querySelector(".modal-delete")).not.toBeNull()
    );
    click(".modal-delete");
    expect(document.querySelector(".modal-delete")?.textContent).toBe(
      "Confirm delete"
    );
    click(".modal-delete");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.querySelector("#composeFeedback")?.textContent).toContain(
        "Message deleted"
      );
    });
  });

  it("surfaces RPC failures without enabling unavailable controls", async () => {
    state.rpcFailure = new Error("validator offline");
    await loadApp();
    expect(document.querySelector("#networkStatus")?.textContent).toBe(
      "validator offline"
    );
    expect(document.querySelector("#networkStatus")).toHaveClass("bad");
    expect(document.querySelector("#sendButton")).toBeDisabled();
  });
});
