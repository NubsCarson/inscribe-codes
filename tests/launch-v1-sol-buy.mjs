import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import BN from "bn.js";
import {
  DEFAULT_CHAIN,
  createWalletStore,
  decodeBase58,
  encodeBase58,
  injectedAdapter,
  listWallets,
  stdAdapter,
  supportsTransactionVersion,
} from "../src/chain/wallets.js";
import {
  DEFAULT_COMPUTE_UNIT_LIMIT,
  DEFAULT_CONFIG_MASK,
  DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  TXV1_MAX_BYTES,
  TXV1_VERSION_PREFIX,
  compileTxV1Message,
  decodeTxV1,
  encodeTxV1,
  parseSolToLamports,
  signTxV1,
  verifyAndPreserveTxV1Signatures,
} from "../src/chain/launch/txv1.js";
import {
  FEE_WALLET,
  IQ_LAUNCH_FEE_LAMPORTS,
  launchOnPump,
  preparePump,
  walletSupportsSolOpeningBuy,
} from "../src/chain/launch/pumpfun.js";

const IQ_URI_126 = "https://gateway.iqlabs.dev/token-meta/" + "3".repeat(88);
const STOCK_MINT = "BLKKYfF41c6xRPrtX1rdYbxLE1xxEdZUnxQsB5hcZ8Nf";

function makeGlobalFixture() {
  return {
    isHolderRewardEnabled: true,
    mayhemModeEnabled: false,
    creatorFeeConfigurable: false,
    initialVirtualTokenReserves: new BN("1073000000000000"),
    initialVirtualSolReserves: new BN("30000000000"),
    initialVirtualQuoteReserves: new BN("30000000000"),
    initialRealTokenReserves: new BN("793100000000000"),
    tokenTotalSupply: new BN("1000000000000000"),
    feeBasisPoints: new BN(95),
    creatorFeeBasisPoints: new BN(30),
    whitelistedQuoteMints: [],
  };
}

function makeFeeConfigFixture() {
  return {
    feeTiers: [
      {
        marketCapLamportsThreshold: new BN(0),
        fees: {
          lpFeeBps: new BN(0),
          protocolFeeBps: new BN(95),
          creatorFeeBps: new BN(30),
        },
      },
    ],
  };
}

function makeStandardWallet({
  name = "FixtureWallet",
  keypair = Keypair.generate(),
  walletChains = [DEFAULT_CHAIN],
  accountChains = [DEFAULT_CHAIN],
  signVersions = ["legacy", 0, 1],
  sendVersions = ["legacy", 0, 1],
  includeSign = true,
  includeSend = true,
  onSign = null,
  onSend = null,
} = {}) {
  const account = {
    address: keypair.publicKey.toBase58(),
    publicKey: keypair.publicKey.toBytes(),
    ...(accountChains !== undefined ? { chains: accountChains } : {}),
  };
  const features = {
    "standard:connect": {
      version: "1.0.0",
      connect: async () => ({ accounts: [account] }),
    },
    "standard:disconnect": {
      version: "1.0.0",
      disconnect: async () => {},
    },
  };
  if (includeSign) {
    features["solana:signTransaction"] = {
      version: "1.0.0",
      supportedTransactionVersions: signVersions,
      signTransaction: async (input) => {
        if (onSign) return [await onSign(input, keypair)];
        const signed = signTxV1(input.transaction, [keypair]);
        return [{ signedTransaction: signed.bytes }];
      },
    };
  }
  if (includeSend) {
    features["solana:signAndSendTransaction"] = {
      version: "1.0.0",
      supportedTransactionVersions: sendVersions,
      signAndSendTransaction: async (input) => {
        if (onSend) return [await onSend(input, keypair)];
        const signed = signTxV1(input.transaction, [keypair]);
        return [{ signature: signed.signatures[0] }];
      },
    };
  }
  return { name, chains: walletChains, accounts: [account], features };
}

test("wallets.js pure-JS base58 codec handles 32B pubkeys, 64B signatures, and leading zeros", () => {
  assert.equal(encodeBase58(new Uint8Array(0)), "");
  assert.deepEqual(decodeBase58(""), new Uint8Array(0));

  for (let i = 0; i < 5; i++) {
    const kp = Keypair.generate();
    const encoded = encodeBase58(kp.publicKey.toBytes());
    assert.equal(encoded, kp.publicKey.toBase58());
    assert.deepEqual(decodeBase58(encoded), kp.publicKey.toBytes());
  }

  const sig64 = new Uint8Array(64);
  sig64[0] = 0;
  sig64[1] = 0;
  for (let i = 2; i < 64; i++) sig64[i] = (i * 37 + 11) & 0xff;
  const sigStr = encodeBase58(sig64);
  assert.ok(sigStr.startsWith("11"));
  assert.ok(!sigStr.includes(","));
  assert.deepEqual(decodeBase58(sigStr), sig64);

  const allZero64 = new Uint8Array(64);
  assert.equal(encodeBase58(allZero64), "1".repeat(64));
  assert.deepEqual(decodeBase58("1".repeat(64)), allZero64);

  const allFF64 = new Uint8Array(64).fill(0xff);
  assert.deepEqual(decodeBase58(encodeBase58(allFF64)), allFF64);

  assert.throws(() => decodeBase58("0OIl"), /Invalid base58/);
});

test("wallets.js stdAdapter verifies account and target chain (never chains[0]) and decodes 64B signatures", async () => {
  const kp = Keypair.generate();
  const seenChains = [];
  const fakeSigBytes = new Uint8Array(64);
  fakeSigBytes[0] = 0;
  for (let i = 1; i < 64; i++) fakeSigBytes[i] = i;

  const multiChainWallet = makeStandardWallet({
    keypair: kp,
    walletChains: ["solana:devnet", "solana:mainnet"],
    accountChains: ["solana:devnet", "solana:mainnet"],
    onSign: async (input, signer) => {
      seenChains.push(input.chain);
      const signed = signTxV1(input.transaction, [signer]);
      return { signedTransaction: signed.bytes };
    },
    onSend: async (input) => {
      seenChains.push(input.chain);
      return { signature: fakeSigBytes };
    },
  });

  const adapter = stdAdapter(multiChainWallet);
  await adapter.connect();

  const blockhash = Keypair.generate().publicKey.toBase58();
  const compiled = compileTxV1Message({
    payerKey: kp.publicKey,
    recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: FEE_WALLET, lamports: 1000 })],
  });
  const unsignedV1 = encodeTxV1(compiled.messageBytes, compiled.signatures);

  // Raw Uint8Array txv1 must return Uint8Array without crashing in VersionedTransaction.deserialize.
  const signedOut = await adapter.signTransaction(unsignedV1);
  assert.ok(signedOut instanceof Uint8Array);
  assert.equal(signedOut[0], TXV1_VERSION_PREFIX);
  assert.equal(seenChains[0], "solana:mainnet");

  // 64-byte Uint8Array signature must decode cleanly as base58 (not comma-joined numbers).
  const sentOut = await adapter.signAndSendTransaction(unsignedV1);
  assert.equal(sentOut.signature, encodeBase58(fakeSigBytes));
  assert.ok(!sentOut.signature.includes(","));
  assert.equal(seenChains[1], "solana:mainnet");

  // Devnet-only account must fail with a clear mainnet error.
  const devnetOnly = makeStandardWallet({
    keypair: kp,
    walletChains: ["solana:devnet"],
    accountChains: ["solana:devnet"],
  });
  const devnetAdapter = stdAdapter(devnetOnly);
  await assert.rejects(devnetAdapter.connect(), /mainnet/i);

  // Overridable target chain for tests works cleanly.
  const testChainAdapter = stdAdapter(devnetOnly, { chain: "solana:devnet" });
  await testChainAdapter.connect();
  assert.equal(testChainAdapter.publicKey.toBase58(), kp.publicKey.toBase58());

  // Omitted account.chains falls back to w.chains; explicit empty account.chains does NOT.
  const omittedChainsAdapter = stdAdapter(makeStandardWallet({
    keypair: kp,
    walletChains: ["solana:mainnet"],
    accountChains: undefined,
  }));
  await omittedChainsAdapter.connect();
  assert.equal(omittedChainsAdapter.publicKey.toBase58(), kp.publicKey.toBase58());

  const emptyChainsAdapter = stdAdapter(makeStandardWallet({
    keypair: kp,
    walletChains: ["solana:mainnet"],
    accountChains: [],
  }));
  await assert.rejects(emptyChainsAdapter.connect(), /mainnet/i);

  // Mismatched adapter.account vs adapter.publicKey fails before signing.
  adapter.publicKey = Keypair.generate().publicKey;
  await assert.rejects(adapter.signTransaction(unsignedV1), /does not match/);
});

test("wallets.js prefers Wallet Standard over legacy injected Phantom and migrates restore() from inj:Phantom", async () => {
  const stdKp = Keypair.generate();
  const injKp = Keypair.generate();
  const stdPhantom = makeStandardWallet({ name: "Phantom", keypair: stdKp });
  const injectedPhantom = {
    publicKey: injKp.publicKey,
    connect: async () => {},
    signTransaction: async (tx) => tx,
    signAndSendTransaction: async () => ({ signature: "1".repeat(64) }),
  };

  const discovered = listWallets({
    registeredWallets: [stdPhantom],
    win: { phantom: { solana: injectedPhantom } },
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].id, "std:Phantom");
  assert.equal(discovered[0].supportsTransactionVersion(1), true);

  // Fallback to injected Phantom when no Wallet Standard registration matches.
  const fallbackOnly = listWallets({
    registeredWallets: [],
    win: { phantom: { solana: injectedPhantom } },
  });
  assert.equal(fallbackOnly.length, 1);
  assert.equal(fallbackOnly[0].id, "inj:Phantom");
  assert.equal(fallbackOnly[0].supportsTransactionVersion(1), false);

  // Store restore() falls back by name when ic_wallet held "inj:Phantom".
  const mem = new Map([["ic_wallet", "inj:Phantom"]]);
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };
  const store = createWalletStore({ win: { phantom: { solana: injectedPhantom } }, storage });
  store.register(stdPhantom);
  const restored = await store.restore();
  assert.ok(restored);
  assert.equal(restored.id, "std:Phantom");
  assert.equal(restored.publicKey.toBase58(), stdKp.publicKey.toBase58());
  assert.equal(mem.get("ic_wallet"), "std:Phantom");
});

test("Strict v1 version advertisement checks require === 1 and differentiate features and injected providers", () => {
  const v1Both = stdAdapter(makeStandardWallet({ signVersions: ["legacy", 0, 1], sendVersions: new Set([0, 1]) }));
  assert.equal(supportsTransactionVersion(v1Both, 1, "signTransaction"), true);
  assert.equal(supportsTransactionVersion(v1Both, 1, "signAndSendTransaction"), true);
  assert.equal(walletSupportsSolOpeningBuy(v1Both), true);

  const v1SignOnly = stdAdapter(makeStandardWallet({ signVersions: [0, 1], sendVersions: ["legacy", 0] }));
  assert.equal(supportsTransactionVersion(v1SignOnly, 1, "signTransaction"), true);
  assert.equal(supportsTransactionVersion(v1SignOnly, 1, "signAndSendTransaction"), false);
  assert.equal(walletSupportsSolOpeningBuy(v1SignOnly), true);

  const v1SendOnly = stdAdapter(makeStandardWallet({ signVersions: ["legacy", 0], sendVersions: [1] }));
  assert.equal(supportsTransactionVersion(v1SendOnly, 1, "signTransaction"), false);
  assert.equal(supportsTransactionVersion(v1SendOnly, 1, "signAndSendTransaction"), true);
  assert.equal(walletSupportsSolOpeningBuy(v1SendOnly), true);

  const v0Only = stdAdapter(makeStandardWallet({ signVersions: ["legacy", 0], sendVersions: ["legacy", 0] }));
  assert.equal(walletSupportsSolOpeningBuy(v0Only), false);

  // String "1" or boolean true must NOT satisfy strict === 1.
  const looseVersions = stdAdapter(makeStandardWallet({ signVersions: ["1", true], sendVersions: ["1"] }));
  assert.equal(walletSupportsSolOpeningBuy(looseVersions), false);

  const legacyInjected = injectedAdapter({
    publicKey: Keypair.generate().publicKey,
    connect: async () => {},
    signTransaction: async (tx) => tx,
    signAndSendTransaction: async () => ({ signature: "1".repeat(64) }),
  }, "Legacy");
  assert.equal(walletSupportsSolOpeningBuy(legacyInjected), false);

  const v1Injected = injectedAdapter({
    publicKey: Keypair.generate().publicKey,
    supportedTransactionVersions: [0, 1],
    connect: async () => {},
    signTransaction: async (tx) => tx,
  }, "V1Injected");
  assert.equal(walletSupportsSolOpeningBuy(v1Injected), true);
});

test("txv1 parseSolToLamports avoids float drift and rejects invalid, negative, scientific, and >9-decimal inputs", () => {
  assert.equal(parseSolToLamports(""), 0n);
  assert.equal(parseSolToLamports(undefined), 0n);
  assert.equal(parseSolToLamports("0"), 0n);
  assert.equal(parseSolToLamports("0.000000000"), 0n);
  assert.equal(parseSolToLamports("0.29"), 290_000_000n);
  assert.equal(parseSolToLamports("0.069"), 69_000_000n);
  assert.equal(parseSolToLamports("0.000000001"), 1n);
  assert.equal(parseSolToLamports(".01"), 10_000_000n);
  assert.equal(parseSolToLamports("123.456789012"), 123_456_789_012n);

  for (const bad of ["-0.01", "-0", "+0.01", "NaN", "Infinity", "1e-5", "1E2", "0.0000000001", "1.0000000000", "abc", ".", "1.", "1.2.3", NaN, -1, Infinity, 1e-7]) {
    assert.throws(() => parseSolToLamports(bad), /SOL|decimal|Scientific|non-negative/i, `expected reject for ${String(bad)}`);
  }
});

test("txv1 compiler enforces limits and verifyAndPreserveTxV1Signatures handles preserved, zeroed, tampered, and modified bytes", () => {
  const payer = Keypair.generate();
  const mint = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  const programId = Keypair.generate().publicKey;

  // > 64 accounts rejected.
  const tooManyAccountsIx = new TransactionInstruction({
    programId,
    keys: Array.from({ length: 64 }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false })),
    data: new Uint8Array([1]),
  });
  assert.throws(
    () => compileTxV1Message({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [tooManyAccountsIx] }),
    /64 static accounts/
  );

  // > 64 instructions rejected.
  const singleIx = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: FEE_WALLET, lamports: 1 });
  assert.throws(
    () => compileTxV1Message({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: Array.from({ length: 65 }, () => singleIx) }),
    /64 instructions/
  );

  // > 4096 bytes rejected.
  const hugeDataIx = new TransactionInstruction({
    programId,
    keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }],
    data: new Uint8Array(4050),
  });
  assert.throws(
    () => compileTxV1Message({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [hugeDataIx] }),
    /4,096/
  );

  // Mint signature preservation tests.
  const twoSignerIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: mint.publicKey, isSigner: true, isWritable: true },
    ],
    data: new Uint8Array([7, 8, 9]),
  });
  const compiled = compileTxV1Message({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [twoSignerIx] });
  const partial = signTxV1(compiled, [mint]);
  const mintIdx = compiled.signerKeys.findIndex((k) => k.equals(mint.publicKey));
  const mintSig = partial.signatures[mintIdx];

  // Case 1: Wallet signs and preserves mint sig verbatim.
  const full = signTxV1(partial.bytes, [payer]);
  const preserved = verifyAndPreserveTxV1Signatures({
    signedBytes: full.bytes,
    expectedMessageBytes: compiled.messageBytes,
    feePayer: payer.publicKey,
    mintPublicKey: mint.publicKey,
    expectedMintSignature: mintSig,
  });
  assert.equal(preserved.reattachedMintSignature, false);
  assert.deepEqual(preserved.bytes, full.bytes);

  // Case 2: Wallet signs fee payer and zeroes non-user mint slot -> safely re-attached.
  const zeroedMintSigs = [full.signatures[0], new Uint8Array(64)];
  const zeroedMintBytes = encodeTxV1(compiled.messageBytes, zeroedMintSigs);
  const reattached = verifyAndPreserveTxV1Signatures({
    signedBytes: zeroedMintBytes,
    expectedMessageBytes: compiled.messageBytes,
    feePayer: payer.publicKey,
    mintPublicKey: mint.publicKey,
    expectedMintSignature: mintSig,
  });
  assert.equal(reattached.reattachedMintSignature, true);
  assert.deepEqual(reattached.bytes, full.bytes);

  // Case 3: Wallet tampers with mint sig using different non-zero bytes -> rejected!
  const tamperedMintSig = new Uint8Array(mintSig);
  tamperedMintSig[0] ^= 0xff;
  const tamperedBytes = encodeTxV1(compiled.messageBytes, [full.signatures[0], tamperedMintSig]);
  assert.throws(
    () => verifyAndPreserveTxV1Signatures({
      signedBytes: tamperedBytes,
      expectedMessageBytes: compiled.messageBytes,
      feePayer: payer.publicKey,
      mintPublicKey: mint.publicKey,
      expectedMintSignature: mintSig,
    }),
    /altered the mint signature/
  );

  // Case 4: Wallet modifies message bytes -> rejected!
  const modifiedMsg = new Uint8Array(compiled.messageBytes);
  modifiedMsg[modifiedMsg.length - 1] ^= 0x01;
  const modifiedTxBytes = encodeTxV1(modifiedMsg, full.signatures);
  assert.throws(
    () => verifyAndPreserveTxV1Signatures({
      signedBytes: modifiedTxBytes,
      expectedMessageBytes: compiled.messageBytes,
      feePayer: payer.publicKey,
      mintPublicKey: mint.publicKey,
      expectedMintSignature: mintSig,
    }),
    /modified the transaction message/
  );

  // Case 5: Wallet leaves fee-payer signature all-zero -> rejected!
  const unsignedPayerBytes = encodeTxV1(compiled.messageBytes, [new Uint8Array(64), mintSig]);
  assert.throws(
    () => verifyAndPreserveTxV1Signatures({
      signedBytes: unsignedPayerBytes,
      expectedMessageBytes: compiled.messageBytes,
      feePayer: payer.publicKey,
      mintPublicKey: mint.publicKey,
      expectedMintSignature: mintSig,
    }),
    /fee-payer signature/
  );
});

test("launchOnPump executes SOL opening buy via txv1 signTransaction (intact + zeroed mint sig) and max 32B/13B + 126B URI", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => makeGlobalFixture());
  mock.method(OnlinePumpSdk.prototype, "fetchFeeConfig", async () => makeFeeConfigFixture());

  const userKp = Keypair.generate();
  for (const mode of ["preserve", "reattach-zeroed", "max-length"]) {
    const rpcCalls = [];
    const blockhash = Keypair.generate().publicKey.toBase58();
    const connection = {
      getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 500 }),
      rpcRequest: async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "simulateTransaction") {
          assert.equal(params[1].encoding, "base64");
          assert.equal(params[1].sigVerify, false);
          assert.equal(params[1].replaceRecentBlockhash, false);
          assert.equal(params[1].commitment, "confirmed");
          const raw = new Uint8Array(Buffer.from(params[0], "base64"));
          assert.equal(raw[0], TXV1_VERSION_PREFIX);
          assert.ok(raw.length <= TXV1_MAX_BYTES);
          const dec = decodeTxV1(raw);
          assert.equal(dec.configMask, DEFAULT_CONFIG_MASK);
          assert.equal(dec.config.computeUnitLimit, DEFAULT_COMPUTE_UNIT_LIMIT);
          assert.equal(dec.config.loadedAccountsDataSizeLimit, DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT);
          // Verify last instruction is exact 69,000,000 lamport transfer to FEE_WALLET.
          const feeIx = dec.instructions.at(-1);
          const destKey = dec.staticAccountKeys[feeIx.accountIndices[1]];
          assert.equal(destKey.toBase58(), FEE_WALLET.toBase58());
          const lamports = new DataView(feeIx.data.buffer, feeIx.data.byteOffset, feeIx.data.byteLength).getBigUint64(4, true);
          assert.equal(lamports, BigInt(IQ_LAUNCH_FEE_LAMPORTS));
          return { result: { value: { err: null, logs: [] } } };
        }
        if (method === "sendTransaction") {
          assert.equal(params[1].encoding, "base64");
          assert.equal(params[1].preflightCommitment, "confirmed");
          const raw = new Uint8Array(Buffer.from(params[0], "base64"));
          const dec = decodeTxV1(raw);
          assert.equal(dec.signatures.length, 2);
          assert.ok(dec.signatures[0].some((b) => b !== 0));
          assert.ok(dec.signatures[1].some((b) => b !== 0));
          return { result: encodeBase58(dec.signatures[0]) };
        }
        throw new Error("unexpected RPC " + method);
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    };

    const wallet = stdAdapter(makeStandardWallet({
      keypair: userKp,
      signVersions: ["legacy", 0, 1],
      sendVersions: ["legacy", 0],
      onSign: async (input, signer) => {
        const signed = signTxV1(input.transaction, [signer]);
        if (mode === "reattach-zeroed") {
          return { signedTransaction: encodeTxV1(signed.messageBytes, [signed.signatures[0], new Uint8Array(64)]) };
        }
        return { signedTransaction: signed.bytes };
      },
    }));
    await wallet.connect();

    const terms = await preparePump(connection, "");
    const name = mode === "max-length" ? "N".repeat(32) : "Local QA";
    const symbol = mode === "max-length" ? "S".repeat(13) : "QA";
    const out = await launchOnPump({
      connection,
      wallet,
      name,
      symbol,
      uri: IQ_URI_126,
      terms,
      initialBuy: "0.01",
    });

    assert.equal(decodeBase58(out.sig).length, 64);
    assert.deepEqual(rpcCalls.map((c) => c.method), ["simulateTransaction", "sendTransaction"]);
    if (mode === "max-length") {
      const sentBytes = Buffer.from(rpcCalls[1].params[0], "base64");
      assert.ok(sentBytes.length <= TXV1_MAX_BYTES);
      assert.ok(sentBytes.length > 1232, "expected max-length txv1 to exceed v0 1,232B packet size");
    }
  }
});

test("launchOnPump supports signAndSendTransaction-only v1 wallets and decodes 64B Uint8Array signature", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => makeGlobalFixture());
  mock.method(OnlinePumpSdk.prototype, "fetchFeeConfig", async () => makeFeeConfigFixture());

  const userKp = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  let expectedSigBase58 = null;
  const rpcCalls = [];

  const connection = {
    getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 500 }),
    rpcRequest: async (method, params) => {
      rpcCalls.push(method);
      if (method === "simulateTransaction") return { result: { value: { err: null, logs: [] } } };
      throw new Error("should not broadcast via sendTransaction when wallet uses signAndSendTransaction");
    },
    confirmTransaction: async ({ signature }) => {
      assert.equal(signature, expectedSigBase58);
      return { value: { err: null } };
    },
  };

  const wallet = stdAdapter(makeStandardWallet({
    keypair: userKp,
    includeSign: false,
    sendVersions: [0, 1],
    onSend: async (input, signer) => {
      assert.ok(input.transaction instanceof Uint8Array);
      assert.equal(input.transaction[0], TXV1_VERSION_PREFIX);
      const signed = signTxV1(input.transaction, [signer]);
      expectedSigBase58 = encodeBase58(signed.signatures[0]);
      return { signature: signed.signatures[0] };
    },
  }));
  await wallet.connect();

  const terms = await preparePump(connection, "");
  const out = await launchOnPump({
    connection,
    wallet,
    name: "Local QA",
    symbol: "QA",
    uri: IQ_URI_126,
    terms,
    initialBuy: "0.01",
  });

  assert.equal(out.sig, expectedSigBase58);
  assert.deepEqual(rpcCalls, ["simulateTransaction"]);
});

test("launchOnPump refuses unsupported wallets, stock nonzero buys, dust buys, failed simulation, and user cancel", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => makeGlobalFixture());
  mock.method(OnlinePumpSdk.prototype, "fetchFeeConfig", async () => makeFeeConfigFixture());
  mock.method(OnlinePumpSdk.prototype, "resolveQuoteMint", async () => ({
    decimals: 8,
    quoteTokenProgram: new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
  }));

  const userKp = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  let rpcCount = 0;
  let walletCalls = 0;

  const baseConn = {
    getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 500 }),
    rpcRequest: async () => { rpcCount++; return { result: { value: { err: null, logs: [] } } }; },
    confirmTransaction: async () => ({ value: { err: null } }),
  };

  const solTerms = await preparePump(baseConn, "");
  const stockTerms = await preparePump(baseConn, STOCK_MINT);

  // 1. Unsupported v0-only wallet hard refused (never silently drops or splits).
  const v0Wallet = stdAdapter(makeStandardWallet({
    keypair: userKp,
    signVersions: ["legacy", 0],
    sendVersions: ["legacy", 0],
    onSign: async () => { walletCalls++; throw new Error("must not call"); },
    onSend: async () => { walletCalls++; throw new Error("must not call"); },
  }));
  await v0Wallet.connect();

  await assert.rejects(
    launchOnPump({ connection: baseConn, wallet: v0Wallet, name: "QA", symbol: "QA", uri: IQ_URI_126, terms: solTerms, initialBuy: "0.01" }),
    /v1 transaction support/i
  );
  assert.equal(rpcCount, 0);
  assert.equal(walletCalls, 0);

  // 2. Stock pair nonzero buy refused even on v1-capable wallet.
  const v1Wallet = stdAdapter(makeStandardWallet({
    keypair: userKp,
    signVersions: [0, 1],
    sendVersions: [0, 1],
    onSign: async (input, signer) => { walletCalls++; return { signedTransaction: signTxV1(input.transaction, [signer]).bytes }; },
  }));
  await v1Wallet.connect();

  await assert.rejects(
    launchOnPump({ connection: baseConn, wallet: v1Wallet, name: "QA", symbol: "QA", uri: IQ_URI_126, terms: stockTerms, initialBuy: "0.01" }),
    /only available for the SOL pair/i
  );
  assert.equal(rpcCount, 0);
  assert.equal(walletCalls, 0);

  // 3. Dust buy producing 0 tokens rejected before RPC simulation / wallet signing.
  await assert.rejects(
    launchOnPump({ connection: baseConn, wallet: v1Wallet, name: "QA", symbol: "QA", uri: IQ_URI_126, terms: solTerms, initialBuy: "0.000000001" }),
    /too small/i
  );
  assert.equal(rpcCount, 0);
  assert.equal(walletCalls, 0);

  // 4. Failed simulation stops before wallet approval.
  const failSimConn = {
    ...baseConn,
    rpcRequest: async (method) => {
      if (method === "simulateTransaction") {
        return { result: { value: { err: { InstructionError: [1, { Custom: 6002 }] }, logs: ["Program log: Error Message: SlippageExceeded"] } } };
      }
      throw new Error("must not send after failed simulation");
    },
  };
  await assert.rejects(
    launchOnPump({ connection: failSimConn, wallet: v1Wallet, name: "QA", symbol: "QA", uri: IQ_URI_126, terms: solTerms, initialBuy: "0.01" }),
    /simulation failed.*SlippageExceeded/i
  );
  assert.equal(walletCalls, 0);

  // 5. User cancel propagates without broadcast or confirm.
  let sendsAfterCancel = 0;
  const cancelConn = {
    ...baseConn,
    rpcRequest: async (method) => {
      if (method === "simulateTransaction") return { result: { value: { err: null, logs: [] } } };
      sendsAfterCancel++;
      return { result: "1".repeat(64) };
    },
  };
  const cancelWallet = stdAdapter(makeStandardWallet({
    keypair: userKp,
    signVersions: [0, 1],
    onSign: async () => { throw new Error("User rejected the request."); },
  }));
  await cancelWallet.connect();
  await assert.rejects(
    launchOnPump({ connection: cancelConn, wallet: cancelWallet, name: "QA", symbol: "QA", uri: IQ_URI_126, terms: solTerms, initialBuy: "0.01" }),
    /User rejected/i
  );
  assert.equal(sendsAfterCancel, 0);
});

test("launchOnPump keeps zero buys on v0 path even with a v1-capable wallet", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => makeGlobalFixture());

  const userKp = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  let v0SimCount = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 500 }),
    simulateTransaction: async (tx) => {
      assert.ok(tx instanceof VersionedTransaction);
      assert.equal(tx.version, 0);
      v0SimCount++;
      return { value: { err: null } };
    },
    rpcRequest: async () => { throw new Error("zero buy must not use v1 JSON-RPC path"); },
    confirmTransaction: async () => ({ value: { err: null } }),
  };

  const v1Wallet = stdAdapter(makeStandardWallet({
    keypair: userKp,
    signVersions: [0, 1],
    sendVersions: [0, 1],
    onSend: async () => ({ signature: new Uint8Array(64).fill(9) }),
  }));
  await v1Wallet.connect();

  const terms = await preparePump(connection, "");
  for (const zeroVal of ["", "0", "0.000000000", undefined]) {
    await launchOnPump({
      connection,
      wallet: v1Wallet,
      name: "ZeroBuy",
      symbol: "ZERO",
      uri: IQ_URI_126,
      terms,
      initialBuy: zeroVal,
    });
  }
  assert.equal(v0SimCount, 4);
});

test("launchOnPump handles lost confirmation: recovers confirmed tx, surfaces on-chain err, or preserves signature on unknown status", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => makeGlobalFixture());
  mock.method(OnlinePumpSdk.prototype, "fetchFeeConfig", async () => makeFeeConfigFixture());

  const userKp = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  const wallet = stdAdapter(makeStandardWallet({ keypair: userKp, signVersions: [0, 1] }));
  await wallet.connect();

  async function runWithStatus(statusValue) {
    let statusCalls = 0;
    let broadcastSig = null;
    const connection = {
      getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 500 }),
      rpcRequest: async (method, params) => {
        if (method === "simulateTransaction") return { result: { value: { err: null, logs: [] } } };
        if (method === "sendTransaction") {
          const dec = decodeTxV1(new Uint8Array(Buffer.from(params[0], "base64")));
          broadcastSig = encodeBase58(dec.signatures[0]);
          return { result: broadcastSig };
        }
        throw new Error("unexpected " + method);
      },
      confirmTransaction: async () => { throw new Error("block height exceeded"); },
      getSignatureStatuses: async (sigs) => {
        statusCalls++;
        assert.deepEqual(sigs, [broadcastSig]);
        return { value: [statusValue] };
      },
    };
    const terms = await preparePump(connection, "");
    const promise = launchOnPump({
      connection,
      wallet,
      name: "LostConfirm",
      symbol: "LC",
      uri: IQ_URI_126,
      terms,
      initialBuy: "0.01",
    });
    return { promise, getStatusCalls: () => statusCalls, getSig: () => broadcastSig };
  }

  // Case 1: Confirmed with err: null -> recovers cleanly!
  const recovered = await runWithStatus({ confirmationStatus: "confirmed", err: null });
  const res = await recovered.promise;
  assert.equal(res.sig, recovered.getSig());
  assert.equal(recovered.getStatusCalls(), 1);

  // Case 2: On-chain failure -> throws on-chain error with signature!
  const failed = await runWithStatus({ confirmationStatus: "confirmed", err: { InsufficientFundsForFee: {} } });
  await assert.rejects(failed.promise, (err) => {
    assert.match(err.message, /failed on-chain/i);
    assert.ok(err.message.includes(failed.getSig()));
    return true;
  });
  assert.equal(failed.getStatusCalls(), 1);

  // Case 3: Unknown/missing status -> preserves exact signature in Check transaction error!
  const unknown = await runWithStatus(null);
  await assert.rejects(unknown.promise, (err) => {
    assert.match(err.message, /Check transaction .* before retrying/);
    assert.ok(err.message.includes(unknown.getSig()));
    return true;
  });
  assert.equal(unknown.getStatusCalls(), 1);
});
