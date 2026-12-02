## Trading pairs and opening buys

### Solana (Pump)

Solana starts with SOL. The form offers Backpack stocks returned by both the NFT backend and Pump. Pump's SDK builds the launch locally and simulates it before wallet approval.

- Plain 0-buy launches (SOL and supported stock pairs) stay on the existing `v0` transaction path under the 1,232-byte packet limit.
- Atomic SOL opening buys combine Pump `create_v2` (with holder rewards enabled), base-token account creation, `buyExactQuoteInV3` (`slippage: 0`), and the exact `69,000,000` lamport (`0.069 SOL`) IQ launcher fee in a single SIMD-0385 `txv1` transaction (`0x81`, 4,096-byte limit, `computeUnitLimit = 650,000`, `loadedAccountsDataSizeLimit = 64 MiB`).
- The Solana opening-buy input is enabled only when the SOL pair is selected AND the connected wallet explicitly advertises transaction version `1` in Wallet Standard `supportedTransactionVersions` on `solana:signTransaction` or `solana:signAndSendTransaction`.
- When the wallet does not advertise `txv1` (including legacy injected providers) or when a stock pair is selected on Solana, the opening-buy input stays disabled and hidden with a one-line explanation. Any nonzero opening buy submitted without explicit `txv1` support or on a stock pair is hard-rejected before metadata inscription and before wallet approval. A nonzero buy is never silently dropped or split into a separate transaction.
- Before wallet approval, the exact partially signed `txv1` bytes are simulated via JSON-RPC `simulateTransaction` (`encoding: "base64"`, `sigVerify: false`, `replaceRecentBlockhash: false`, `commitment: "confirmed"`). When signing via `solana:signTransaction`, the returned bytes are verified for identical message bytes, a non-zero fee-payer signature, and an untampered mint signature before broadcasting via `sendTransaction`. When signing via `solana:signAndSendTransaction`, the returned 64-byte signature is decoded cleanly as base58. On confirmation timeout or error, `getSignatureStatuses([sig])` is checked once before throwing a signature-preserving retry warning.

#### Required wallet-extension check before enabling live

Local unit tests and embedded Surfpool 1.7.0 rehearsals execute real `txv1` transactions with disposable keypairs and a Wallet Standard harness, not production browser extensions or mobile wallets. Before enabling live mainnet launches or updating PR #7, manually test real Phantom, Solflare, and mobile Wallet Standard wallets on `solana:mainnet` to verify:

1. Whether each wallet explicitly advertises `1` in `supportedTransactionVersions`.
2. That `solana:signTransaction` or `solana:signAndSendTransaction` accepts the `0x81` message-first envelope and preserves the transaction message and signatures cleanly.
3. That wallets without `txv1` advertisement remain cleanly on the `v0` creation-only path with zero broken prompts.

#### Operator-funded frozen shared v0 LUT fallback option for Zo

If broad `v0` wallet compatibility is required before major wallet extensions ship `txv1` support, present Zo with the operator-funded frozen shared Address Lookup Table (LUT) fallback:

- An operator provisions, extends, and permanently freezes one shared lookup table containing the fixed Pump/SPL/IQ addresses (`FEE_WALLET`, `TOKEN_2022_PROGRAM_ID`, `TOKEN_PROGRAM_ID`, `ASSOCIATED_TOKEN_PROGRAM_ID`, `SOL_MINT`, and the Pump `global`, `mint-authority`, and `__event_authority` PDAs).
- Provisioning, freeze authority revocation, and table rent stay completely outside every end user's launch. One frozen table can serve all launches without relying on third-party tables.
- In local Surfpool rehearsals, one frozen shared table reduced the atomic SOL launch + opening buy + IQ fee transaction to 1,076 bytes (normal 8/2 name/symbol) and 1,111 bytes (max 32/13 name/symbol), comfortably below the 1,232-byte `v0` limit. No production lookup table has been provisioned.

### Robinhood (Pons)

Robinhood starts with ETH. The form checks the known stock contracts against the Pons factory. A positive opening buy requires a minimum token output. For a stock buy, the router may need approval for the exact quote amount. That allowance can remain if the launch is canceled.

### Running local fixture tests

Install the versions of `@pump-fun/pump-sdk`, `@solana/web3.js`, and `ethers` pinned in `index.html`, then run:

```sh
node --test tests/launch-options.mjs tests/launch-v1-sol-buy.mjs
```

See [the launch proposal](https://github.com/IQCoreTeam/inscribe-codes/issues/19) for the design and live-launch requirements.
