// Pure-JS SIMD-0385 Solana v1 transaction compiler, envelope codec,
// keypair signer (reusing @solana/web3.js VersionedTransaction.prototype.sign),
// exact SOL decimal parser, and mint-signature preservation guard.
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { decodeBase58, encodeBase58 } from "../wallets.js";

export const TXV1_VERSION_PREFIX = 0x81;
export const TXV1_MAX_BYTES = 4096;
export const TXV1_MAX_ACCOUNTS = 64;
export const TXV1_MAX_INSTRUCTIONS = 64;
export const TXV1_MAX_SIGNERS = 12;
export const SIGNATURE_BYTES = 64;

export const CONFIG_PRIORITY_FEE_MASK = 0b11;
export const CONFIG_COMPUTE_UNIT_LIMIT_MASK = 1 << 2;
export const CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_MASK = 1 << 3;
export const CONFIG_HEAP_SIZE_MASK = 1 << 4;
const ALLOWED_CONFIG_MASK =
  CONFIG_PRIORITY_FEE_MASK |
  CONFIG_COMPUTE_UNIT_LIMIT_MASK |
  CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_MASK |
  CONFIG_HEAP_SIZE_MASK;

export const DEFAULT_COMPUTE_UNIT_LIMIT = 650_000;
export const DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 64 * 1024 * 1024;
export const DEFAULT_CONFIG_MASK =
  CONFIG_COMPUTE_UNIT_LIMIT_MASK | CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_MASK;

const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
const MIN_HEAP_SIZE = 32 * 1024;
const MAX_HEAP_SIZE = 256 * 1024;
const MAX_U32 = 0xffffffff;
const MAX_U64 = 0xffffffffffffffffn;
const SOL_DECIMALS = 9;
const LAMPORTS_PER_SOL = 1_000_000_000n;

const addressComparator = new Intl.Collator("en", {
  caseFirst: "lower",
  ignorePunctuation: false,
  localeMatcher: "best fit",
  numeric: false,
  sensitivity: "variant",
  usage: "sort",
}).compare;

function toPublicKey(value) {
  return value instanceof PublicKey ? value : new PublicKey(value);
}

function toBytes(value) {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(value || 0);
}

export function bytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isAllZero(bytes) {
  if (!(bytes instanceof Uint8Array)) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export function parseSolToLamports(input) {
  if (input === null || input === undefined) return 0n;
  let raw;
  if (typeof input === "string") {
    raw = input;
  } else if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error("Enter a valid non-negative SOL amount.");
    }
    raw = String(input);
  } else {
    throw new Error("Enter a valid non-negative SOL amount.");
  }

  const trimmed = raw.trim();
  if (trimmed === "") return 0n;
  if (/[eE]/.test(trimmed)) {
    throw new Error("Scientific notation is not allowed for SOL amounts.");
  }
  if (trimmed.startsWith("-") || trimmed.startsWith("+")) {
    throw new Error("Enter a non-negative SOL amount.");
  }
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new Error("Enter a valid decimal SOL amount.");
  }
  const [wholePart = "0", fracPart = ""] = trimmed.split(".");
  if (fracPart.length > SOL_DECIMALS) {
    throw new Error("SOL opening buy supports at most 9 decimal places.");
  }
  const whole = BigInt(wholePart || "0");
  const frac = BigInt(fracPart.padEnd(SOL_DECIMALS, "0"));
  return whole * LAMPORTS_PER_SOL + frac;
}

function encodeConfig({ priorityFeeLamports, computeUnitLimit, loadedAccountsDataSizeLimit, heapSize }) {
  let mask = 0;
  const parts = [];

  if (priorityFeeLamports !== undefined) {
    const val = typeof priorityFeeLamports === "bigint" ? priorityFeeLamports : BigInt(priorityFeeLamports);
    if (val < 0n || val > MAX_U64) {
      throw new RangeError("priorityFeeLamports out of u64 range.");
    }
    mask |= CONFIG_PRIORITY_FEE_MASK;
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, val, true);
    parts.push(buf);
  }

  if (computeUnitLimit !== undefined) {
    if (!Number.isInteger(computeUnitLimit) || computeUnitLimit < 0 || computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT) {
      throw new RangeError("computeUnitLimit out of range.");
    }
    mask |= CONFIG_COMPUTE_UNIT_LIMIT_MASK;
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, computeUnitLimit, true);
    parts.push(buf);
  }

  if (loadedAccountsDataSizeLimit !== undefined) {
    if (!Number.isInteger(loadedAccountsDataSizeLimit) || loadedAccountsDataSizeLimit <= 0 || loadedAccountsDataSizeLimit > MAX_U32) {
      throw new RangeError("loadedAccountsDataSizeLimit out of range.");
    }
    mask |= CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_MASK;
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, loadedAccountsDataSizeLimit, true);
    parts.push(buf);
  }

  if (heapSize !== undefined) {
    if (!Number.isInteger(heapSize) || heapSize < MIN_HEAP_SIZE || heapSize > MAX_HEAP_SIZE || heapSize % 1024 !== 0) {
      throw new RangeError("heapSize out of range.");
    }
    mask |= CONFIG_HEAP_SIZE_MASK;
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, heapSize, true);
    parts.push(buf);
  }

  const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
  const bytes = new Uint8Array(totalLen);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return { mask, bytes };
}

export function compileTxV1Message({
  payerKey,
  recentBlockhash,
  instructions,
  computeUnitLimit = DEFAULT_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit = DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  priorityFeeLamports,
  heapSize,
}) {
  if (!payerKey) throw new Error("payerKey is required.");
  if (typeof recentBlockhash !== "string" || !recentBlockhash) {
    throw new Error("recentBlockhash is required.");
  }
  if (!Array.isArray(instructions)) {
    throw new Error("instructions must be an array.");
  }
  if (instructions.length > TXV1_MAX_INSTRUCTIONS) {
    throw new Error("Transaction exceeds Solana v1 limit of 64 instructions.");
  }

  const blockhashBytes = decodeBase58(recentBlockhash);
  if (blockhashBytes.length !== 32) {
    throw new Error("Invalid recentBlockhash length (" + blockhashBytes.length + " bytes).");
  }

  const feePayer = toPublicKey(payerKey);
  const feePayerAddr = feePayer.toBase58();

  const invokedPrograms = new Set();
  const normalizedIxs = instructions.map((ix, idx) => {
    const programId = toPublicKey(ix.programId);
    const programAddr = programId.toBase58();
    invokedPrograms.add(programAddr);
    const keys = (ix.keys || []).map((k) => {
      const pubkey = toPublicKey(k.pubkey);
      return {
        pubkey,
        address: pubkey.toBase58(),
        isSigner: Boolean(k.isSigner),
        isWritable: Boolean(k.isWritable),
      };
    });
    if (keys.length > 255) {
      throw new Error("Instruction " + idx + " exceeds 255 accounts.");
    }
    const data = toBytes(ix.data);
    if (data.length > 0xffff) {
      throw new Error("Instruction " + idx + " data exceeds 65,535 bytes.");
    }
    return { programId, programAddr, keys, data };
  });

  if (invokedPrograms.has(feePayerAddr)) {
    throw new Error("Invoked program cannot be the fee payer.");
  }

  // Role bits: 0 = readonly, 1 = writable, 2 = readonly signer, 3 = writable signer.
  const accountMap = new Map();
  accountMap.set(feePayerAddr, { pubkey: feePayer, address: feePayerAddr, isFeePayer: true, role: 3 });

  for (const ix of normalizedIxs) {
    if (!accountMap.has(ix.programAddr)) {
      accountMap.set(ix.programAddr, { pubkey: ix.programId, address: ix.programAddr, isFeePayer: false, role: 0 });
    }
    for (const k of ix.keys) {
      const incomingRole = (k.isSigner ? 2 : 0) | (k.isWritable ? 1 : 0);
      if (invokedPrograms.has(k.address) && k.isWritable) {
        throw new Error("Invoked program " + k.address + " cannot be writable.");
      }
      const existing = accountMap.get(k.address);
      if (!existing) {
        accountMap.set(k.address, { pubkey: k.pubkey, address: k.address, isFeePayer: false, role: incomingRole });
      } else if (!existing.isFeePayer) {
        existing.role |= incomingRole;
      }
    }
  }

  const ordered = Array.from(accountMap.values()).sort((a, b) => {
    if (a.isFeePayer !== b.isFeePayer) return a.isFeePayer ? -1 : 1;
    const aSigner = (a.role & 2) !== 0;
    const bSigner = (b.role & 2) !== 0;
    if (aSigner !== bSigner) return aSigner ? -1 : 1;
    const aWritable = (a.role & 1) !== 0;
    const bWritable = (b.role & 1) !== 0;
    if (aWritable !== bWritable) return aWritable ? -1 : 1;
    return addressComparator(a.address, b.address);
  });

  if (ordered.length > TXV1_MAX_ACCOUNTS) {
    throw new Error("Transaction exceeds Solana v1 limit of 64 static accounts (" + ordered.length + ").");
  }

  let numRequiredSignatures = 0;
  let numReadonlySignedAccounts = 0;
  let numReadonlyUnsignedAccounts = 0;
  const accountIndex = new Map();
  const staticAccountKeys = [];

  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i];
    accountIndex.set(entry.address, i);
    staticAccountKeys.push(entry.pubkey);
    const isSigner = (entry.role & 2) !== 0;
    const isWritable = (entry.role & 1) !== 0;
    if (isSigner) {
      numRequiredSignatures++;
      if (!isWritable) numReadonlySignedAccounts++;
    } else if (!isWritable) {
      numReadonlyUnsignedAccounts++;
    }
  }

  if (numRequiredSignatures < 1 || numRequiredSignatures > TXV1_MAX_SIGNERS) {
    throw new Error("Transaction signer count out of Solana v1 range (" + numRequiredSignatures + ").");
  }

  const { mask: configMask, bytes: configBytes } = encodeConfig({
    priorityFeeLamports,
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    heapSize,
  });

  const payloadTotalBytes = normalizedIxs.reduce((sum, ix) => sum + ix.keys.length + ix.data.length, 0);
  const messageSize =
    1 + // version prefix 0x81
    3 + // header
    4 + // configMask u32 LE
    32 + // recentBlockhash
    1 + // numInstructions
    1 + // numStaticAccounts
    staticAccountKeys.length * 32 +
    configBytes.length +
    normalizedIxs.length * 4 + // instruction headers
    payloadTotalBytes;

  const totalWireBytes = messageSize + numRequiredSignatures * SIGNATURE_BYTES;
  if (totalWireBytes > TXV1_MAX_BYTES) {
    throw new Error("This launch exceeds Solana v1 transaction size limit (4,096 bytes). Try a shorter name or symbol.");
  }

  const messageBytes = new Uint8Array(messageSize);
  const view = new DataView(messageBytes.buffer);
  let offset = 0;

  messageBytes[offset++] = TXV1_VERSION_PREFIX;
  messageBytes[offset++] = numRequiredSignatures;
  messageBytes[offset++] = numReadonlySignedAccounts;
  messageBytes[offset++] = numReadonlyUnsignedAccounts;
  view.setUint32(offset, configMask, true);
  offset += 4;
  messageBytes.set(blockhashBytes, offset);
  offset += 32;
  messageBytes[offset++] = normalizedIxs.length;
  messageBytes[offset++] = staticAccountKeys.length;

  for (const key of staticAccountKeys) {
    messageBytes.set(key.toBytes(), offset);
    offset += 32;
  }

  messageBytes.set(configBytes, offset);
  offset += configBytes.length;

  for (const ix of normalizedIxs) {
    messageBytes[offset++] = accountIndex.get(ix.programAddr);
    messageBytes[offset++] = ix.keys.length;
    view.setUint16(offset, ix.data.length, true);
    offset += 2;
  }

  for (const ix of normalizedIxs) {
    for (const k of ix.keys) {
      messageBytes[offset++] = accountIndex.get(k.address);
    }
    messageBytes.set(ix.data, offset);
    offset += ix.data.length;
  }

  return {
    version: 1,
    header: {
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    },
    configMask,
    recentBlockhash,
    staticAccountKeys,
    signerKeys: staticAccountKeys.slice(0, numRequiredSignatures),
    numInstructions: normalizedIxs.length,
    messageBytes,
    signatures: Array.from({ length: numRequiredSignatures }, () => new Uint8Array(SIGNATURE_BYTES)),
    totalWireBytes,
  };
}

export function encodeTxV1(messageBytes, signatures) {
  const msg = toBytes(messageBytes);
  if (msg.length < 42 || msg[0] !== TXV1_VERSION_PREFIX) {
    throw new Error("Invalid Solana v1 message bytes.");
  }
  const numRequiredSignatures = msg[1];
  if (numRequiredSignatures < 1 || numRequiredSignatures > TXV1_MAX_SIGNERS) {
    throw new Error("Invalid Solana v1 signature count.");
  }
  if (!Array.isArray(signatures) || signatures.length !== numRequiredSignatures) {
    throw new Error("Expected " + numRequiredSignatures + " signatures for Solana v1 transaction.");
  }
  const totalBytes = msg.length + numRequiredSignatures * SIGNATURE_BYTES;
  if (totalBytes > TXV1_MAX_BYTES) {
    throw new Error("Solana v1 transaction exceeds 4,096-byte size limit (" + totalBytes + " bytes).");
  }
  const out = new Uint8Array(totalBytes);
  out.set(msg, 0);
  let offset = msg.length;
  for (let i = 0; i < signatures.length; i++) {
    const sig = toBytes(signatures[i]);
    if (sig.length !== SIGNATURE_BYTES) {
      throw new Error("Signature " + i + " must be 64 bytes.");
    }
    out.set(sig, offset);
    offset += SIGNATURE_BYTES;
  }
  return out;
}

export function decodeTxV1(txBytes) {
  const bytes = toBytes(txBytes);
  if (bytes.length < 42 || bytes.length > TXV1_MAX_BYTES) {
    throw new Error("Solana v1 transaction byte length out of range (" + bytes.length + ").");
  }
  if (bytes[0] !== TXV1_VERSION_PREFIX) {
    throw new Error("Expected Solana v1 transaction prefix 0x81.");
  }
  const numRequiredSignatures = bytes[1];
  if (numRequiredSignatures < 1 || numRequiredSignatures > TXV1_MAX_SIGNERS) {
    throw new Error("Invalid Solana v1 signer count (" + numRequiredSignatures + ").");
  }
  const sigTotalBytes = numRequiredSignatures * SIGNATURE_BYTES;
  const messageLength = bytes.length - sigTotalBytes;
  if (messageLength < 42) {
    throw new Error("Truncated Solana v1 transaction.");
  }

  const messageBytes = bytes.slice(0, messageLength);
  const view = new DataView(messageBytes.buffer, messageBytes.byteOffset, messageBytes.byteLength);
  const numReadonlySignedAccounts = messageBytes[2];
  const numReadonlyUnsignedAccounts = messageBytes[3];
  const configMask = view.getUint32(4, true);
  if ((configMask & ~ALLOWED_CONFIG_MASK) !== 0) {
    throw new Error("Unsupported Solana v1 config mask bits.");
  }
  const priorityBits = configMask & CONFIG_PRIORITY_FEE_MASK;
  if (priorityBits === 1 || priorityBits === 2) {
    throw new Error("Invalid Solana v1 priority fee config mask.");
  }
  const recentBlockhash = encodeBase58(messageBytes.subarray(8, 40));
  const numInstructions = messageBytes[40];
  const numStaticAccounts = messageBytes[41];

  if (numInstructions > TXV1_MAX_INSTRUCTIONS) {
    throw new Error("Solana v1 instruction count exceeds 64.");
  }
  if (numStaticAccounts > TXV1_MAX_ACCOUNTS || numRequiredSignatures > numStaticAccounts) {
    throw new Error("Solana v1 static account count invalid.");
  }
  if (numReadonlySignedAccounts > numRequiredSignatures || numReadonlyUnsignedAccounts > numStaticAccounts - numRequiredSignatures) {
    throw new Error("Solana v1 header counts invalid.");
  }

  let offset = 42;
  const accountsEnd = offset + numStaticAccounts * 32;
  if (accountsEnd > messageLength) {
    throw new Error("Truncated Solana v1 static accounts.");
  }
  const staticAccountKeys = [];
  for (let i = 0; i < numStaticAccounts; i++) {
    staticAccountKeys.push(new PublicKey(messageBytes.subarray(offset, offset + 32)));
    offset += 32;
  }

  const config = {};
  if (priorityBits === CONFIG_PRIORITY_FEE_MASK) {
    if (offset + 8 > messageLength) throw new Error("Truncated Solana v1 priorityFeeLamports.");
    config.priorityFeeLamports = view.getBigUint64(offset, true);
    offset += 8;
  }
  if ((configMask & CONFIG_COMPUTE_UNIT_LIMIT_MASK) !== 0) {
    if (offset + 4 > messageLength) throw new Error("Truncated Solana v1 computeUnitLimit.");
    config.computeUnitLimit = view.getUint32(offset, true);
    offset += 4;
  }
  if ((configMask & CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_MASK) !== 0) {
    if (offset + 4 > messageLength) throw new Error("Truncated Solana v1 loadedAccountsDataSizeLimit.");
    config.loadedAccountsDataSizeLimit = view.getUint32(offset, true);
    offset += 4;
  }
  if ((configMask & CONFIG_HEAP_SIZE_MASK) !== 0) {
    if (offset + 4 > messageLength) throw new Error("Truncated Solana v1 heapSize.");
    config.heapSize = view.getUint32(offset, true);
    offset += 4;
  }

  const headersEnd = offset + numInstructions * 4;
  if (headersEnd > messageLength) {
    throw new Error("Truncated Solana v1 instruction headers.");
  }
  const ixHeaders = [];
  for (let i = 0; i < numInstructions; i++) {
    const programAccountIndex = messageBytes[offset++];
    const numInstructionAccounts = messageBytes[offset++];
    const numInstructionDataBytes = view.getUint16(offset, true);
    offset += 2;
    if (programAccountIndex >= numStaticAccounts) {
      throw new Error("Solana v1 instruction program index out of range.");
    }
    ixHeaders.push({ programAccountIndex, numInstructionAccounts, numInstructionDataBytes });
  }

  const instructions = [];
  for (const hdr of ixHeaders) {
    if (offset + hdr.numInstructionAccounts + hdr.numInstructionDataBytes > messageLength) {
      throw new Error("Truncated Solana v1 instruction payload.");
    }
    const accountIndices = Array.from(messageBytes.subarray(offset, offset + hdr.numInstructionAccounts));
    for (const idx of accountIndices) {
      if (idx >= numStaticAccounts) {
        throw new Error("Solana v1 instruction account index out of range.");
      }
    }
    offset += hdr.numInstructionAccounts;
    const data = messageBytes.slice(offset, offset + hdr.numInstructionDataBytes);
    offset += hdr.numInstructionDataBytes;
    instructions.push({
      programAccountIndex: hdr.programAccountIndex,
      accountIndices,
      data,
    });
  }

  if (offset !== messageLength) {
    throw new Error("Unexpected trailing bytes in Solana v1 message.");
  }

  const signatures = [];
  for (let i = 0; i < numRequiredSignatures; i++) {
    const start = messageLength + i * SIGNATURE_BYTES;
    signatures.push(bytes.slice(start, start + SIGNATURE_BYTES));
  }

  return {
    version: 1,
    header: {
      numRequiredSignatures,
      numReadonlySignedAccounts,
      numReadonlyUnsignedAccounts,
    },
    configMask,
    config,
    recentBlockhash,
    staticAccountKeys,
    signerKeys: staticAccountKeys.slice(0, numRequiredSignatures),
    instructions,
    messageBytes,
    signatures,
  };
}

export function signTxV1(txOrCompiled, signers) {
  const parsed = txOrCompiled instanceof Uint8Array ? decodeTxV1(txOrCompiled) : txOrCompiled;
  if (!parsed || !(parsed.messageBytes instanceof Uint8Array) || !Array.isArray(parsed.staticAccountKeys)) {
    throw new Error("Invalid Solana v1 transaction for signing.");
  }
  const numRequiredSignatures = parsed.header?.numRequiredSignatures ?? parsed.messageBytes[1];
  const initialSigs = Array.isArray(parsed.signatures)
    ? parsed.signatures.map((s) => new Uint8Array(s))
    : Array.from({ length: numRequiredSignatures }, () => new Uint8Array(SIGNATURE_BYTES));

  const shim = {
    message: {
      header: { numRequiredSignatures },
      staticAccountKeys: parsed.staticAccountKeys,
      serialize: () => parsed.messageBytes,
    },
    signatures: initialSigs,
  };

  VersionedTransaction.prototype.sign.call(shim, signers);
  const bytes = encodeTxV1(parsed.messageBytes, shim.signatures);
  return {
    ...parsed,
    signatures: shim.signatures,
    bytes,
  };
}

export function verifyAndPreserveTxV1Signatures({
  signedBytes,
  expectedMessageBytes,
  feePayer,
  mintPublicKey,
  expectedMintSignature,
}) {
  if (!(signedBytes instanceof Uint8Array)) {
    throw new Error("Wallet did not return raw Solana v1 transaction bytes.");
  }
  const decoded = decodeTxV1(signedBytes);
  const expectedMsg = toBytes(expectedMessageBytes);
  if (!bytesEqual(decoded.messageBytes, expectedMsg)) {
    throw new Error("Wallet modified the transaction message before signing.");
  }

  const payerPubkey = toPublicKey(feePayer);
  if (!decoded.signerKeys[0] || !decoded.signerKeys[0].equals(payerPubkey)) {
    throw new Error("Fee payer mismatch in signed Solana v1 transaction.");
  }
  const feePayerSig = decoded.signatures[0];
  if (!feePayerSig || feePayerSig.length !== SIGNATURE_BYTES || isAllZero(feePayerSig)) {
    throw new Error("Wallet did not provide a fee-payer signature.");
  }

  const mintPubkey = toPublicKey(mintPublicKey);
  const mintIndex = decoded.signerKeys.findIndex((k) => k.equals(mintPubkey));
  if (mintIndex <= 0) {
    throw new Error("Mint signer slot not found in signed Solana v1 transaction.");
  }

  const mintSig = toBytes(expectedMintSignature);
  if (mintSig.length !== SIGNATURE_BYTES || isAllZero(mintSig)) {
    throw new Error("Expected mint signature is missing or invalid.");
  }

  const finalSignatures = decoded.signatures.map((s) => new Uint8Array(s));
  const walletMintSig = finalSignatures[mintIndex];
  let reattachedMintSignature = false;

  if (bytesEqual(walletMintSig, mintSig)) {
    // Wallet preserved the pre-attached mint signature verbatim.
  } else if (isAllZero(walletMintSig)) {
    // Some wallets strip non-user pre-signatures; safely re-attach the original mint signature.
    finalSignatures[mintIndex] = new Uint8Array(mintSig);
    reattachedMintSignature = true;
  } else {
    throw new Error("Wallet altered the mint signature on the transaction.");
  }

  const bytes = encodeTxV1(decoded.messageBytes, finalSignatures);
  return {
    bytes,
    signatures: finalSignatures,
    signature: encodeBase58(finalSignatures[0]),
    reattachedMintSignature,
  };
}
