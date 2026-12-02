// Build the selected launch locally with Pump's SDK. No transaction-builder
// service supplies instructions for the connected wallet to sign.
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import {
  OnlinePumpSdk,
  PUMP_SDK,
  getBuyV3TokenAmountFromQuoteAmount,
  newBondingCurve,
} from "@pump-fun/pump-sdk";
import { SOL_MINT } from "./options.js";
import { normalizeSignatureBase58, supportsTransactionVersion } from "../wallets.js";
import {
  DEFAULT_COMPUTE_UNIT_LIMIT,
  DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  compileTxV1Message,
  parseSolToLamports,
  signTxV1,
  verifyAndPreserveTxV1Signatures,
} from "./txv1.js";

export const FEE_WALLET = new PublicKey("5eCDJGbuS1k5ELso8h6fnMVEJpjmrCHoX1sS92Txa9Rh");
export const IQ_LAUNCH_FEE_LAMPORTS = 69_000_000;
const SOL = new PublicKey(SOL_MINT);
const PACKET_BYTES = 1232;

export function walletSupportsSolOpeningBuy(wallet) {
  return Boolean(
    supportsTransactionVersion(wallet, 1, "signTransaction") ||
    supportsTransactionVersion(wallet, 1, "signAndSendTransaction")
  );
}

export async function preparePump(connection, pair) {
  const online = new OnlinePumpSdk(connection);
  const quoteMint = pair ? new PublicKey(pair) : SOL;
  const [global, quote] = await Promise.all([
    online.fetchGlobal(),
    pair ? online.resolveQuoteMint(quoteMint) : null,
  ]);
  if (!global.isHolderRewardEnabled) throw new Error("Pump has disabled holder rewards.");
  return {
    quoteMint,
    quoteTokenProgram: quote?.quoteTokenProgram,
    pumpQuote: quote?.pumpQuote?.accounts,
    holderReward: true,
    mayhemMode: false,
  };
}

function packetFits(message) {
  try {
    return new VersionedTransaction(message).serialize().length <= PACKET_BYTES;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function rpcJson(connection, method, params) {
  let payload;
  if (typeof connection.rpcRequest === "function") {
    payload = await connection.rpcRequest(method, params);
  } else if (typeof connection._rpcRequest === "function") {
    payload = await connection._rpcRequest(method, params);
  } else if (typeof connection.rpcEndpoint === "string") {
    const res = await fetch(connection.rpcEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) throw new Error("Solana RPC HTTP " + res.status + " on " + method + ".");
    payload = await res.json();
  } else {
    throw new Error("Connection cannot invoke JSON-RPC method " + method + ".");
  }
  if (payload && typeof payload === "object" && payload.error) {
    const msg = payload.error.message || JSON.stringify(payload.error);
    throw new Error("Solana RPC " + method + " failed: " + msg);
  }
  return payload && typeof payload === "object" && "result" in payload ? payload.result : payload;
}

async function confirmOrRecover(connection, sig, block) {
  let onChainErr = null;
  try {
    const { value: confirmed } = await connection.confirmTransaction({ signature: sig, ...block }, "confirmed");
    if (confirmed?.err) {
      onChainErr = confirmed.err;
    } else {
      return;
    }
  } catch (error) {
    if (typeof connection.getSignatureStatuses === "function") {
      let status = null;
      try {
        const res = await connection.getSignatureStatuses([sig]);
        status = res?.value?.[0] ?? null;
      } catch (statusError) {
        status = null;
      }
      if (status) {
        if (status.err) {
          throw new Error("Transaction failed on-chain (" + sig + "): " + JSON.stringify(status.err));
        }
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
          return;
        }
      }
    }
    throw new Error("Check transaction " + sig + " before retrying: " + error.message);
  }
  if (onChainErr) {
    throw new Error("Transaction failed on-chain (" + sig + "): " + JSON.stringify(onChainErr));
  }
}

function simulationErrorMessage(value) {
  const logLine = value?.logs?.findLast((line) => line.includes("Error Message"));
  return "Pump launch simulation failed: " + (logLine || JSON.stringify(value?.err ?? value));
}

export async function launchOnPump({
  connection,
  wallet,
  name,
  symbol,
  uri,
  terms,
  initialBuy,
  options,
  draft = {},
  onStep = () => {},
}) {
  if (!wallet || !wallet.publicKey) {
    throw new Error("Connect a Solana wallet before launching.");
  }
  const rawInitialBuy = initialBuy !== undefined ? initialBuy : options?.initialBuy;
  const buyLamports = parseSolToLamports(rawInitialBuy);
  const quoteMint = terms?.quoteMint ? new PublicKey(terms.quoteMint) : SOL;
  const isSolPair = quoteMint.equals(SOL);

  const user = wallet.publicKey;
  const mint = (draft.mint ??= Keypair.generate());
  const params = { ...terms, quoteMint, name, symbol, uri, mint: mint.publicKey, creator: user, user };

  if (buyLamports === 0n) {
    const instructions = [
      await PUMP_SDK.createV2Instruction(params),
      SystemProgram.transfer({ fromPubkey: user, toPubkey: FEE_WALLET, lamports: IQ_LAUNCH_FEE_LAMPORTS }),
    ];
    const block = await connection.getLatestBlockhash();
    const compiled = new TransactionMessage({
      payerKey: user,
      recentBlockhash: block.blockhash,
      instructions,
    }).compileToV0Message();
    if (!packetFits(compiled)) {
      throw new Error("This launch exceeds Solana's transaction size limit. Try a shorter name or symbol.");
    }
    const tx = new VersionedTransaction(compiled);
    tx.sign([mint]);
    onStep("checking the launch before wallet approval");
    const { value } = await connection.simulateTransaction(tx);
    if (value.err) throw new Error(simulationErrorMessage(value));

    onStep("approve the transaction in your wallet");
    const sent = await wallet.signAndSendTransaction(tx);
    const sig = sent?.signature || sent;
    onStep("confirming on solana");
    await confirmOrRecover(connection, sig, block);
    return { mint: mint.publicKey.toBase58(), sig };
  }

  // Nonzero opening buy path: SOL pair + explicit wallet txv1 advertisement only.
  // Never drop or split an opening buy into a separate transaction.
  if (!isSolPair) {
    throw new Error("Opening buys on Solana are only available for the SOL pair.");
  }
  const canSignV1 = supportsTransactionVersion(wallet, 1, "signTransaction");
  const canSendV1 = supportsTransactionVersion(wallet, 1, "signAndSendTransaction");
  if (!canSignV1 && !canSendV1) {
    throw new Error(
      "Your wallet does not advertise Solana v1 transaction support, which is required for an atomic SOL opening buy. Clear the opening buy to launch with v0, or switch to a v1-capable wallet."
    );
  }

  const online = new OnlinePumpSdk(connection);
  const [global, feeConfig] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig()]);
  if (!global.isHolderRewardEnabled) {
    throw new Error("Pump has disabled holder rewards.");
  }
  const BN = global.tokenTotalSupply.constructor;
  const bondingCurve = newBondingCurve(global, SOL, undefined, new BN(0), true);
  bondingCurve.creator = user;
  const quoteAmount = new BN(buyLamports.toString());
  const amount = getBuyV3TokenAmountFromQuoteAmount({
    global,
    feeConfig,
    mintSupply: global.tokenTotalSupply,
    bondingCurve,
    amount: quoteAmount,
    curveBaseTokenBalance: global.tokenTotalSupply,
  });
  if (!amount || BigInt(amount.toString()) <= 0n) {
    throw new Error("Opening buy amount is too small to purchase any tokens.");
  }

  const buyInstructions = await PUMP_SDK.buyExactQuoteInV3Instructions({
    ...params,
    bondingCurve,
    amount,
    quoteAmount,
    slippage: 0,
    associatedUserAccountInfo: null,
  });
  const instructions = [
    await PUMP_SDK.createV2Instruction(params),
    ...buyInstructions,
    SystemProgram.transfer({ fromPubkey: user, toPubkey: FEE_WALLET, lamports: IQ_LAUNCH_FEE_LAMPORTS }),
  ];

  const block = await connection.getLatestBlockhash();
  const compiled = compileTxV1Message({
    payerKey: user,
    recentBlockhash: block.blockhash,
    instructions,
    computeUnitLimit: DEFAULT_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: DEFAULT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  });
  const partiallySigned = signTxV1(compiled, [mint]);
  const mintIndex = compiled.signerKeys.findIndex((k) => k.equals(mint.publicKey));
  if (mintIndex <= 0) {
    throw new Error("Mint account was not included as a non-payer signer.");
  }
  const mintSig = partiallySigned.signatures[mintIndex];

  onStep("checking the launch before wallet approval");
  const simResult = await rpcJson(connection, "simulateTransaction", [
    bytesToBase64(partiallySigned.bytes),
    {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
    },
  ]);
  const simValue = simResult?.value ?? simResult;
  if (!simValue || simValue.err) {
    throw new Error(simulationErrorMessage(simValue));
  }

  onStep("approve the transaction in your wallet");
  let sig;
  if (canSignV1) {
    const signedBytes = await wallet.signTransaction(partiallySigned.bytes);
    const verified = verifyAndPreserveTxV1Signatures({
      signedBytes,
      expectedMessageBytes: compiled.messageBytes,
      feePayer: user,
      mintPublicKey: mint.publicKey,
      expectedMintSignature: mintSig,
    });
    onStep("broadcasting on solana");
    const rpcSig = await rpcJson(connection, "sendTransaction", [
      bytesToBase64(verified.bytes),
      { encoding: "base64", preflightCommitment: "confirmed" },
    ]);
    sig = normalizeSignatureBase58(rpcSig, "RPC");
  } else {
    const sent = await wallet.signAndSendTransaction(partiallySigned.bytes);
    const rawSig = sent && typeof sent === "object" && "signature" in sent ? sent.signature : sent;
    sig = normalizeSignatureBase58(rawSig, wallet.name || "Wallet");
  }

  onStep("confirming on solana");
  await confirmOrRecover(connection, sig, block);
  return { mint: mint.publicKey.toBase58(), sig };
}
