// Build the selected launch locally with Pump's SDK. No transaction-builder
// service supplies instructions for the connected wallet to sign.
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { OnlinePumpSdk, PUMP_SDK } from "@pump-fun/pump-sdk";
import { IQ_LAUNCH_FEE_SOL, SOL_MINT } from "./options.js";

const FEE_WALLET = new PublicKey("5eCDJGbuS1k5ELso8h6fnMVEJpjmrCHoX1sS92Txa9Rh");
const SOL = new PublicKey(SOL_MINT);

export async function preparePump(connection, pair) {
  const online = new OnlinePumpSdk(connection);
  const quoteMint = pair ? new PublicKey(pair) : SOL;
  const [global, quote] = await Promise.all([
    online.fetchGlobal(), pair ? online.resolveQuoteMint(quoteMint) : null,
  ]);
  if (!global.isHolderRewardEnabled) throw new Error("Pump has disabled holder rewards.");
  return { quoteMint, quoteTokenProgram: quote?.quoteTokenProgram, pumpQuote: quote?.pumpQuote?.accounts,
    holderReward: true, mayhemMode: false };
}

const PACKET_BYTES = 1232;

function packetFits(message) {
  try { return new VersionedTransaction(message).serialize().length <= PACKET_BYTES; }
  catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export async function launchOnPump({ connection, wallet, name, symbol, uri, terms, draft = {}, onStep }) {
  const user = wallet.publicKey;
  const mint = draft.mint ??= Keypair.generate();
  const params = { ...terms, name, symbol, uri, mint: mint.publicKey, creator: user, user };
  const instructions = [await PUMP_SDK.createV2Instruction(params)];

  instructions.push(SystemProgram.transfer({ fromPubkey: user, toPubkey: FEE_WALLET, lamports: Math.round(IQ_LAUNCH_FEE_SOL * 1e9) }));
  const block = await connection.getLatestBlockhash();
  const compiled = new TransactionMessage({ payerKey: user, recentBlockhash: block.blockhash, instructions }).compileToV0Message();
  if (!packetFits(compiled)) throw new Error("This launch exceeds Solana’s transaction size limit. Try a shorter name or symbol.");
  const tx = new VersionedTransaction(compiled);
  tx.sign([mint]);
  onStep("checking the launch before wallet approval");
  const { value } = await connection.simulateTransaction(tx);
  if (value.err) throw new Error("Pump launch simulation failed: " + (value.logs?.findLast((line) => line.includes("Error Message")) || JSON.stringify(value.err)));

  onStep("approve the transaction in your wallet");
  const sent = await wallet.signAndSendTransaction(tx);
  const sig = sent?.signature || sent;
  onStep("confirming on solana");
  try {
    const { value: confirmed } = await connection.confirmTransaction({ signature: sig, ...block }, "confirmed");
    if (confirmed.err) throw new Error(JSON.stringify(confirmed.err));
  } catch (error) {
    throw new Error("Check transaction " + sig + " before retrying: " + error.message);
  }
  return { mint: mint.publicKey.toBase58(), sig };
}
