// Solana wallet layer: Wallet Standard discovery merged with injected
// providers, exposed as one adapter shape the rest of the site uses
// (publicKey, connect, signMessage, signTransaction, signAndSendTransaction).
import { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";

const REMEMBER = "ic_wallet";
export const DEFAULT_CHAIN = "solana:mainnet";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

function toUint8Array(input, label = "bytes") {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Expected Uint8Array for " + label + ".");
}

export function encodeBase58(input) {
  const bytes = toUint8Array(input, "encodeBase58");
  if (bytes.length === 0) return "";
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++;
  let value = 0n;
  for (let i = leadingZeros; i < bytes.length; i++) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  let out = "";
  while (value > 0n) {
    const rem = Number(value % 58n);
    out = BASE58_ALPHABET[rem] + out;
    value /= 58n;
  }
  return "1".repeat(leadingZeros) + out;
}

export function decodeBase58(input) {
  if (typeof input !== "string") {
    throw new TypeError("Expected base58 string.");
  }
  if (input.length === 0) return new Uint8Array(0);
  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === "1") leadingOnes++;
  let value = 0n;
  for (let i = leadingOnes; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const digit = code < 128 ? BASE58_MAP[code] : -1;
    if (digit < 0) {
      throw new Error("Invalid base58 character at index " + i + ".");
    }
    value = value * 58n + BigInt(digit);
  }
  const tail = [];
  while (value > 0n) {
    tail.push(Number(value & 0xffn));
    value >>= 8n;
  }
  tail.reverse();
  const out = new Uint8Array(leadingOnes + tail.length);
  out.set(tail, leadingOnes);
  return out;
}

export function isTxV1Bytes(tx) {
  return tx instanceof Uint8Array && tx.length > 0 && tx[0] === 0x81;
}

export function normalizeSignatureBase58(sig, walletName = "Wallet") {
  if (typeof sig === "string") {
    let decoded;
    try {
      decoded = decodeBase58(sig);
    } catch (e) {
      throw new Error(walletName + " returned an invalid base58 transaction signature.");
    }
    if (decoded.length !== 64) {
      throw new Error(walletName + " returned a signature of invalid length (" + decoded.length + " bytes).");
    }
    return sig;
  }
  if (sig && (sig instanceof Uint8Array || ArrayBuffer.isView(sig))) {
    const bytes = toUint8Array(sig, "signature");
    if (bytes.length !== 64) {
      throw new Error(walletName + " returned a signature of invalid length (" + bytes.length + " bytes).");
    }
    return encodeBase58(bytes);
  }
  throw new Error(walletName + " did not return a valid transaction signature.");
}

function versionListIncludes(versions, version) {
  if (!versions || typeof versions === "string") return false;
  if (Array.isArray(versions)) return versions.some((v) => v === version);
  if (versions instanceof Set) return versions.has(version);
  if (typeof versions[Symbol.iterator] === "function") {
    for (const v of versions) {
      if (v === version) return true;
    }
  }
  return false;
}

function featureSupportsVersion(feat, featureName, methodName, version) {
  const f = feat && feat[featureName];
  if (!f || typeof f[methodName] !== "function") return false;
  return versionListIncludes(f.supportedTransactionVersions, version);
}

export function supportsTransactionVersion(wallet, version, method) {
  if (!wallet) return false;
  if (method === "signTransaction") {
    if (typeof wallet.supportsSignTransactionVersion === "function") {
      return Boolean(wallet.supportsSignTransactionVersion(version));
    }
    if (wallet.features) {
      return featureSupportsVersion(wallet.features, "solana:signTransaction", "signTransaction", version);
    }
    if (typeof wallet.signTransaction !== "function") return false;
    if (typeof wallet.supportsTransactionVersion === "function") {
      return Boolean(wallet.supportsTransactionVersion(version, "signTransaction"));
    }
    return versionListIncludes(wallet.supportedTransactionVersions, version);
  }
  if (method === "signAndSendTransaction") {
    if (typeof wallet.supportsSignAndSendTransactionVersion === "function") {
      return Boolean(wallet.supportsSignAndSendTransactionVersion(version));
    }
    if (wallet.features) {
      return featureSupportsVersion(wallet.features, "solana:signAndSendTransaction", "signAndSendTransaction", version);
    }
    if (typeof wallet.signAndSendTransaction !== "function") return false;
    if (typeof wallet.supportsTransactionVersion === "function") {
      return Boolean(wallet.supportsTransactionVersion(version, "signAndSendTransaction"));
    }
    return versionListIncludes(wallet.supportedTransactionVersions, version);
  }
  return (
    supportsTransactionVersion(wallet, version, "signTransaction") ||
    supportsTransactionVersion(wallet, version, "signAndSendTransaction")
  );
}

const hasSolana = (w) =>
  Boolean(w && w.features && Array.isArray(w.chains) && w.chains.some((c) => c.startsWith("solana:")) && w.features["standard:connect"]);

function declaredChainsFor(account, wallet) {
  if (account && account.chains != null) {
    return Array.isArray(account.chains) ? account.chains : [];
  }
  return Array.isArray(wallet && wallet.chains) ? wallet.chains : [];
}

function chainError(walletName, chain) {
  if (chain === DEFAULT_CHAIN) {
    return new Error(walletName + " is not connected to Solana mainnet (" + chain + "). Switch your wallet network to mainnet and try again.");
  }
  return new Error(walletName + " does not declare support for chain " + chain + ".");
}

function verifyAccountAndChain(account, publicKey, wallet, chain) {
  const name = (wallet && wallet.name) || "Wallet";
  if (!account || !publicKey) {
    throw new Error(name + " is not connected.");
  }
  if (typeof account.address !== "string" || !account.address) {
    throw new Error(name + " has no connected account address.");
  }
  let accountKey;
  try {
    accountKey = new PublicKey(account.address);
  } catch (e) {
    throw new Error(name + " returned an invalid account address.");
  }
  if (!accountKey.equals(publicKey)) {
    throw new Error(name + " connected account does not match the active publicKey.");
  }
  if (account.publicKey != null) {
    let rawKey;
    try {
      rawKey = new PublicKey(account.publicKey);
    } catch (e) {
      throw new Error(name + " returned an invalid account publicKey.");
    }
    if (!rawKey.equals(publicKey)) {
      throw new Error(name + " account publicKey bytes do not match account address.");
    }
  }
  const chains = declaredChainsFor(account, wallet);
  if (!chains.includes(chain)) {
    throw chainError(name, chain);
  }
  return chain;
}

export function stdAdapter(w, opts = {}) {
  const feat = (w && w.features) || {};
  const defaultChain = opts.chain || DEFAULT_CHAIN;
  const adapter = {
    id: "std:" + w.name,
    name: w.name,
    icon: w.icon || null,
    publicKey: null,
    account: null,
    supportsSignTransactionVersion(version) {
      return featureSupportsVersion(feat, "solana:signTransaction", "signTransaction", version);
    },
    supportsSignAndSendTransactionVersion(version) {
      return featureSupportsVersion(feat, "solana:signAndSendTransaction", "signAndSendTransaction", version);
    },
    supportsTransactionVersion(version, method) {
      if (method === "signTransaction") return adapter.supportsSignTransactionVersion(version);
      if (method === "signAndSendTransaction") return adapter.supportsSignAndSendTransactionVersion(version);
      return adapter.supportsSignTransactionVersion(version) || adapter.supportsSignAndSendTransactionVersion(version);
    },
    async connect(connectOpts) {
      const targetChain = (connectOpts && connectOpts.chain) || defaultChain;
      const r = await feat["standard:connect"].connect(connectOpts && connectOpts.silent ? { silent: true } : undefined);
      const list = (r && Array.isArray(r.accounts) && r.accounts.length ? r.accounts : w.accounts) || [];
      const acc = list.find((a) => declaredChainsFor(a, w).includes(targetChain)) || list[0];
      if (!acc) throw new Error("the wallet returned no account");
      const pubkey = new PublicKey(acc.address);
      verifyAccountAndChain(acc, pubkey, w, targetChain);
      adapter.account = acc;
      adapter.publicKey = pubkey;
      return adapter;
    },
    async signMessage(message) {
      const f = feat["solana:signMessage"];
      if (!f) throw new Error(w.name + " cannot sign messages");
      verifyAccountAndChain(adapter.account, adapter.publicKey, w, defaultChain);
      const [out] = await f.signMessage({ account: adapter.account, message });
      return out.signature;
    },
    async signTransaction(tx, callOpts) {
      const f = feat["solana:signTransaction"];
      if (!f || typeof f.signTransaction !== "function") {
        throw new Error(w.name + " cannot sign transactions");
      }
      const chain = verifyAccountAndChain(adapter.account, adapter.publicKey, w, (callOpts && callOpts.chain) || defaultChain);
      if (tx instanceof Uint8Array) {
        if (isTxV1Bytes(tx) && !adapter.supportsSignTransactionVersion(1)) {
          throw new Error(w.name + " does not advertise Solana v1 transaction support.");
        }
        const [out] = await f.signTransaction({ account: adapter.account, transaction: tx, chain });
        if (!out || !out.signedTransaction) {
          throw new Error(w.name + " did not return signed transaction bytes.");
        }
        return new Uint8Array(toUint8Array(out.signedTransaction, "signedTransaction"));
      }
      const versioned = typeof tx.serializeMessage !== "function";
      const bytes = versioned ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      const [out] = await f.signTransaction({ account: adapter.account, transaction: bytes, chain });
      if (!out || !out.signedTransaction) {
        throw new Error(w.name + " did not return signed transaction bytes.");
      }
      const signedBytes = toUint8Array(out.signedTransaction, "signedTransaction");
      if (isTxV1Bytes(signedBytes)) {
        return new Uint8Array(signedBytes);
      }
      return versioned ? VersionedTransaction.deserialize(signedBytes) : Transaction.from(signedBytes);
    },
    async signAndSendTransaction(tx, callOpts) {
      const f = feat["solana:signAndSendTransaction"];
      if (!f || typeof f.signAndSendTransaction !== "function") {
        throw new Error(w.name + " cannot send transactions directly");
      }
      const chain = verifyAccountAndChain(adapter.account, adapter.publicKey, w, (callOpts && callOpts.chain) || defaultChain);
      let bytes;
      if (tx instanceof Uint8Array) {
        if (isTxV1Bytes(tx) && !adapter.supportsSignAndSendTransactionVersion(1)) {
          throw new Error(w.name + " does not advertise Solana v1 transaction support.");
        }
        bytes = tx;
      } else {
        const versioned = typeof tx.serializeMessage !== "function";
        bytes = versioned ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      }
      const [out] = await f.signAndSendTransaction({ account: adapter.account, transaction: bytes, chain });
      return { signature: normalizeSignatureBase58(out && out.signature, w.name) };
    },
    disconnect: () => (feat["standard:disconnect"] ? feat["standard:disconnect"].disconnect().catch(() => {}) : Promise.resolve()),
  };
  return adapter;
}

export function injectedAdapter(provider, name) {
  const adapter = {
    id: "inj:" + name,
    name,
    icon: null,
    get publicKey() { return provider.publicKey; },
    supportsSignTransactionVersion(version) {
      return typeof provider.signTransaction === "function" && versionListIncludes(provider.supportedTransactionVersions, version);
    },
    supportsSignAndSendTransactionVersion(version) {
      return typeof provider.signAndSendTransaction === "function" && versionListIncludes(provider.supportedTransactionVersions, version);
    },
    supportsTransactionVersion(version, method) {
      if (method === "signTransaction") return adapter.supportsSignTransactionVersion(version);
      if (method === "signAndSendTransaction") return adapter.supportsSignAndSendTransactionVersion(version);
      return adapter.supportsSignTransactionVersion(version) || adapter.supportsSignAndSendTransactionVersion(version);
    },
    async connect(opts) {
      await provider.connect(opts && opts.silent ? { onlyIfTrusted: true } : undefined);
      return adapter;
    },
    signMessage: async (message) => (await provider.signMessage(message)).signature,
    async signTransaction(tx) {
      if (isTxV1Bytes(tx) && !adapter.supportsSignTransactionVersion(1)) {
        throw new Error(name + " does not advertise Solana v1 transaction support.");
      }
      return provider.signTransaction(tx);
    },
    async signAndSendTransaction(tx) {
      if (isTxV1Bytes(tx) && !adapter.supportsSignAndSendTransactionVersion(1)) {
        throw new Error(name + " does not advertise Solana v1 transaction support.");
      }
      const out = await provider.signAndSendTransaction(tx);
      if (isTxV1Bytes(tx)) {
        const sig = out && typeof out === "object" && "signature" in out ? out.signature : out;
        return { signature: normalizeSignatureBase58(sig, name) };
      }
      if (out && typeof out === "object" && out.signature instanceof Uint8Array) {
        return { ...out, signature: normalizeSignatureBase58(out.signature, name) };
      }
      return out;
    },
    disconnect: () => (provider.disconnect ? provider.disconnect().catch(() => {}) : Promise.resolve()),
  };
  return adapter;
}

export function listWallets({ registeredWallets = [], win = null, chain = DEFAULT_CHAIN } = {}) {
  const out = [];
  for (const w of registeredWallets) {
    if (!hasSolana(w)) continue;
    if (out.some((a) => a.name.toLowerCase() === w.name.toLowerCase())) continue;
    out.push(stdAdapter(w, { chain }));
  }
  const phantom = win && win.phantom && win.phantom.solana;
  if (phantom && !out.some((a) => a.name.toLowerCase() === "phantom")) {
    out.push(injectedAdapter(phantom, "Phantom"));
  }
  if (!out.length && win && win.solana) {
    out.push(injectedAdapter(win.solana, "Solana wallet"));
  }
  return out;
}

export function createWalletStore({ win = null, storage = null, chain = DEFAULT_CHAIN } = {}) {
  const registered = new Map();
  let active = null;

  const register = (...walletList) => {
    for (const w of walletList) {
      if (hasSolana(w)) registered.set("std:" + w.name, w);
    }
  };

  if (win && typeof win.addEventListener === "function") {
    const api = { register };
    win.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(api); } catch (err) {} });
    try {
      if (typeof CustomEvent === "function" && typeof win.dispatchEvent === "function") {
        win.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
      }
    } catch (e) {}
  }

  const getWallets = () => listWallets({ registeredWallets: registered.values(), win, chain });

  async function connectWallet(id) {
    const list = getWallets();
    if (!list.length) throw new Error("no Solana wallet found. install Phantom, Solflare or any Wallet Standard wallet.");
    const pick = id ? list.find((w) => w.id === id) : list[0];
    if (!pick) throw new Error("that wallet is no longer available");
    active = await pick.connect();
    try { if (storage) storage.setItem(REMEMBER, active.id); } catch (e) {}
    return active;
  }

  async function restoreWallet() {
    let id = null;
    try { if (storage) id = storage.getItem(REMEMBER); } catch (e) {}
    if (!id) return null;
    const list = getWallets();
    let pick = list.find((w) => w.id === id);
    if (!pick && (id.startsWith("inj:") || id.startsWith("std:"))) {
      const savedName = id.slice(4).toLowerCase();
      pick = list.find((w) => w.name.toLowerCase() === savedName);
    }
    if (!pick) return null;
    try {
      active = await pick.connect({ silent: true });
      try { if (storage && active && active.id !== id) storage.setItem(REMEMBER, active.id); } catch (e) {}
      return active;
    } catch (e) {
      return null;
    }
  }

  function currentWallet() {
    return active && active.publicKey ? active : null;
  }

  async function disconnectWallet() {
    if (active) await active.disconnect();
    active = null;
    try { if (storage) storage.removeItem(REMEMBER); } catch (e) {}
  }

  return {
    register,
    wallets: getWallets,
    connect: connectWallet,
    restore: restoreWallet,
    current: currentWallet,
    disconnect: disconnectWallet,
  };
}

const defaultStore = createWalletStore({
  win: typeof window !== "undefined" ? window : null,
  storage: typeof localStorage !== "undefined" ? localStorage : null,
  chain: DEFAULT_CHAIN,
});

export function wallets() { return defaultStore.wallets(); }
export function connect(id) { return defaultStore.connect(id); }
export function restore() { return defaultStore.restore(); }
export function current() { return defaultStore.current(); }
export function disconnect() { return defaultStore.disconnect(); }
