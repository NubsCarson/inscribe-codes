import assert from "node:assert/strict";
import { test } from "node:test";
import { Interface, ZeroAddress, getAddress } from "ethers";
import { FACTORY, HOOD_PAIRS, LAUNCH_AND_BUY, approvedPairs, launchOnPons } from "../src/chain/launch/pons.js";

const ABI = new Interface([
  "function launchConfigCount() returns (uint256)",
  "function getLaunchConfig(uint256) returns ((uint256,uint256,uint256,uint256,uint24,int24,bool))",
  "function launchFee() returns (uint256)",
  "function canLaunch(address) returns (bool)",
  "function approvedPairTokens(address) returns (bool)",
  "function pairTokenEconomics(address) returns (uint256,uint256,uint8)",
  "function previewLaunchEconomics(uint256,address) returns (bytes32)",
  "function balanceOf(address) returns (uint256)",
  "function allowance(address,address) returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function launchToken((string,string,string,string,(string,string,string,string,string),address,uint16,bool,bytes32,bytes32),uint256,address,address[]) returns (address,address)",
  "function launchAndBuy((string,string,string,string,(string,string,string,string,string),address,uint16,bool,bytes32,bytes32),uint256,address,uint256,uint256,address,address[]) returns (address,address,uint256)",
  "event TokenLaunched(address indexed token,address indexed curve,address indexed deployer,address pairToken,uint256 launchConfigId,uint256 graduationThreshold)",
]);

const USER = "0x0000000000000000000000000000000000000007";
const NVDA = getAddress(HOOD_PAIRS[0].mint);

test("approvedPairs filters candidate Robinhood stock pairs against the factory", async () => {
  const enabled = new Set([getAddress(HOOD_PAIRS[0].mint), getAddress(HOOD_PAIRS[2].mint)]);
  const provider = {
    call: async (tx) => {
      const { name, args } = ABI.parseTransaction(tx);
      assert.equal(name, "approvedPairTokens");
      return ABI.encodeFunctionResult(name, [enabled.has(getAddress(args[0]))]);
    },
  };
  const out = await approvedPairs(provider);
  assert.deepEqual(out.map((p) => p.symbol), ["NVDA", "SPY"]);
});

test("launchOnPons pins economics, enforces Robinhood chainId, and rejects unapproved pairs before send", async () => {
  const economics = "0x" + "91".repeat(32);
  let chainId = 4663n;
  let approved = true;
  let simulated = false;
  let sends = 0;
  let receipt;
  let emittedPair = NVDA;

  const signer = {
    provider: {
      getNetwork: async () => ({ chainId }),
      getTransactionReceipt: async () => receipt,
    },
    getAddress: async () => USER,
    call: async (tx) => {
      const { name, args } = ABI.parseTransaction(tx);
      if (name === "launchToken") {
        assert.equal(args[0][5], USER);
        assert.equal(args[0][6], 0n);
        assert.equal(args[0][7], false);
        assert.equal(args[0][8], economics);
        assert.equal(args[2], NVDA);
        assert.deepEqual([...args[3]], []);
        assert.equal(tx.value, 500n);
        simulated = true;
      }
      const returns = {
        launchConfigCount: [1],
        getLaunchConfig: [[1, 1, 1, 1, 1, 1, true]],
        launchFee: [500],
        canLaunch: [true],
        approvedPairTokens: [approved],
        pairTokenEconomics: [1, 1, 18],
        previewLaunchEconomics: [economics],
        launchToken: [USER, USER],
      };
      return ABI.encodeFunctionResult(name, returns[name]);
    },
    sendTransaction: async (tx) => {
      assert.ok(simulated);
      sends++;
      const log = ABI.encodeEventLog(ABI.getEvent("TokenLaunched"), [USER, USER, USER, emittedPair, 0, 1]);
      receipt = { hash: economics, status: 1, logs: [{ ...log, address: FACTORY }] };
      return { hash: economics };
    },
  };

  const base = { signer, name: "Orbit", symbol: "ORBT", pair: NVDA };
  const out = await launchOnPons(base);
  assert.equal(out.token, USER);
  assert.equal(sends, 1);

  chainId = 1n;
  await assert.rejects(launchOnPons(base), /Robinhood Chain/);
  chainId = 4663n;

  approved = false;
  await assert.rejects(launchOnPons(base), /not enabled/);
  assert.equal(sends, 1);

  approved = true;
  emittedPair = ZeroAddress;
  await assert.rejects(launchOnPons(base), /different quote asset/);
});

test("launchOnPons routes stock and ETH opening buys with positive minTokensOut and exact ERC-20 allowance", async () => {
  const economics = "0x" + "92".repeat(32);
  const fee = 500n;
  const stockBuy = 125_000n;
  const minOut = 25n * 10n ** 18n;
  let allowance = 0n;
  let balance = stockBuy;
  let pair = NVDA;
  let failStatic = false;
  let receipt;
  const sent = [];

  const signer = {
    provider: {
      getNetwork: async () => ({ chainId: 4663n }),
      getTransactionReceipt: async () => receipt,
    },
    getAddress: async () => USER,
    call: async (tx) => {
      const { name, args } = ABI.parseTransaction(tx);
      if (name === "approve") assert.deepEqual([...args], [LAUNCH_AND_BUY, stockBuy]);
      if (name === "launchAndBuy" && failStatic) throw new Error("minimum output not met");
      const results = {
        launchConfigCount: [1],
        getLaunchConfig: [[1, 1, 1, 1, 1, 1, true]],
        launchFee: [fee],
        canLaunch: [true],
        approvedPairTokens: [true],
        pairTokenEconomics: [1, 1, 6],
        previewLaunchEconomics: [economics],
        balanceOf: [balance],
        allowance: [allowance],
        approve: [true],
        launchAndBuy: [USER, USER, minOut],
      };
      return ABI.encodeFunctionResult(name, results[name]);
    },
    sendTransaction: async (tx) => {
      const { name, args } = ABI.parseTransaction(tx);
      sent.push(name);
      if (name === "approve") {
        assert.equal(getAddress(tx.to), NVDA);
        assert.deepEqual([...args], [LAUNCH_AND_BUY, stockBuy]);
        allowance = args[1];
        receipt = { hash: economics, status: 1, logs: [] };
      } else {
        assert.equal(name, "launchAndBuy");
        assert.equal(getAddress(tx.to), LAUNCH_AND_BUY);
        assert.equal(args[0][8], economics);
        assert.equal(args[2], pair);
        assert.equal(args[3], pair === NVDA ? stockBuy : 125n * 10n ** 15n);
        assert.equal(args[4], minOut);
        assert.equal(args[5], USER);
        assert.equal(tx.value, fee + (pair === NVDA ? 0n : args[3]));
        const log = ABI.encodeEventLog(ABI.getEvent("TokenLaunched"), [USER, USER, USER, pair, 0, 1]);
        receipt = { hash: economics, status: 1, logs: [{ ...log, address: FACTORY }] };
      }
      return { hash: economics };
    },
  };

  const base = { signer, name: "Orbit", symbol: "ORBT", pair: NVDA, buy: "0.125", minTokensOut: "25" };

  await assert.rejects(launchOnPons({ ...base, buy: "-1" }), /non-negative/);
  await assert.rejects(launchOnPons({ ...base, minTokensOut: "0" }), /positive minimum/);

  balance = 0n;
  await assert.rejects(launchOnPons(base), /enough of the quote asset/);
  assert.deepEqual(sent, []);

  balance = stockBuy;
  const stockRes = await launchOnPons(base);
  assert.equal(stockRes.token, USER);
  assert.deepEqual(sent, ["approve", "launchAndBuy"]);

  failStatic = true;
  await assert.rejects(launchOnPons(base), /minimum output not met/);
  assert.deepEqual(sent, ["approve", "launchAndBuy"]);

  failStatic = false;
  pair = ZeroAddress;
  const ethRes = await launchOnPons({ ...base, pair: "" });
  assert.equal(ethRes.token, USER);
  assert.deepEqual(sent, ["approve", "launchAndBuy", "launchAndBuy"]);
});
