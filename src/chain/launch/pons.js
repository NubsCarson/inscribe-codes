// Pons V2 launcher (Robinhood Chain). No portal exists, so launches are built
// directly against the factory (or LaunchAndBuy router for guarded opening buys)
// and signed by the connected wallet so the launching user owns the coin.
//
// Verified on-chain (factory 0x7ed5...ec7e, chainId 4663): launchFee 0.0005 ETH,
// approved stock pair tokens, previewLaunchEconomics guard, and LaunchAndBuy.
import { Contract, ZeroAddress, ZeroHash, formatEther, getAddress, hexlify, parseUnits, randomBytes } from "ethers";

export const FACTORY = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";
export const LAUNCH_AND_BUY = "0xe33E9E479dF8802cb0866d5d05258bEc4cF62948";
const ROBINHOOD_CHAIN_ID = 4663n;
const DECIMAL_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

// Candidate Robinhood stock pairs; each is checked against approvedPairTokens
// on chain before display and again before launching.
export const HOOD_PAIRS = [
  { mint: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", symbol: "NVDA", name: "NVIDIA" },
  { mint: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", symbol: "TSLA", name: "Tesla" },
  { mint: "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C", symbol: "SPY", name: "S&P 500" },
  { mint: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9", symbol: "AAPL", name: "Apple" },
];

const TOKEN_PARAMS = "(string name,string symbol,string logo,string description,(string twitter,string telegram,string discord,string website,string farcaster) socials,address creatorFeeRecipient,uint16 creatorTaxBps,bool buybackEnabled,bytes32 expectedEconomics,bytes32 salt)";

// Only the surface this module calls. The 4-arg launchToken overload (selector
// 0xa72101af) is the one Pons' own UI uses, and the only form whose calldata
// their indexer decodes `description` from; the trailing address[] is an
// extra-recipients list, empty is valid.
const ABI = [
  "function canLaunch(address) view returns (bool)",
  "function approvedPairTokens(address) view returns (bool)",
  "function pairTokenEconomics(address) view returns (uint256 phantomQuote, uint256 graduationThreshold, uint8 decimals)",
  "function previewLaunchEconomics(uint256, address) view returns (bytes32)",
  "function launchFee() view returns (uint256)",
  "function launchConfigCount() view returns (uint256)",
  "function getLaunchConfig(uint256) view returns ((uint256 supply,uint256 curveFeeBps,uint256 phantomQuote,uint256 graduationThreshold,uint24 poolFee,int24 tickSpacing,bool enabled))",
  `function launchToken(${TOKEN_PARAMS} params, uint256 launchConfigId, address pairToken, address[] extraRecipients) payable returns (address token, address curve)`,
  "event TokenLaunched(address indexed token, address indexed curve, address indexed deployer, address pairToken, uint256 launchConfigId, uint256 graduationThreshold)",
];

const ROUTER_ABI = [
  `function launchAndBuy(${TOKEN_PARAMS} params, uint256 launchConfigId, address pairToken, uint256 quoteIn, uint256 minTokensOut, address recipient, address[] snipeTaxExemptions) payable returns (address token, address curve, uint256 tokensOut)`,
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

// What a launched Pons token records about itself, verified live on chain.
const TOKEN_ABI = [
  "function description() view returns (string)",
  "function socials() view returns (string twitter, string telegram, string discord, string website, string farcaster)",
];

// The description + socials the token itself holds; provider = any read RPC.
export async function readPonsToken(provider, address) {
  const t = new Contract(address, TOKEN_ABI, provider);
  const [description, s] = await Promise.all([t.description(), t.socials()]);
  return { description, twitter: s.twitter, telegram: s.telegram, discord: s.discord, website: s.website, farcaster: s.farcaster };
}

// Pons renders a coin's description only when it is <=256 chars AND carries no
// url (measured), so strip urls and cap; recovery pointers ride the fields.
export const PONS_DESC_MAX = 256;
export const stripUrls = (s) => String(s || "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();

// Return the subset of candidate pairs currently approved on the Pons factory.
export async function approvedPairs(provider, candidates = HOOD_PAIRS) {
  const factory = new Contract(FACTORY, ABI, provider);
  const approvals = await Promise.all(candidates.map((p) => factory.approvedPairTokens(getAddress(p.mint))));
  return candidates.filter((_, i) => approvals[i]);
}

// The factory rejects a disabled launchConfigId, so pick the lowest enabled one.
async function resolveLaunchConfigId(factory) {
  const count = Number(await factory.launchConfigCount());
  for (let i = 0; i < count; i++) {
    if ((await factory.getLaunchConfig(i)).enabled) return i;
  }
  throw new Error("no enabled Pons launch config on chain");
}

function parseAmount(value, decimals, invalidMsg) {
  const raw = String(value == null ? "0" : value).trim() || "0";
  if (!DECIMAL_RE.test(raw)) throw new Error(invalidMsg);
  try { return parseUnits(raw, decimals); }
  catch (e) { throw new Error("amount has more decimal places than allowed (" + decimals + ")"); }
}

// Returns { token, txHash }. Supports native ETH or an approved ERC-20 pair,
// plus optional guarded opening buys via LaunchAndBuy with exact ERC-20 approval.
export async function launchOnPons({
  signer, name, symbol, logo = "", description = "", socials = {},
  pair = "", buy = "0", minTokensOut = "0", onStep = () => {},
}) {
  if (!signer) throw new Error("connect your Robinhood Chain wallet first");
  if (!name || !symbol) throw new Error("name and symbol are required");
  if ((await signer.provider.getNetwork()).chainId !== ROBINHOOD_CHAIN_ID) {
    throw new Error("switch your wallet to Robinhood Chain before launching");
  }

  const factory = new Contract(FACTORY, ABI, signer);
  const user = await signer.getAddress();
  const pairToken = pair ? getAddress(pair) : ZeroAddress;

  onStep("checking Pons launch terms");
  const [launchConfigId, launchFee, allowed] = await Promise.all([
    resolveLaunchConfigId(factory),
    factory.launchFee(),
    factory.canLaunch(user),
  ]);
  if (!allowed) throw new Error("Pons is not accepting launches from this wallet");

  let quoteDecimals = 18;
  if (pairToken !== ZeroAddress) {
    const [approved, terms] = await Promise.all([
      factory.approvedPairTokens(pairToken),
      factory.pairTokenEconomics(pairToken),
    ]);
    if (!approved || !terms.phantomQuote || !terms.graduationThreshold) {
      throw new Error("Pons has not enabled this quote asset");
    }
    quoteDecimals = Number(terms.decimals);
  }

  const expectedEconomics = await factory.previewLaunchEconomics(launchConfigId, pairToken);
  if (expectedEconomics === ZeroHash) throw new Error("Pons did not return launch terms");

  const params = {
    name,
    symbol,
    logo: logo || "",
    description: description || "",
    socials: {
      twitter: socials.twitter || "",
      telegram: socials.telegram || "",
      discord: socials.discord || "",
      website: socials.website || "",
      farcaster: socials.farcaster || "",
    },
    creatorFeeRecipient: user,
    creatorTaxBps: 0,
    buybackEnabled: false,
    expectedEconomics,
    salt: hexlify(randomBytes(32)),
  };

  const quoteIn = parseAmount(buy, quoteDecimals, "enter a non-negative opening buy");
  let send = factory.launchToken;
  let args = [params, launchConfigId, pairToken, [], { value: launchFee }];

  if (quoteIn > 0n) {
    const minOut = parseAmount(minTokensOut, 18, "set a positive minimum number of coins to receive");
    if (minOut <= 0n) throw new Error("set a positive minimum number of coins to receive");
    const router = new Contract(LAUNCH_AND_BUY, ROUTER_ABI, signer);
    const stockPair = pairToken !== ZeroAddress;
    send = router.launchAndBuy;
    args = [params, launchConfigId, pairToken, quoteIn, minOut, user, [], {
      value: stockPair ? launchFee : launchFee + quoteIn,
    }];
    if (stockPair) {
      const quote = new Contract(pairToken, ERC20_ABI, signer);
      const [balance, allowance] = await Promise.all([quote.balanceOf(user), quote.allowance(user, LAUNCH_AND_BUY)]);
      if (balance < quoteIn) throw new Error("your wallet does not have enough of the quote asset");
      if (allowance < quoteIn) {
        if (!(await quote.approve.staticCall(LAUNCH_AND_BUY, quoteIn))) {
          throw new Error("the quote asset refused the approval");
        }
        onStep("approve only the opening buy amount for Pons");
        const approval = await quote.approve(LAUNCH_AND_BUY, quoteIn);
        try { await approval.wait(1, 120_000); }
        catch (err) { throw new Error("check approval " + approval.hash + " before retrying: " + err.message); }
        if ((await quote.allowance(user, LAUNCH_AND_BUY)) < quoteIn) {
          throw new Error("the opening-buy allowance did not update");
        }
      }
    }
  }

  onStep("checking the launch before your wallet opens");
  await send.staticCall(...args);

  onStep("approve " + formatEther(args.at(-1).value) + " ETH plus gas");
  const tx = await send(...args);

  onStep("confirming on robinhood chain");
  let receipt;
  try { receipt = await tx.wait(1, 120_000); }
  catch (err) { throw new Error("check transaction " + tx.hash + " before retrying: " + err.message); }

  // launchToken/launchAndBuy return values are not visible to an EOA tx; read
  // the token address from the TokenLaunched log and confirm pairToken matches.
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== FACTORY.toLowerCase()) continue;
    const parsed = factory.interface.parseLog(log);
    if (parsed && parsed.name === "TokenLaunched") {
      if (getAddress(parsed.args.pairToken) !== pairToken) {
        throw new Error("Pons confirmed a different quote asset; check transaction " + tx.hash);
      }
      return { token: parsed.args.token, txHash: receipt.hash };
    }
  }
  throw new Error("launch landed but no TokenLaunched event was found: " + receipt.hash);
}
