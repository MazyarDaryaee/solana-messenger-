import { Buffer } from "buffer";
import sodium from "libsodium-wrappers";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import "./styles.css";

declare global {
  interface Window {
    Buffer: typeof Buffer;
    solana?: SolanaWalletProvider;
    phantom?: { solana?: SolanaWalletProvider };
    __solanaMessengerWalletWatch?: number;
  }
}

type SolanaWalletProvider = {
  isPhantom?: boolean;
  publicKey?: PublicKey;
  connect: (options?: {
    onlyIfTrusted?: boolean;
  }) => Promise<{ publicKey: PublicKey }>;
  disconnect?: () => Promise<void>;
  signTransaction?: (transaction: Transaction) => Promise<Transaction>;
  signAndSendTransaction?: (
    transaction: Transaction
  ) => Promise<{ signature: string }>;
  signMessage?: (
    message: Uint8Array,
    display?: "utf8" | "hex"
  ) => Promise<Uint8Array | { signature: Uint8Array }>;
  on?: (
    event: "connect" | "disconnect" | "accountChanged",
    handler: (...args: unknown[]) => void
  ) => void;
};

type MessageAccount = {
  pubkey: PublicKey;
  id: bigint;
  sender: PublicKey;
  receiver: PublicKey;
  timestamp: bigint;
  replyTo: PublicKey | null;
  ephemeralPk: Uint8Array;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
};

window.Buffer = Buffer;

const PROGRAM_ID = new PublicKey(
  "7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA"
);
const MAX_CIPHERTEXT_LEN = 512;
const MIN_SEND_BALANCE_LAMPORTS = 20_000_000;
const STATE_SEED = new TextEncoder().encode("state");
const MSG_SEED = new TextEncoder().encode("msg");
const PROFILE_SEED = new TextEncoder().encode("profile");
const DEVNET_RPC_URL = "https://api.devnet.solana.com";
const DEFAULT_RPC_URL =
  new URLSearchParams(window.location.search).get("rpc")?.trim() ||
  DEVNET_RPC_URL;
const WALLET_ENCRYPTION_MESSAGE = new TextEncoder().encode(
  "solana_messenger:derive_encryption_key:v1:localnet"
);

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) {
  throw new Error("missing app root");
}

app.innerHTML = `
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true"></div>
      <div>
        <h1>Solana Messenger</h1>
        <p>Permissionless encrypted messaging on Solana</p>
      </div>
    </div>
    <div class="top-actions">
      <button id="connectButton" type="button">Connect Wallet</button>
    </div>
  </header>

  <main class="workspace">
    <section class="panel compose-panel">
      <div class="panel-heading">
        <h2>Compose</h2>
        <span id="sendState" class="pill muted">Not connected</span>
      </div>

      <div class="wallet-strip">
        <div>
          <span class="label">Connected wallet</span>
          <strong id="walletAddress">-</strong>
        </div>
        <div>
          <span class="label">Balance</span>
          <strong id="walletBalance">-</strong>
        </div>
      </div>

      <label class="field">
        <span>Receiver public key</span>
        <div class="inline-field">
          <input id="receiverInput" placeholder="Receiver wallet pubkey" spellcheck="false" />
          <button id="selfButton" class="secondary compact" type="button" disabled>Self</button>
        </div>
        <small id="receiverHint" class="field-hint">Enter a wallet that has connected to this app at least once.</small>
      </label>

      <div id="replyBanner" class="reply-banner" hidden>
        <span>Replying to <strong id="replyTarget"></strong></span>
        <button id="cancelReplyButton" class="secondary compact" type="button">Cancel</button>
      </div>

      <label class="field">
        <span>Message</span>
        <textarea id="messageInput" rows="8" placeholder="Write the message to encrypt"></textarea>
      </label>

      <div class="compose-footer">
        <span id="byteCounter">0 / 496 bytes</span>
        <button id="sendButton" type="button" disabled>Encrypt And Send</button>
      </div>
      <div id="composeFeedback" class="action-feedback muted" role="status" aria-live="polite">Connect a wallet to send encrypted messages.</div>
    </section>

    <section class="panel side-panel">
      <div class="tabbar" role="tablist" aria-label="Messenger views">
        <button id="inboxTab" class="tab-button active" type="button" role="tab" aria-selected="true" aria-controls="inboxView">Inbox</button>
        <button id="activityTab" class="tab-button" type="button" role="tab" aria-selected="false" aria-controls="activityView">Activity</button>
      </div>

      <div id="inboxView" class="tab-view active" role="tabpanel" aria-labelledby="inboxTab">
        <div class="panel-heading">
          <h2>Inbox</h2>
          <span id="inboxCount" class="pill">0 messages</span>
        </div>

        <div id="messageList" class="message-list"></div>
      </div>

      <div id="activityView" class="tab-view" role="tabpanel" aria-labelledby="activityTab" hidden>
        <div class="panel-heading">
          <h2>Activity</h2>
          <button id="clearLogButton" class="secondary compact" type="button">Clear</button>
        </div>

        <div class="network-tools">
          <div>
            <span class="label">Network</span>
            <strong id="networkStatus">Solana RPC idle</strong>
          </div>
          <button id="refreshButton" class="secondary compact" type="button" title="Refresh network state">Refresh</button>
          <label class="field rpc-field">
            <span>RPC</span>
            <input id="rpcUrl" value="${DEFAULT_RPC_URL}" spellcheck="false" />
          </label>
          <div class="program-strip">
            <div>
              <span class="label">Program</span>
              <strong>${PROGRAM_ID.toBase58()}</strong>
            </div>
            <div>
              <span class="label">Next sender id</span>
              <strong id="nextId">-</strong>
            </div>
          </div>
        </div>

        <pre id="activityLog"></pre>
      </div>
    </section>
  </main>
`;

const rpcUrlInput = byId<HTMLInputElement>("rpcUrl");
const networkStatus = byId<HTMLParagraphElement>("networkStatus");
const refreshButton = byId<HTMLButtonElement>("refreshButton");
const connectButton = byId<HTMLButtonElement>("connectButton");
const walletAddress = byId<HTMLElement>("walletAddress");
const walletBalance = byId<HTMLElement>("walletBalance");
const receiverInput = byId<HTMLInputElement>("receiverInput");
const receiverHint = byId<HTMLElement>("receiverHint");
const selfButton = byId<HTMLButtonElement>("selfButton");
const replyBanner = byId<HTMLDivElement>("replyBanner");
const replyTarget = byId<HTMLElement>("replyTarget");
const cancelReplyButton = byId<HTMLButtonElement>("cancelReplyButton");
const messageInput = byId<HTMLTextAreaElement>("messageInput");
const byteCounter = byId<HTMLElement>("byteCounter");
const sendButton = byId<HTMLButtonElement>("sendButton");
const composeFeedback = byId<HTMLDivElement>("composeFeedback");
const sendState = byId<HTMLElement>("sendState");
const inboxCount = byId<HTMLElement>("inboxCount");
const nextIdElement = byId<HTMLElement>("nextId");
const messageList = byId<HTMLDivElement>("messageList");
const activityLog = byId<HTMLPreElement>("activityLog");
const clearLogButton = byId<HTMLButtonElement>("clearLogButton");
const inboxTab = byId<HTMLButtonElement>("inboxTab");
const activityTab = byId<HTMLButtonElement>("activityTab");
const inboxView = byId<HTMLDivElement>("inboxView");
const activityView = byId<HTMLDivElement>("activityView");

let connection = new Connection(DEFAULT_RPC_URL, "confirmed");
let walletProvider: SolanaWalletProvider | null = null;
let connectedPublicKey: PublicKey | null = null;
let walletEncryptionSecretKey: Uint8Array | null = null;
let walletEncryptionPublicKey: Uint8Array | null = null;
let walletProfileRegistered = false;
let messageDiscriminator: Uint8Array;
let senderStateDiscriminator: Uint8Array;
let profileDiscriminator: Uint8Array;
let sendDiscriminator: Uint8Array;
let registerProfileDiscriminator: Uint8Array;
let deleteDiscriminator: Uint8Array;
let modalOpen = false;
let modalReturnFocus: HTMLElement | null = null;
let replyToAccount: PublicKey | null = null;
let controlsBusy = false;
let walletSession = 0;
let walletPreparation: Promise<void> | null = null;
let walletReconnectInProgress = false;

init().catch((error) => {
  logError(error);
});

async function init() {
  await sodium.ready;
  [
    messageDiscriminator,
    senderStateDiscriminator,
    profileDiscriminator,
    sendDiscriminator,
    registerProfileDiscriminator,
    deleteDiscriminator,
  ] = await Promise.all([
    accountDiscriminator("Message"),
    accountDiscriminator("SenderState"),
    accountDiscriminator("Profile"),
    instructionDiscriminator("send_message"),
    instructionDiscriminator("register_profile"),
    instructionDiscriminator("delete_message"),
  ]);

  walletProvider = findWalletProvider();
  bindEvents();
  await tryTrustedConnect();
  await refresh();
}

function bindEvents() {
  rpcUrlInput.addEventListener("change", () => {
    connection = new Connection(rpcUrlInput.value.trim(), "confirmed");
    walletProfileRegistered = false;
    refresh().catch(logError);
  });

  connectButton.addEventListener("click", () =>
    handleConnectButton().catch(showActionError)
  );
  inboxTab.addEventListener("click", () => setActiveTab("inbox"));
  activityTab.addEventListener("click", () => setActiveTab("activity"));

  refreshButton.addEventListener("click", () => refresh().catch(logError));
  selfButton.addEventListener("click", () => {
    try {
      fillReceiverWithCurrentWallet()?.catch(showActionError);
    } catch (error) {
      showActionError(error);
    }
  });
  receiverInput.addEventListener("input", updateComposeUi);
  messageInput.addEventListener("input", updateComposeUi);
  cancelReplyButton.addEventListener("click", clearReply);
  sendButton.addEventListener("click", () =>
    sendMessage().catch(showActionError)
  );
  clearLogButton.addEventListener("click", () => {
    activityLog.textContent = "";
  });

  messageList.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    const row = target?.closest?.<HTMLElement>(".message-row");
    if (!row) return;
    const pubkeyBase58 = row.dataset.messagePubkey;
    if (!pubkeyBase58) return;

    // Ignore clicks intended for selectable text.
    const selection = window.getSelection?.();
    if (selection && selection.type === "Range") return;

    showMessageModal(pubkeyBase58).catch(logError);
  });

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!modalOpen) return;
    closeModal();
  });

  walletProvider?.on?.("connect", (publicKey) => {
    syncWalletAccount(publicKey, "Connected").catch(showActionError);
  });
  walletProvider?.on?.("accountChanged", (publicKey) => {
    if (publicKey) {
      syncWalletAccount(publicKey, "Switched wallet").catch(showActionError);
    } else {
      reconnectChangedWallet().catch(showActionError);
    }
  });
  walletProvider?.on?.("disconnect", () => {
    clearConnectedWallet("Disconnected");
  });

  // Some injected wallets do not reliably emit accountChanged. Reconcile the
  // provider whenever focus returns to the app after an extension popup closes.
  window.addEventListener("focus", () => {
    syncWalletAccount(undefined, "Switched wallet").catch(showActionError);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      syncWalletAccount(undefined, "Switched wallet").catch(showActionError);
    }
  });

  if (window.__solanaMessengerWalletWatch !== undefined) {
    window.clearInterval(window.__solanaMessengerWalletWatch);
  }
  window.__solanaMessengerWalletWatch = window.setInterval(() => {
    reconcileWalletProviderAccount().catch(showActionError);
  }, 500);
}

function setActiveTab(tab: "inbox" | "activity") {
  const activityActive = tab === "activity";
  inboxTab.classList.toggle("active", !activityActive);
  activityTab.classList.toggle("active", activityActive);
  inboxTab.setAttribute("aria-selected", String(!activityActive));
  activityTab.setAttribute("aria-selected", String(activityActive));
  inboxView.hidden = activityActive;
  activityView.hidden = !activityActive;
  inboxView.classList.toggle("active", !activityActive);
  activityView.classList.toggle("active", activityActive);
}

async function handleConnectButton() {
  if (connectedPublicKey) {
    await walletProvider?.disconnect?.();
    clearConnectedWallet("Disconnected");
    return;
  }

  await connectWallet();
  await refresh();
}

async function tryTrustedConnect() {
  if (!walletProvider) {
    updateWalletUi();
    return;
  }

  let trustedPublicKey: PublicKey | null = null;
  try {
    const response = await walletProvider.connect({ onlyIfTrusted: true });
    trustedPublicKey = response.publicKey;
  } catch {
    trustedPublicKey = walletProvider.publicKey ?? null;
  }
  if (trustedPublicKey) {
    await activateWallet(trustedPublicKey, "Connected");
  } else {
    clearConnectedWallet();
  }
}

async function connectWallet() {
  if (!walletProvider) {
    throw new Error("No injected Solana wallet found");
  }
  const response = await walletProvider.connect();
  await activateWallet(response.publicKey, "Connected");
}

async function syncWalletAccount(publicKeyLike: unknown, logPrefix: string) {
  // Prefer the event payload, but use the current provider key as a fallback:
  // a few wallet implementations emit accountChanged without an argument.
  const key = publicKeyLike ?? walletProvider?.publicKey;
  if (key) {
    await activateWallet(key, logPrefix);
  } else if (connectedPublicKey) {
    clearConnectedWallet("Wallet account removed");
  }
}

async function reconnectChangedWallet() {
  if (!walletProvider || walletReconnectInProgress) return;

  walletReconnectInProgress = true;
  clearConnectedWallet("Wallet account changed");
  setComposeFeedback(
    "Approve the new wallet account connection to continue.",
    "muted"
  );
  try {
    const response = await walletProvider.connect();
    await activateWallet(response.publicKey, "Switched wallet");
  } finally {
    walletReconnectInProgress = false;
    updateWalletUi();
  }
}

async function reconcileWalletProviderAccount() {
  if (walletReconnectInProgress) return;
  const providerPublicKey = walletProvider?.publicKey;
  if (!providerPublicKey) return;

  const latestPublicKey = toPublicKey(providerPublicKey);
  if (!connectedPublicKey?.equals(latestPublicKey)) {
    await activateWallet(latestPublicKey, "Switched wallet");
  }
}

function fillReceiverWithCurrentWallet(): Promise<void> | undefined {
  // Read the provider again at click time. This catches account switches from
  // extensions that did not fire accountChanged while their popup was open.
  const providerPublicKey = walletProvider?.publicKey;
  if (
    providerPublicKey &&
    !connectedPublicKey?.equals(toPublicKey(providerPublicKey))
  ) {
    return syncWalletAccount(providerPublicKey, "Switched wallet").then(() => {
      if (!connectedPublicKey) {
        throw new Error("Connect a wallet first");
      }
      receiverInput.value = connectedPublicKey.toBase58();
      updateComposeUi();
    });
  }
  if (!connectedPublicKey) {
    throw new Error("Connect a wallet first");
  }
  receiverInput.value = connectedPublicKey.toBase58();
  updateComposeUi();
}

async function activateWallet(publicKeyLike: unknown, logPrefix: string) {
  const nextPublicKey = toPublicKey(publicKeyLike);
  const changed = !connectedPublicKey?.equals(nextPublicKey);
  if (changed) {
    walletSession += 1;
    connectedPublicKey = nextPublicKey;
    walletEncryptionSecretKey = null;
    walletEncryptionPublicKey = null;
    walletProfileRegistered = false;
    walletPreparation = null;
    closeModal();
    clearReply();
    renderMessages([]);
    walletBalance.textContent = "-";
    nextIdElement.textContent = "-";
    clearComposeFeedback();
    log(`${logPrefix} ${shortKey(nextPublicKey)}`);
  }
  updateWalletUi();

  if (!walletPreparation) {
    const session = walletSession;
    walletPreparation = (async () => {
      try {
        await prepareWalletAccess(session);
      } catch (error) {
        if (session === walletSession) showActionError(error);
      }
      if (session !== walletSession) return;
      await refresh();
    })().finally(() => {
      if (session === walletSession) walletPreparation = null;
    });
  }
  await walletPreparation;
}

function clearConnectedWallet(message?: string) {
  walletSession += 1;
  connectedPublicKey = null;
  walletEncryptionSecretKey = null;
  walletEncryptionPublicKey = null;
  walletProfileRegistered = false;
  walletPreparation = null;
  walletBalance.textContent = "-";
  nextIdElement.textContent = "-";
  receiverInput.value = "";
  messageInput.value = "";
  closeModal();
  clearReply();
  renderMessages([]);
  updateWalletUi();
  setComposeFeedback(
    walletProvider
      ? "Connect a wallet to send encrypted messages."
      : "Open this URL in a browser with Phantom or another Solana wallet extension.",
    "muted"
  );
  if (message) log(message);
}

function toPublicKey(value: unknown) {
  if (value instanceof PublicKey) return value;
  if (
    typeof value === "object" &&
    value !== null &&
    "toBase58" in value &&
    typeof value.toBase58 === "function"
  ) {
    return new PublicKey(value.toBase58());
  }
  return new PublicKey(String(value));
}

async function refresh() {
  setStatus("Checking Solana RPC", "muted");
  updateComposeUi();
  updateWalletUi();

  try {
    const version = await connection.getVersion();
    const programAccount = await connection.getAccountInfo(PROGRAM_ID);
    const programState = programAccount?.executable
      ? "program ready"
      : "program missing";
    setStatus(
      `RPC ${version["solana-core"]} - ${programState}`,
      programAccount ? "ok" : "bad"
    );
  } catch (error) {
    setStatus("RPC unavailable", "bad");
    throw error;
  }

  await refreshWalletData();
  await registerCurrentProfileIfNeeded();
  await refreshInbox();
}

async function refreshWalletData() {
  if (!connectedPublicKey) {
    walletBalance.textContent = "-";
    nextIdElement.textContent = "-";
    return;
  }

  const [balance, nextId] = await Promise.all([
    connection.getBalance(connectedPublicKey),
    getNextMessageId(connectedPublicKey),
  ]);
  walletBalance.textContent = `${(balance / 1_000_000_000).toFixed(4)} SOL`;
  nextIdElement.textContent = nextId.toString();
}

async function sendMessage() {
  if (!connectedPublicKey || !walletProvider) {
    throw new Error("Connect a wallet first");
  }
  if (!walletProvider.signTransaction) {
    throw new Error("Wallet must support signTransaction for RPC submission");
  }

  const validation = getComposeValidation();
  if (!validation.valid || !validation.receiver) {
    throw new Error(validation.message ?? "Complete the message form first");
  }
  const receiver = validation.receiver;
  const plaintext = new TextEncoder().encode(messageInput.value);
  const payerBalance = await connection.getBalance(connectedPublicKey);
  if (payerBalance < MIN_SEND_BALANCE_LAMPORTS) {
    throw new Error(
      "Connected wallet has insufficient SOL on the selected cluster. Fund it, then send again."
    );
  }

  const receiverEncryptionKey = await getReceiverEncryptionKey(receiver);
  const encrypted = encryptForReceiver(receiverEncryptionKey, plaintext);
  if (encrypted.ciphertext.length > MAX_CIPHERTEXT_LEN) {
    throw new Error(
      `Ciphertext is ${encrypted.ciphertext.length} bytes; max is ${MAX_CIPHERTEXT_LEN}`
    );
  }

  setControlsBusy(true);
  try {
    const nextId = await getNextMessageId(connectedPublicKey);
    const senderState = senderStatePda(connectedPublicKey);
    const messageAccount = messagePda(connectedPublicKey, receiver, nextId);
    const instruction = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: connectedPublicKey, isSigner: true, isWritable: true },
        { pubkey: receiver, isSigner: false, isWritable: false },
        { pubkey: senderState, isSigner: false, isWritable: true },
        { pubkey: messageAccount, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: Buffer.from(encodeSendMessageArgs(encrypted, replyToAccount)),
    });

    const latest = await connection.getLatestBlockhash();
    const transaction = new Transaction();
    transaction.feePayer = connectedPublicKey;
    transaction.recentBlockhash = latest.blockhash;
    transaction.add(instruction);
    transaction.compileMessage();

    await assertTransactionSimulationOk(transaction);
    const maybeSigned = await walletProvider.signTransaction(transaction);
    const signed = maybeSigned ?? transaction;
    const signature = await connection.sendRawTransaction(signed.serialize(), {
      preflightCommitment: "confirmed",
    });
    await connection.confirmTransaction({ signature, ...latest }, "confirmed");

    log(`Sent ${signature}`);
    log(`Message ${messageAccount.toBase58()}`);
    setComposeFeedback(
      `Message sent to ${shortKey(
        receiver
      )} and confirmed on the selected cluster.`,
      "ok"
    );
    messageInput.value = "";
    clearReply();
    updateComposeUi();
    await refreshWalletData();
    await refreshInbox();
  } finally {
    setControlsBusy(false);
  }
}

async function assertTransactionSimulationOk(transaction: Transaction) {
  const simulation = await connection.simulateTransaction(transaction);
  if (!simulation.value.err) {
    return;
  }

  const logs = simulation.value.logs?.join("\n") ?? "No program logs returned.";
  throw new Error(
    `Transaction simulation failed: ${JSON.stringify(
      simulation.value.err
    )}\n${logs}`
  );
}

async function refreshInbox() {
  if (!connectedPublicKey) {
    renderMessages([]);
    return;
  }

  const accounts = await connection.getProgramAccounts(PROGRAM_ID);
  const messages = accounts
    .filter(({ account }) => startsWith(account.data, messageDiscriminator))
    .map(({ pubkey, account }) => decodeMessageAccount(pubkey, account.data))
    .filter((message) => message.receiver.equals(connectedPublicKey!))
    .sort((a, b) => Number(b.timestamp - a.timestamp));

  renderMessages(messages);
}

function renderMessages(messages: MessageAccount[]) {
  inboxCount.textContent = `${messages.length} ${
    messages.length === 1 ? "message" : "messages"
  }`;

  if (messages.length === 0) {
    messageList.innerHTML = `<div class="empty-state">No received messages on this program.</div>`;
    return;
  }

  messageList.innerHTML = messages
    .map((message) => {
      const time = new Date(Number(message.timestamp) * 1000).toLocaleString();
      const decrypted = decryptMessageBody(message);
      const preview = truncateLines(decrypted, 3, 220);
      return `
        <article class="message-row" role="button" tabindex="0" data-message-pubkey="${message.pubkey.toBase58()}">
          <p class="message-body">${escapeHtml(preview)}</p>
          <div class="message-meta">
            <div class="kv"><span class="k">From</span><span class="v">${shortKey(
              message.sender
            )}</span></div>
            <div class="kv"><span class="k">ID</span><span class="v">${message.id.toString()}</span></div>
            <div class="kv"><span class="k">Date</span><span class="v">${time}</span></div>
            <div class="kv"><span class="k">Cipher</span><span class="v">${
              message.ciphertext.length
            } bytes</span></div>
            <div class="kv tx"><span class="k">Tx</span><span class="v">${shortKey(
              message.pubkey
            )}</span></div>
          </div>
        </article>
      `;
    })
    .join("");

  // Enable keyboard open for focused message rows.
  messageList.querySelectorAll<HTMLElement>(".message-row").forEach((row) => {
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      const pubkeyBase58 = row.dataset.messagePubkey;
      if (!pubkeyBase58) return;
      showMessageModal(pubkeyBase58).catch(logError);
    });
  });
}

function decryptMessageBody(message: MessageAccount) {
  if (!walletEncryptionSecretKey || !walletEncryptionPublicKey) {
    return "Connect wallet and approve message signing to read compatible messages.";
  }
  if (!connectedPublicKey || !message.receiver.equals(connectedPublicKey)) {
    return "Encrypted body locked for a different connected wallet.";
  }

  try {
    const plaintext = sodium.crypto_box_open_easy(
      message.ciphertext,
      message.nonce,
      message.ephemeralPk,
      walletEncryptionSecretKey
    );
    return new TextDecoder().decode(plaintext);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `Could not decrypt with connected wallet. This message may use the legacy keypair scheme. ${detail}`;
  }
}

async function showMessageModal(messagePubkeyBase58: string) {
  const pubkey = new PublicKey(messagePubkeyBase58);
  const account = await connection.getAccountInfo(pubkey);
  if (!account) {
    throw new Error("Message account not found");
  }
  if (!startsWith(account.data, messageDiscriminator)) {
    throw new Error("Message discriminator mismatch");
  }

  const message = decodeMessageAccount(pubkey, account.data);
  const time = new Date(Number(message.timestamp) * 1000).toLocaleString();
  const decrypted = decryptMessageBody(message);
  const canDelete =
    connectedPublicKey?.equals(message.sender) ||
    connectedPublicKey?.equals(message.receiver);
  const replyMeta = message.replyTo
    ? `<div class="kv"><span class="k">Reply to</span><span class="v">${escapeHtml(
        message.replyTo.toBase58()
      )}</span></div>`
    : "";

  const modal = document.createElement("div");
  modal.className = "modal-overlay";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.innerHTML = `
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">
          <div class="modal-subtitle">${escapeHtml(
            shortKey(message.sender)
          )}</div>
          <h3>Message</h3>
        </div>
        <button class="secondary compact modal-close" type="button" aria-label="Close">Close</button>
      </div>

      <div class="modal-meta">
        <div class="kv"><span class="k">From</span><span class="v">${escapeHtml(
          message.sender.toBase58()
        )}</span></div>
        <div class="kv"><span class="k">ID</span><span class="v">${escapeHtml(
          message.id.toString()
        )}</span></div>
        <div class="kv"><span class="k">Date</span><span class="v">${escapeHtml(
          time
        )}</span></div>
        <div class="kv"><span class="k">Ciphertext</span><span class="v">${escapeHtml(
          `${message.ciphertext.length} bytes`
        )}</span></div>
        <div class="kv"><span class="k">Tx</span><span class="v">${escapeHtml(
          pubkey.toBase58()
        )}</span></div>
        ${replyMeta}
      </div>

      <pre class="modal-body">${escapeHtml(decrypted)}</pre>
      <div class="modal-actions">
        <button class="secondary modal-reply" type="button">Reply</button>
        ${
          canDelete
            ? '<button class="danger modal-delete" type="button">Delete message</button>'
            : ""
        }
      </div>
    </div>
  `;

  modal.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target === modal) closeModal();
    if (target.closest(".modal-close")) closeModal();
    if (target.closest(".modal-reply")) {
      beginReply(message);
    }
    const deleteButton = target.closest<HTMLButtonElement>(".modal-delete");
    if (deleteButton) {
      if (deleteButton.dataset.confirm !== "true") {
        deleteButton.dataset.confirm = "true";
        deleteButton.textContent = "Confirm delete";
        return;
      }
      deleteButton.disabled = true;
      deleteButton.textContent = "Deleting…";
      deleteMessage(message).catch((error) => {
        showActionError(error);
        deleteButton.disabled = false;
        deleteButton.dataset.confirm = "false";
        deleteButton.textContent = "Delete message";
      });
    }
  });

  const prev = document.querySelector(".modal-overlay");
  prev?.remove();
  modalReturnFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  document.body.appendChild(modal);
  document.body.classList.add("modal-open");
  modalOpen = true;
  modal.querySelector<HTMLButtonElement>(".modal-close")?.focus();
}

function closeModal() {
  if (!modalOpen) return;
  document.querySelector(".modal-overlay")?.remove();
  document.body.classList.remove("modal-open");
  modalOpen = false;
  modalReturnFocus?.focus();
  modalReturnFocus = null;
}

function beginReply(message: MessageAccount) {
  replyToAccount = message.pubkey;
  receiverInput.value = message.sender.toBase58();
  replyTarget.textContent = shortKey(message.pubkey);
  replyBanner.hidden = false;
  closeModal();
  updateComposeUi();
  messageInput.focus();
  setComposeFeedback(
    `Replying to message ${shortKey(message.pubkey)}.`,
    "muted"
  );
}

function clearReply() {
  replyToAccount = null;
  replyTarget.textContent = "";
  replyBanner.hidden = true;
  updateComposeUi();
}

async function deleteMessage(message: MessageAccount) {
  if (!connectedPublicKey || !walletProvider?.signTransaction) {
    throw new Error("Connect a wallet that owns this message first");
  }
  if (
    !connectedPublicKey.equals(message.sender) &&
    !connectedPublicKey.equals(message.receiver)
  ) {
    throw new Error("Only the sender or receiver can delete this message");
  }

  setControlsBusy(true);
  try {
    const instruction = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: connectedPublicKey, isSigner: true, isWritable: true },
        { pubkey: message.pubkey, isSigner: false, isWritable: true },
        { pubkey: message.sender, isSigner: false, isWritable: true },
      ],
      data: Buffer.from(deleteDiscriminator),
    });
    const latest = await connection.getLatestBlockhash();
    const transaction = new Transaction();
    transaction.feePayer = connectedPublicKey;
    transaction.recentBlockhash = latest.blockhash;
    transaction.add(instruction);
    transaction.compileMessage();
    await assertTransactionSimulationOk(transaction);
    const signed =
      (await walletProvider.signTransaction(transaction)) ?? transaction;
    const signature = await connection.sendRawTransaction(signed.serialize(), {
      preflightCommitment: "confirmed",
    });
    await connection.confirmTransaction({ signature, ...latest }, "confirmed");
    closeModal();
    log(`Deleted message ${message.pubkey.toBase58()} (${signature})`);
    setComposeFeedback(
      "Message deleted and rent returned to its sender.",
      "ok"
    );
    await refreshWalletData();
    await refreshInbox();
  } finally {
    setControlsBusy(false);
  }
}

function truncateLines(value: string, maxLines: number, maxChars: number) {
  const normalized = value.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const sliced = lines.slice(0, maxLines).join("\n");
  if (sliced.length <= maxChars && lines.length <= maxLines) return sliced;
  return sliced.slice(0, maxChars).trimEnd() + "…";
}

async function prepareWalletAccess(session = walletSession) {
  if (!connectedPublicKey || !walletProvider) {
    throw new Error("Connect a wallet first");
  }
  if (!walletProvider.signMessage) {
    throw new Error("Connected wallet does not support message signing");
  }

  if (!walletEncryptionSecretKey || !walletEncryptionPublicKey) {
    setComposeFeedback(
      "Approve message signing to unlock encrypted messages.",
      "muted"
    );
    const result = await walletProvider.signMessage(
      WALLET_ENCRYPTION_MESSAGE,
      "utf8"
    );
    if (session !== walletSession || !connectedPublicKey) return;
    const signature = result instanceof Uint8Array ? result : result.signature;
    const seedMaterial = concatBytes(
      WALLET_ENCRYPTION_MESSAGE,
      connectedPublicKey.toBytes(),
      signature
    );
    walletEncryptionSecretKey = sodium.crypto_generichash(
      32,
      seedMaterial,
      null
    );
    walletEncryptionPublicKey = sodium.crypto_scalarmult_base(
      walletEncryptionSecretKey
    );
    walletProfileRegistered = false;
    log(`Wallet decryption ready for ${shortKey(connectedPublicKey)}`);
  }

  if (session !== walletSession) return;
  const registered = await registerCurrentProfileIfNeeded();
  if (session !== walletSession) return;
  await refreshInbox();
  setComposeFeedback(
    registered
      ? "Wallet ready. Messages are encrypted before sending."
      : "Encryption unlocked. Fund this wallet on the selected cluster to publish your receiving profile.",
    registered ? "ok" : "bad"
  );
}

async function registerCurrentProfileIfNeeded() {
  if (
    !connectedPublicKey ||
    !walletEncryptionPublicKey ||
    walletProfileRegistered
  ) {
    return walletProfileRegistered;
  }

  try {
    const registered = await getProfileEncryptionKey(connectedPublicKey);
    if (registered && equalBytes(registered, walletEncryptionPublicKey)) {
      walletProfileRegistered = true;
      updateWalletUi();
      return true;
    }
    await registerProfile(walletEncryptionPublicKey);
    walletProfileRegistered = true;
    updateWalletUi();
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log(`Profile registration skipped: ${detail}`);
    walletProfileRegistered = false;
    updateWalletUi();
    return false;
  }
}

async function registerProfile(encryptionPk: Uint8Array) {
  if (!connectedPublicKey || !walletProvider?.signTransaction) {
    throw new Error(
      "Wallet must support signTransaction to register browser decryption"
    );
  }

  const balance = await connection.getBalance(connectedPublicKey);
  if (balance < MIN_SEND_BALANCE_LAMPORTS) {
    throw new Error(
      "Connected wallet has insufficient SOL on the selected cluster. Fund it, then reconnect."
    );
  }

  const profile = profilePda(connectedPublicKey);
  const instruction = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: connectedPublicKey, isSigner: true, isWritable: true },
      { pubkey: profile, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeRegisterProfileArgs(encryptionPk)),
  });

  const latest = await connection.getLatestBlockhash();
  const transaction = new Transaction();
  transaction.feePayer = connectedPublicKey;
  transaction.recentBlockhash = latest.blockhash;
  transaction.add(instruction);
  transaction.compileMessage();

  await assertTransactionSimulationOk(transaction);
  const maybeSigned = await walletProvider.signTransaction(transaction);
  const signed = maybeSigned ?? transaction;
  const signature = await connection.sendRawTransaction(signed.serialize(), {
    preflightCommitment: "confirmed",
  });
  await connection.confirmTransaction({ signature, ...latest }, "confirmed");
  log(`Profile registered ${profile.toBase58()}`);
}

async function getReceiverEncryptionKey(receiver: PublicKey) {
  if (connectedPublicKey?.equals(receiver) && walletEncryptionPublicKey) {
    return walletEncryptionPublicKey;
  }

  const registeredKey = await getProfileEncryptionKey(receiver);
  if (!registeredKey) {
    throw new Error(
      `Receiver ${shortKey(
        receiver
      )} has no browser decryption profile. Ask them to connect their wallet to this app once.`
    );
  }
  return registeredKey;
}

function encryptForReceiver(
  receiverEncryptionKey: Uint8Array,
  plaintext: Uint8Array
) {
  const ephemeral = sodium.crypto_box_keypair();
  const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
  const ciphertext = sodium.crypto_box_easy(
    plaintext,
    nonce,
    receiverEncryptionKey,
    ephemeral.privateKey
  );

  return {
    ephemeralPk: ephemeral.publicKey,
    nonce,
    ciphertext,
  };
}

function encodeSendMessageArgs(
  encrypted: {
    ephemeralPk: Uint8Array;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
  },
  replyTo: PublicKey | null
) {
  return concatBytes(
    sendDiscriminator,
    encrypted.ephemeralPk,
    encrypted.nonce,
    u32Le(encrypted.ciphertext.length),
    encrypted.ciphertext,
    replyTo
      ? concatBytes(new Uint8Array([1]), replyTo.toBytes())
      : new Uint8Array([0])
  );
}

function encodeRegisterProfileArgs(encryptionPk: Uint8Array) {
  if (encryptionPk.length !== 32) {
    throw new Error("Wallet encryption public key must be 32 bytes");
  }
  return concatBytes(registerProfileDiscriminator, encryptionPk);
}

async function getNextMessageId(sender: PublicKey) {
  const state = senderStatePda(sender);
  const account = await connection.getAccountInfo(state);
  if (!account) {
    return 0n;
  }
  if (!startsWith(account.data, senderStateDiscriminator)) {
    throw new Error("Sender state discriminator mismatch");
  }
  return readU64(account.data, 8);
}

async function getProfileEncryptionKey(owner: PublicKey) {
  const account = await connection.getAccountInfo(profilePda(owner));
  if (!account) {
    return null;
  }
  if (!startsWith(account.data, profileDiscriminator)) {
    throw new Error("Profile discriminator mismatch");
  }

  const savedOwner = new PublicKey(account.data.subarray(8, 40));
  if (!savedOwner.equals(owner)) {
    throw new Error("Profile owner mismatch");
  }

  return new Uint8Array(account.data.subarray(40, 72));
}

function decodeMessageAccount(pubkey: PublicKey, data: Buffer): MessageAccount {
  let offset = 8;
  const id = readU64(data, offset);
  offset += 8;
  const sender = new PublicKey(data.subarray(offset, offset + 32));
  offset += 32;
  const receiver = new PublicKey(data.subarray(offset, offset + 32));
  offset += 32;
  const timestamp = readI64(data, offset);
  offset += 8;

  const option = data[offset];
  offset += 1;
  let replyTo: PublicKey | null = null;
  if (option === 1) {
    replyTo = new PublicKey(data.subarray(offset, offset + 32));
    offset += 32;
  }

  const ephemeralPk = data.subarray(offset, offset + 32);
  offset += 32;
  const nonce = data.subarray(offset, offset + 24);
  offset += 24;
  const ciphertextLength = readU32(data, offset);
  offset += 4;
  const ciphertext = data.subarray(offset, offset + ciphertextLength);

  return {
    pubkey,
    id,
    sender,
    receiver,
    timestamp,
    replyTo,
    ephemeralPk,
    nonce,
    ciphertext,
  };
}

function senderStatePda(sender: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [STATE_SEED, sender.toBytes()],
    PROGRAM_ID
  )[0];
}

function profilePda(owner: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [PROFILE_SEED, owner.toBytes()],
    PROGRAM_ID
  )[0];
}

function messagePda(sender: PublicKey, receiver: PublicKey, id: bigint) {
  return PublicKey.findProgramAddressSync(
    [MSG_SEED, sender.toBytes(), receiver.toBytes(), u64Le(id)],
    PROGRAM_ID
  )[0];
}

async function instructionDiscriminator(name: string) {
  return hashPrefix(`global:${name}`);
}

async function accountDiscriminator(name: string) {
  return hashPrefix(`account:${name}`);
}

async function hashPrefix(value: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return new Uint8Array(hash).subarray(0, 8);
}

function readU32(data: Uint8Array, offset: number) {
  return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(
    0,
    true
  );
}

function readU64(data: Uint8Array, offset: number) {
  return new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(
    0,
    true
  );
}

function readI64(data: Uint8Array, offset: number) {
  return new DataView(data.buffer, data.byteOffset + offset, 8).getBigInt64(
    0,
    true
  );
}

function u32Le(value: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function u64Le(value: bigint) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function concatBytes(...chunks: Uint8Array[]) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function startsWith(data: Uint8Array, prefix: Uint8Array) {
  if (data.length < prefix.length) {
    return false;
  }
  return prefix.every((byte, index) => data[index] === byte);
}

function equalBytes(left: Uint8Array, right: Uint8Array) {
  return (
    left.length === right.length &&
    left.every((byte, index) => byte === right[index])
  );
}

function updateWalletUi() {
  const hasWallet = Boolean(walletProvider);
  const connected = Boolean(connectedPublicKey);
  connectButton.textContent = connected
    ? "Disconnect"
    : hasWallet
    ? "Connect Wallet"
    : "Wallet Not Found";
  connectButton.disabled = controlsBusy;
  walletAddress.textContent = connectedPublicKey
    ? connectedPublicKey.toBase58()
    : "-";
  sendState.textContent = connected
    ? walletProfileRegistered
      ? "Ready"
      : "Setup needed"
    : hasWallet
    ? "Not connected"
    : "No wallet";
  sendState.className = `pill ${
    connected && walletProfileRegistered ? "ok" : "muted"
  }`;
  selfButton.disabled = !connected;
  updateComposeUi();
}

function updateComposeUi() {
  const plaintextBytes = new TextEncoder().encode(messageInput.value).length;
  const maxPlaintext = MAX_CIPHERTEXT_LEN - sodium.crypto_box_MACBYTES;
  byteCounter.textContent = `${plaintextBytes} / ${maxPlaintext} bytes`;
  byteCounter.className = plaintextBytes > maxPlaintext ? "bad-text" : "";

  const receiverValue = receiverInput.value.trim();
  let receiverValid = false;
  if (receiverValue) {
    try {
      new PublicKey(receiverValue);
      receiverValid = true;
      receiverHint.textContent =
        "The receiver must have connected to this app once to register encryption.";
      receiverHint.className = "field-hint";
      receiverInput.removeAttribute("aria-invalid");
    } catch {
      receiverHint.textContent = "Enter a valid Solana wallet public key.";
      receiverHint.className = "field-hint bad-text";
      receiverInput.setAttribute("aria-invalid", "true");
    }
  } else {
    receiverHint.textContent =
      "Enter a wallet that has connected to this app at least once.";
    receiverHint.className = "field-hint";
    receiverInput.removeAttribute("aria-invalid");
  }

  sendButton.disabled =
    controlsBusy ||
    !connectedPublicKey ||
    !receiverValid ||
    plaintextBytes === 0 ||
    plaintextBytes > maxPlaintext;
}

function setControlsBusy(busy: boolean) {
  controlsBusy = busy;
  updateComposeUi();
  refreshButton.disabled = busy;
  connectButton.disabled = busy;
  receiverInput.disabled = busy;
  messageInput.disabled = busy;
  selfButton.disabled = busy || !connectedPublicKey;
  sendState.textContent = busy
    ? "Working"
    : connectedPublicKey
    ? "Ready"
    : "Not connected";
}

function setStatus(message: string, tone: "ok" | "bad" | "muted") {
  networkStatus.textContent = message;
  networkStatus.className = tone;
}

function log(message: string) {
  const line = `[${new Date().toLocaleTimeString()}] ${message}`;
  activityLog.textContent = `${line}\n${
    activityLog.textContent ?? ""
  }`.trimEnd();
}

function logError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  log(`Error: ${message}`);
  setStatus(message, "bad");
}

function showActionError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  log(`Error: ${message}`);
  setComposeFeedback(message, "bad");
  setControlsBusy(false);
}

function setComposeFeedback(message: string, tone: "ok" | "bad" | "muted") {
  composeFeedback.textContent = message;
  composeFeedback.className = `action-feedback ${tone}`;
}

function clearComposeFeedback() {
  setComposeFeedback(
    connectedPublicKey
      ? "Wallet connected. Preparing encrypted messaging…"
      : walletProvider
      ? "Connect a wallet to send encrypted messages."
      : "Open this URL in a browser with Phantom or another Solana wallet extension.",
    "muted"
  );
}

function getComposeValidation(): {
  valid: boolean;
  receiver?: PublicKey;
  message?: string;
} {
  if (!connectedPublicKey || !walletProvider) {
    return { valid: false, message: "Connect a wallet first" };
  }
  if (controlsBusy) {
    return {
      valid: false,
      message: "Wait for the current operation to finish",
    };
  }

  let receiver: PublicKey;
  try {
    receiver = new PublicKey(receiverInput.value.trim());
  } catch {
    return { valid: false, message: "Enter a valid receiver public key" };
  }
  const length = new TextEncoder().encode(messageInput.value).length;
  const maxPlaintext = MAX_CIPHERTEXT_LEN - sodium.crypto_box_MACBYTES;
  if (length === 0) {
    return { valid: false, message: "Write a message before sending" };
  }
  if (length > maxPlaintext) {
    return {
      valid: false,
      message: `Message is ${length} bytes; the maximum is ${maxPlaintext}`,
    };
  }
  return { valid: true, receiver };
}

function findWalletProvider() {
  return window.solana ?? window.phantom?.solana ?? null;
}

function byId<T extends HTMLElement>(id: string) {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`missing element #${id}`);
  }
  return element as T;
}

function shortKey(key: PublicKey) {
  const value = key.toBase58();
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
