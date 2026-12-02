import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import { Interface, getAddress, ZeroAddress } from "ethers";
import { preparePump, launchOnPump } from "../src/chain/launch/pumpfun.js";
import { launchOnPons, FACTORY, LAUNCH_AND_BUY } from "../src/chain/launch/pons.js";
import { HOOD_PAIRS } from "../src/chain/launch/options.js";
const user = Keypair.generate().publicKey;
const stock = "BLKKYfF41c6xRPrtX1rdYbxLE1xxEdZUnxQsB5hcZ8Nf";

test("Pump builds SOL and Token-2022 stock instructions and verifies simulation before signing", async () => {
  const tokenProgram = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => ({ isHolderRewardEnabled: true }));
  mock.method(OnlinePumpSdk.prototype, "resolveQuoteMint", async (mint) => {
    assert.equal(mint.toBase58(), stock);
    return { decimals: 8, quoteTokenProgram: tokenProgram };
  });
  let transaction, signatures = 0, reject = false;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async (tx) => { transaction = tx; return { value: { err: reject ? { fixture: "rejected" } : null } }; },
    confirmTransaction: async () => ({ value: { err: null } }),
  };
  const wallet = { publicKey: user, signAndSendTransaction: async () => { signatures++; return { signature: "fixture" }; } };
  for (const pair of ["", stock]) {
    const terms = await preparePump(connection, pair);
    const opts = { connection, wallet, name: "Fixture", symbol: "FIX", uri: "https://example.test/metadata", terms, onStep() {} };
    await launchOnPump(opts);
    const ix = transaction.message.compiledInstructions[0];
    const accounts = ix.accountKeyIndexes.map(i => transaction.message.staticAccountKeys[i].toBase58());
    assert.equal(accounts.length, pair ? 20 : 16);
    if (pair) {
      assert.equal(accounts[16], stock);
      assert.equal(accounts[18], tokenProgram.toBase58());
    }
    assert.equal(ix.data.at(-1), 1);
    reject = true;
    await assert.rejects(launchOnPump(opts), /simulation failed/);
    reject = false;
  }
  assert.equal(signatures, 2);
  OnlinePumpSdk.prototype.fetchGlobal.mock.mockImplementation(async () => ({ isHolderRewardEnabled: false }));
  await assert.rejects(preparePump(connection, ""), /disabled holder rewards/);
  mock.restoreAll();
});

const abi = new Interface([
  "function launchConfigCount() returns (uint256)",
  "function getLaunchConfig(uint256) returns ((uint256,uint256,uint256,uint256,uint24,int24,bool))",
  "function launchFee() returns (uint256)",
  "function canLaunch(address) returns (bool)",
  "function maxCreatorTaxBps() returns (uint16)",
  "function approvedPairTokens(address) returns (bool)",
  "function pairTokenEconomics(address) returns (uint256,uint256,uint8)",
  "function previewLaunchEconomics(uint256,address) returns (bytes32)",
  "function balanceOf(address) returns (uint256)",
  "function allowance(address,address) returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function launchAndBuy((string,string,string,string,(string,string,string,string,string),address,uint16,bool,bytes32,bytes32),uint256,address,uint256,uint256,address,address[]) returns (address,address,uint256)",
  "function launchToken((string,string,string,string,(string,string,string,string,string),address,uint16,bool,bytes32,bytes32),uint256,address,address[]) returns (address,address)",
  "event TokenLaunched(address indexed token,address indexed curve,address indexed deployer,address pairToken,uint256 launchConfigId,uint256 graduationThreshold)",
]);
test("Pons pins economics and pair and rejects unapproved assets before moving to send", async () => {
  const address = "0x0000000000000000000000000000000000000007";
  const pair = getAddress(HOOD_PAIRS[0][1]);
  const hash = "0x" + "91".repeat(32);
  let approved = true, simulated = false, sends = 0, receipt;
  const assertLaunch = (tx) => {
    const { args } = abi.parseTransaction(tx);
    assert.equal(args[0][5], address);
    assert.equal(args[0][6], 0n);
    assert.equal(args[0][7], false);
    assert.equal(args[0][8], hash);
    assert.equal(args[2], pair);
    assert.deepEqual([...args[3]], []);
    assert.equal(tx.value, 500n);
  };
  const signer = {
    provider: { getNetwork: async () => ({ chainId: 4663n }), getTransactionReceipt: async () => receipt }, getAddress: async () => address,
    call: async (tx) => {
      const { name } = abi.parseTransaction(tx);
      if (name === "launchToken") { assertLaunch(tx); simulated = true; }
      const returns = { launchConfigCount: [1], getLaunchConfig: [[1, 1, 1, 1, 1, 1, true]], launchFee: [500],
        canLaunch: [true], maxCreatorTaxBps: [1000], approvedPairTokens: [approved],
        pairTokenEconomics: [1, 1, 18], previewLaunchEconomics: [hash], launchToken: [address, address] };
      return abi.encodeFunctionResult(name, returns[name]);
    },
    sendTransaction: async (tx) => {
      assertLaunch(tx); assert.ok(simulated); sends++;
      const log = abi.encodeEventLog(abi.getEvent("TokenLaunched"), [address, address, address, pair, 0, 1]);
      receipt = { hash, status: 1, logs: [{ ...log, address: FACTORY }] }; return { hash };
    },
  };
  const options = { pair };
  const launch = { signer, name: "Fixture", symbol: "FIX", logo: "", description: "", socials: { twitter: "", telegram: "", discord: "", website: "", farcaster: "" }, options, onStep() {} };
  assert.equal((await launchOnPons(launch)).token, address);
  approved = false;
  await assert.rejects(launchOnPons(launch), /not enabled/);
  assert.equal(sends, 1);
});

test("Pons routes stock and ETH opening buys with a minimum output and exact allowance", async () => {
  const user = "0x0000000000000000000000000000000000000007";
  const stock = getAddress(HOOD_PAIRS[0][1]);
  const hash = "0x" + "92".repeat(32);
  const fee = 500n;
  const openingQuote = 125000n;
  const minimum = 25n * 10n ** 18n;
  let allowance = 0n;
  let balance = openingQuote;
  let receipt;
  let pair = stock;
  let failSimulation = false;
  const sent = [];
  const signer = {
    provider: { getNetwork: async () => ({ chainId: 4663n }), getTransactionReceipt: async () => receipt },
    getAddress: async () => user,
    call: async (tx) => {
      const { name, args } = abi.parseTransaction(tx);
      if (name === "approve") assert.deepEqual([...args], [LAUNCH_AND_BUY, openingQuote]);
      if (name === "launchAndBuy" && failSimulation) throw new Error("minimum output not met");
      const results = {
        launchConfigCount: [1], getLaunchConfig: [[1, 1, 1, 1, 1, 1, true]], launchFee: [fee],
        canLaunch: [true], maxCreatorTaxBps: [1000], approvedPairTokens: [true], pairTokenEconomics: [1, 1, 6],
        previewLaunchEconomics: [hash], balanceOf: [balance], allowance: [allowance], approve: [true],
        launchAndBuy: [user, user, minimum],
      };
      return abi.encodeFunctionResult(name, results[name]);
    },
    sendTransaction: async (tx) => {
      const { name, args } = abi.parseTransaction(tx);
      sent.push(name);
      if (name === "approve") {
        assert.equal(getAddress(tx.to), stock);
        assert.deepEqual([...args], [LAUNCH_AND_BUY, openingQuote]);
        allowance = args[1];
        receipt = { hash, status: 1, logs: [] };
      } else {
        assert.equal(name, "launchAndBuy");
        assert.equal(getAddress(tx.to), LAUNCH_AND_BUY);
        assert.equal(args[0][8], hash);
        assert.equal(args[2], pair);
        assert.equal(args[3], pair === stock ? openingQuote : 125n * 10n ** 15n);
        assert.equal(args[4], minimum);
        assert.equal(args[5], user);
        assert.equal(tx.value, fee + (pair === stock ? 0n : args[3]));
        const log = abi.encodeEventLog(abi.getEvent("TokenLaunched"), [user, user, user, pair, 0, 1]);
        receipt = { hash, status: 1, logs: [{ ...log, address: FACTORY }] };
      }
      return { hash };
    },
  };
  const options = { pair: stock, initialBuy: "0.125", minTokensOut: "25" };
  const socials = { twitter: "", telegram: "", discord: "", website: "", farcaster: "" };
  const launch = { signer, name: "Fixture", symbol: "FIX", logo: "", description: "", options, socials, onStep() {} };
  await assert.rejects(launchOnPons({ ...launch, options: { ...options, minTokensOut: "0" } }), /positive minimum/);
  balance = 0n;
  await assert.rejects(launchOnPons(launch), /enough of the quote asset/);
  assert.deepEqual(sent, []);
  balance = openingQuote;
  assert.equal((await launchOnPons(launch)).token, user);
  assert.deepEqual(sent, ["approve", "launchAndBuy"]);
  failSimulation = true;
  await assert.rejects(launchOnPons(launch), /minimum output not met/);
  assert.deepEqual(sent, ["approve", "launchAndBuy"]);
  failSimulation = false;
  pair = ZeroAddress;
  assert.equal((await launchOnPons({ ...launch, options: { ...options, pair: "" } })).token, user);
  assert.deepEqual(sent, ["approve", "launchAndBuy", "launchAndBuy"]);
});
