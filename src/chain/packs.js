// Local Inscribe integration for the trait-packs client from iq-inscription-nft
// af959de. Its wire codecs, signing checks, and receipt logic stay together.
import { Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { session } from "../views/nft/session.js";
import { connect, disconnect, standardWallets, wallets } from "./wallets.js";
import { hostFor, refreshPackHost } from "./pack-host.js";
import { assertConnectionChain, sendWalletTransaction } from "./trait-packs/client/transactions.mjs";
import { createPackClient, packPurchaseKey, reconcilePackTransaction } from "./trait-packs/client/market.mjs";
import { createSealedPackClient } from "./trait-packs/client/sealed-wallet.mjs";
import { requestSealedBuyTx, requestSealedDelistTx, requestSealedListTx } from "./trait-packs/client/sealed-trade.mjs";
import { initializeSealedRelease, readSealedPack, readSealedRelease, sealedAddresses } from "./trait-packs/client/sealed.mjs";
import { enableOutfits } from "./trait-packs/client/outfits.mjs";
import { addresses, assertPackDeployment, CLAIM_BUDGET_LAMPORTS, PROVIDER_RESERVE_LAMPORTS, readPool } from "./trait-packs/client/protocol.mjs";
import { verifyPackRandomness } from "./trait-packs/client/randomness.mjs";
import { requestPackWindow } from "./trait-packs/client/window.mjs";
import { createPackCreatorAuth } from "./trait-packs/client/creator-auth.mjs";
import { createIqMediaContext } from "./trait-packs/client/media.mjs";
import { mediaFundingBudget } from "./trait-packs/client/media-budget.mjs";
import { publishKitArtifacts } from "./trait-packs/client/publish-kit.mjs";
import { publishPackSetup } from "./trait-packs/client/creator.mjs";
import { assertReviewedKit } from "./trait-packs/client/kit-review.mjs";
import { signWalletMessage } from "./trait-packs/client/wallet.mjs";

export { getPackHost } from "./pack-host.js";

const CHAIN = "solana:localnet";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const walletChanges = new EventTarget();

const key = (value) => {
  if (!ADDRESS.test(value || "")) throw Error("Invalid Solana account");
  return new PublicKey(value).toBase58();
};
async function requestJson(url, { body, headers, signal } = {}) {
  const timeout = AbortSignal.timeout(20000);
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    credentials: "omit", redirect: "error", cache: "no-store",
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(Error(typeof result?.error === "string" ? result.error : "Pack request failed"), { status: response.status });
  }
  if (!result || typeof result !== "object") throw Error("Invalid pack response");
  return result;
}

function receiptStorage(prefix) {
  return {
    load: async (id) => JSON.parse(localStorage.getItem(prefix + id) || "null"),
    save: async (id, value) => localStorage.setItem(prefix + id, JSON.stringify(value)),
    clear: async function (id, signature) {
      if ((await this.load(id))?.signature === signature) localStorage.removeItem(prefix + id);
    },
  };
}

function accountFor(wallet, address) {
  return wallet?.accounts.find((account) => account.address === address &&
    account.chains?.includes(CHAIN) && account.features?.includes("solana:signTransaction"));
}

function walletContext() {
  const selected = session.wallet;
  const address = selected?.publicKey?.toBase58();
  if (!address) return null;
  const raw = selected.standardWallet ?? standardWallets(CHAIN).find((wallet) =>
    wallet.name === selected.name && accountFor(wallet, address));
  const account = accountFor(raw, address);
  if (!account) return null;
  const current = () => session.wallet?.publicKey?.toBase58() === address &&
    (!session.wallet.standardWallet || session.wallet.standardWallet === raw);
  // Reuse the existing Wallet Standard registration and keep its current account
  // constrained to the one selected in Inscribe during asynchronous approvals.
  const wallet = {
    chains: raw.chains,
    features: raw.features,
    get accounts() { return current() && accountFor(raw, address) ? [account] : []; },
  };
  return { wallet, raw, account };
}

function requireWallet() {
  const context = walletContext();
  if (!context) throw Error("Connect a Wallet Standard account for this local chain");
  return context;
}

function walletControls() {
  return {
    currentWallet: () => walletContext()?.account.address ?? null,
    walletOptions: () => wallets(CHAIN).map(({ id, name, icon }) => ({ id, name, icon })),
    async connectWallet(id) {
      const next = await connect(id, { chain: CHAIN });
      if (session.wallet?.publicKey?.toBase58() !== next.publicKey.toBase58()) session.burner = null;
      session.wallet = next;
      walletChanges.dispatchEvent(new Event("change"));
      return requireWallet().account.address;
    },
    async disconnectWallet() {
      if (session.wallet?.publicKey) await disconnect();
      session.wallet = null;
      session.burner = null;
      walletChanges.dispatchEvent(new Event("change"));
    },
    subscribeWallet(listener) {
      const change = () => listener(walletContext()?.account.address ?? null);
      const unsubs = standardWallets(CHAIN).map((wallet) => wallet.features["standard:events"].on("change", change));
      walletChanges.addEventListener("change", change);
      return () => {
        walletChanges.removeEventListener("change", change);
        for (const unsubscribe of unsubs) unsubscribe();
      };
    },
  };
}

const inFlight = new Set();
async function exclusive(id, task) {
  if (navigator.locks) {
    return navigator.locks.request(id, { ifAvailable: true }, (lock) => {
      if (!lock) throw Error("Another pack action is already running");
      return task();
    });
  }
  if (inFlight.has(id)) throw Error("Another pack action is already running");
  inFlight.add(id);
  try { return await task(); }
  finally { inFlight.delete(id); }
}

function packMedia(config, value) {
  if (!value) return null;
  const url = new URL(value, config.gateway);
  if (url.origin !== config.gateway || url.username || url.password)
    throw Error("Unverified pack media origin");
  return url.href;
}

function checkSnapshot(config, collection, selected, owner, before, data) {
  if (data.collectionAddress !== collection || data.program !== config.program || data.chain !== CHAIN)
    throw Error("Pack response does not match the configured chain and collection");
  if (!Array.isArray(data.packs) || data.packs.length > 64 || !Array.isArray(data.traits) || data.traits.length > 262 ||
      !Array.isArray(data.stock) || data.stock.length < 1 || data.stock.length > 16 ||
      !Array.isArray(data.receipts) || data.receipts.length > 64 || !data.avatar)
    throw Error("Invalid bounded pack state");
  const page = data.pagination;
  if (!page || page.before !== (before ?? null) || (page.nextBefore !== null &&
      (!Number.isSafeInteger(page.nextBefore) || page.nextBefore < 1 || (before != null && page.nextBefore >= before))))
    throw Error("Invalid pack history page");
  for (const pack of data.packs) {
    key(pack.owner);
    if (!Number.isSafeInteger(pack.id) || pack.id < 0 || typeof pack.address !== "string" ||
        pack.address.length > 100 || !["sealed", "requested", "fulfilled", "settled"].includes(pack.status))
      throw Error("Invalid confirmed pack record");
  }
  for (const trait of data.traits) {
    key(trait.address);
    if (!Number.isInteger(trait.definition) || trait.definition < 0 || trait.definition > 15 ||
        !Number.isInteger(trait.slot) || trait.slot < 0 || trait.slot > 5)
      throw Error("Invalid confirmed trait record");
    trait.image = packMedia(config, trait.image);
    if (!trait.image) throw Error("Confirmed trait artwork is not available yet");
  }
  for (const row of data.stock) {
    if (!Number.isInteger(row.id) || row.id < 0 || row.id > 15 || !Number.isSafeInteger(row.remaining) || row.remaining < 0)
      throw Error("Invalid confirmed stock");
  }
  if (selected && owner && (data.avatar.address !== selected || data.avatar.owner !== owner))
    throw Error("Selected NFT ownership or identity changed");
  if (data.avatar.outfitURL) data.avatar.outfitURL = packMedia(config, data.avatar.outfitURL);
  return data;
}

export async function packCollection(config, collectionAddress, { asset, releaseNumber } = {}) {
  const { connection, marketplace } = hostFor(config);
  const collection = key(collectionAddress);
  const selected = asset ? key(asset) : null;
  const { program, chain, localGenesis, deployment, apiBase, windowRequests } = config;
  const programKey = new PublicKey(program);
  const poolKey = addresses(programKey, new PublicKey(collection)).pool;
  const pool = await verifyPool();
  const useSealed = Boolean(pool.sealedPacks);
  const drop = releaseNumber == null ? pool.activeDrop : Number(releaseNumber);
  if (!Number.isSafeInteger(drop) || drop < 0 || drop > pool.activeDrop) throw Error("Unknown sealed pack drop");
  if (useSealed) {
    const { release } = sealedAddresses(programKey, collection, null, drop);
    const info = await connection.getAccountInfo(release, "confirmed");
    if (!info?.owner.equals(programKey) || !readSealedRelease(info.data).pool.equals(poolKey) || readSealedRelease(info.data).drop !== drop)
      throw Error("Sealed packs will be available once the creator confirms the release");
  }
  const pendingPurchases = receiptStorage("iq-pack-purchase:");
  const purchaseKey = (owner) => packPurchaseKey(chain, program, collection, owner) + (drop ? ":" + drop : "");
  const sealedPending = {
    ...pendingPurchases,
    save: (id, receipt) => pendingPurchases.save(id, { ...receipt, kind: "pack" }),
  };
  const endpoint = (path) => new URL("/packs/" + collection + "/" + path, apiBase);
  const params = { connection, program, collection, chain, localGenesis };
  const client = createPackClient({ ...params, pendingPurchases });
  async function notify(assets) {
    const receipt = await requestJson(endpoint("sealed/notify"), { body: { assets, ...(drop ? { drop } : {}) } });
    if (receipt.accepted !== new Set(assets).size) throw Error("Indexing of the confirmed pack remains pending");
  }
  const askForWindow = (wallet, account) => requestPackWindow({
    wallet, account, chain, program, collection, endpoint: endpoint("window").href,
  });
  const checkout = useSealed ? createSealedPackClient({
    ...params, drop, pendingPurchases: sealedPending, notify,
    requestWindow: windowRequests ? askForWindow : undefined,
  }) : client;
  async function verifyPool() {
    await assertConnectionChain(connection, chain, localGenesis);
    const info = await connection.getAccountInfo(poolKey, "confirmed");
    if (!info?.owner.equals(programKey)) throw Error("The catalog account does not match the pack program");
    const pool = readPool(info.data);
    assertPackDeployment({ ...pool, program }, deployment, collection);
    return pool;
  }
  async function readSale() {
    const sale = await checkout.readSale();
    assertPackDeployment({ ...sale.pool, program }, deployment, collection);
    if (Boolean(sale.pool.sealedPacks) !== useSealed) throw Error("Choose the correct checkout type for this collection");
    return sale;
  }
  const act = (action) => {
    const holder = requireWallet();
    return exclusive("iq-pack:" + collection + ":" + holder.account.address, () => action(holder));
  };
  async function readSealed({ before } = {}) {
    if (!useSealed) throw Error("This collection has no transferable sealed packs");
    const url = endpoint("sealed");
    if (drop) url.searchParams.set("drop", String(drop));
    if (before != null) {
      if (!Number.isSafeInteger(before) || before < 1) throw Error("Invalid sealed history cursor");
      url.searchParams.set("before", String(before));
    }
    const data = await requestJson(url);
    if (data.collectionAddress !== collection || data.program !== program || data.chain !== chain ||
        (data.drop ?? 0) !== drop || !Array.isArray(data.packs) || data.packs.length > 24 ||
        new Set(data.packs.map((pack) => key(pack.asset))).size !== data.packs.length)
      throw Error("Invalid confirmed sealed pack state");
    key(data.packCollection);
    const next = data.pagination?.nextBefore;
    if (next !== null && (!Number.isSafeInteger(next) || next < 1 || (before != null && next >= before)))
      throw Error("Invalid sealed history page");
    return data;
  }
  async function resaleTerms(asset) {
    if (!useSealed || !marketplace) throw Error("Sealed resale is not configured on this host");
    asset = key(asset);
    const pool = await verifyPool();
    if (!pool.sealedPacks) throw Error("This collection has no transferable sealed packs");
    const keys = sealedAddresses(program, collection, asset, drop);
    const [releaseInfo, receiptInfo] = await connection.getMultipleAccountsInfo(
      [keys.release, keys.receipt], "confirmed",
    );
    if ([releaseInfo, receiptInfo].some((info) => !info?.owner.equals(programKey)))
      throw Error("The sealed release or pack receipt could not be verified");
    const release = readSealedRelease(releaseInfo.data);
    const receipt = readSealedPack(receiptInfo.data);
    if (!release.pool.equals(poolKey) || !receipt.release.equals(keys.release) ||
        receipt.asset.toBase58() !== asset || receipt.opened)
      throw Error("The pack is opened or belongs to another release");
    const packCollection = release.packCollection.toBase58();
    const { readAssetAccount } = await import("./asset.js");
    const item = await readAssetAccount(connection, asset);
    if (item.collection !== packCollection) throw Error("The asset is not part of this sealed release");
    return { item, packCollection };
  }
  async function sendVersionedTrade(holder, asset, built) {
    const id = purchaseKey(holder.account.address);
    const pending = await pendingPurchases.load(id);
    if (pending) throw Object.assign(Error("Reconcile the previous sealed action first"), { signature: pending.signature });
    await assertConnectionChain(connection, chain, localGenesis);
    const feature = holder.wallet.features["solana:signTransaction"];
    if (!feature?.supportedTransactionVersions?.includes(0))
      throw Error("Wallet does not support versioned marketplace transactions");
    const unsignedBytes = built.transaction.message.serialize();
    const [output] = await feature.signTransaction({
      account: holder.account,
      chain,
      transaction: built.transaction.serialize(),
    });
    if (!output?.signedTransaction) throw Error("Wallet returned no signed transaction");
    const signed = VersionedTransaction.deserialize(output.signedTransaction);
    const signedBytes = signed.message.serialize();
    if (signedBytes.length !== unsignedBytes.length || signedBytes.some((b, i) => b !== unsignedBytes[i]))
      throw Error("Wallet changed the marketplace transaction message");
    const simulated = await connection.simulateTransaction(signed, { sigVerify: true, commitment: "confirmed" });
    if (simulated.value.err) throw Error("Marketplace transaction simulation rejected: " + JSON.stringify(simulated.value.err));
    const expectedSig = bs58.encode(signed.signatures[0]);
    const validity = await connection.getLatestBlockhash("confirmed");
    await pendingPurchases.save(id, { signature: expectedSig, ...validity, asset, kind: "marketplace" });
    const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false, maxRetries: 3 });
    await connection.confirmTransaction({ ...validity, signature }, "confirmed");
    try {
      await notify([asset]);
      await pendingPurchases.clear(id, signature);
    } catch {
      throw Object.assign(Error("Confirmed on chain. Refresh to reconcile indexing."), { signature, confirmed: true });
    }
    return { signature, asset };
  }
  return {
    ...walletControls(),
    sealed: useSealed,
    localOnly: chain === CHAIN,
    drop,
    latestDrop: pool.activeDrop,
    marketplace: useSealed && Boolean(marketplace),
    readSealed,
    media: (value) => packMedia(config, value),
    async read({ owner, afterSignature, before } = {}) {
      const url = endpoint("state");
      if (owner) owner = key(owner);
      let spectator;
      if (selected) {
        const { readAssetAccount } = await import("./asset.js");
        const item = await readAssetAccount(connection, selected);
        if (item.collection !== collection) throw Error("The selected NFT is not part of this collection");
        if (item.owner === owner) url.searchParams.set("asset", selected);
        else spectator = item;
      }
      if (owner && !spectator) url.searchParams.set("owner", owner);
      if (before != null) {
        if (!Number.isSafeInteger(before) || before < 1) throw Error("Invalid pack history cursor");
        url.searchParams.set("before", String(before));
      }
      if (afterSignature) {
        if (!SIGNATURE.test(afterSignature)) throw Error("Invalid confirmed pack receipt");
        url.searchParams.set("after", afterSignature);
      }
      const data = checkSnapshot(config, collection, spectator ? null : selected, owner, before, await requestJson(url));
      if (spectator) data.avatar = { ...data.avatar, address: selected, name: spectator.name, owner: spectator.owner, exists: true };
      return data;
    },
    readSale,
    purchase: (expectedTotal) => act(async (holder) => {
      await readSale();
      return checkout.purchase({ ...holder, expectedTotal });
    }),
    reconcilePurchase: () => act(async ({ account }) => {
      const receipt = await pendingPurchases.load(purchaseKey(account.address));
      const result = await checkout.reconcilePurchase(account);
      const packReceipt = receipt?.kind === "pack" ||
        (Number.isSafeInteger(receipt?.epoch) && Number.isInteger(receipt?.ticket));
      // The pack service cannot consume Tensor receipts as its read-after floor.
      // An older untyped sealed receipt is refreshed via the index only.
      return {
        ...result,
        asset: receipt?.asset,
        afterSignature: result.state === "confirmed" && packReceipt ? result.signature : undefined,
      };
    }),
    requestWindow: () => act(async ({ wallet, account }) => {
      if (!windowRequests) throw Error("Sale-window requests are disabled");
      await verifyPool();
      return askForWindow(wallet, account);
    }),
    verifyRandomness: (pack) => verifyPackRandomness({
      ...params, epochId: pack.epochId ?? pack.epoch, ticket: pack.ticket ?? pack.ticketIndex ?? pack.sequence,
    }),
    openSealed: (asset) => act(async (holder) => {
      if (!useSealed) throw Error("This collection has no transferable sealed packs");
      await verifyPool();
      return checkout.open({ ...holder, asset: key(asset) });
    }),
    readListings: () => Promise.resolve([]),
    listSealed: ({ asset, price, currency }) => act(async (holder) => {
      const { item } = await resaleTerms(asset);
      if (item.owner !== holder.account.address) throw Error("The selected wallet no longer owns this pack");
      const built = await requestSealedListTx({
        apiBase, mint: item.asset, owner: item.owner, price: BigInt(price), currency,
      });
      return sendVersionedTrade(holder, item.asset, built);
    }),
    buyListedSealed: ({ listing, maximumAmount, currency }) => act(async (holder) => {
      const { item } = await resaleTerms(listing.asset);
      if (holder.account.address === listing.seller) throw Error("Use a different wallet to buy this listing");
      const built = await requestSealedBuyTx({
        apiBase, mint: item.asset, buyer: holder.account.address, owner: listing.seller,
        maxPrice: BigInt(maximumAmount), currency,
      });
      return sendVersionedTrade(holder, item.asset, built);
    }),
    cancelSealedListing: ({ listing }) => act(async (holder) => {
      const { item } = await resaleTerms(listing.asset);
      const built = await requestSealedDelistTx({
        apiBase, mint: item.asset, owner: holder.account.address,
      });
      return sendVersionedTrade(holder, item.asset, built);
    }),
    changeEquipment: ({ avatar, trait, remove }) => act(async (holder) => {
      await verifyPool();
      return client.changeEquipment({ ...holder, avatar: key(avatar), trait: key(trait), remove });
    }),
    restoreOriginal: (avatar) => act(async (holder) => {
      await verifyPool();
      return client.restoreOriginal({ ...holder, avatar: key(avatar) });
    }),
    enableOutfits: (avatar) => act(async (holder) => {
      avatar = key(avatar);
      const url = new URL("/creator/packs/outfit-context", apiBase);
      url.search = new URLSearchParams({ asset: avatar, collection, owner: holder.account.address });
      const context = await requestJson(url);
      const creatorWallet = standardWallets(CHAIN).find((wallet) => accountFor(wallet, context.admin));
      const creatorAccount = accountFor(creatorWallet, context.admin);
      const signature = await enableOutfits({ ...params, ...holder, creatorWallet, creatorAccount, context, expectedAsset: avatar, deployment });
      client.invalidate(avatar);
      return signature;
    }),
  };
}

export function packCreator(config) {
  const { connection, burners } = hostFor(config);
  if (!config.creator) throw Error("Pack creator is disabled");
  const { apiBase, chain, localGenesis, program, deployment, gateway } = config;
  const authParams = { connection, chain, localGenesis };
  const endpoint = (action) => new URL("/creator/packs/" + action, apiBase);
  const pendingTransactions = receiptStorage("iq-pack-setup:");
  const pendingFunding = receiptStorage("iq-pack-media-funding:");
  const pendingRefund = receiptStorage("iq-pack-media-refund:");
  const recoveryKey = (owner) => "iq-pack-funding-recovery:" + localGenesis + ":" + owner;
  const recovery = (owner) => JSON.parse(localStorage.getItem(recoveryKey(owner)) || "null");
  async function reconcileFunding(owner, id) {
    return reconcilePackTransaction({
      ...authParams, pendingPurchases: pendingFunding, key: id,
      afterConfirmation: (receipt) => {
        const record = recovery(owner);
        if (!record || record.id !== id || record.lastFundingSignature === receipt.signature) return;
        const funded = record.funded + receipt.fundedLamports;
        if (!Number.isSafeInteger(funded) || funded <= record.funded) throw Error("Invalid funding receipt");
        localStorage.setItem(recoveryKey(owner), JSON.stringify({
          ...record, funded, lastFundingSignature: receipt.signature,
        }));
      },
    });
  }

  let signIn;
  async function authorizePackCreator() {
    const holder = requireWallet();
    const owner = holder.account.address;
    if (signIn?.owner !== owner || signIn?.wallet !== holder.raw) {
      const genesis = await assertConnectionChain(connection, chain, localGenesis);
      signIn = {
        owner, wallet: holder.raw,
        session: createPackCreatorAuth({
          ...holder, chain, program, genesis, site: location.origin, endpoint: endpoint("auth").href,
        }),
      };
    }
    return signIn.session.headers();
  }
  async function burnerFor(holder) {
    const address = holder.account.address;
    const record = recovery(address);
    const purpose = record ? record.purpose : "pack-media";
    const cacheKey = address + ":" + (purpose || "inscription");
    if (burners.has(cacheKey)) return burners.get(cacheKey);
    const { deriveBurner } = await import("./burner.js");
    const work = deriveBurner((bytes) => signWalletMessage({
      ...holder, chain, message: new TextDecoder().decode(bytes),
    }), purpose).catch((error) => { burners.delete(cacheKey); throw error; });
    burners.set(cacheKey, work);
    return work;
  }
  async function budgetFor(kit, burner) {
    const { getAccountRent, estimateCost } = await import("./burner.js");
    await assertConnectionChain(connection, chain, localGenesis);
    return mediaFundingBudget(kit, await getAccountRent(connection, burner.publicKey), estimateCost);
  }
  const act = (action) => {
    const holder = requireWallet();
    return exclusive("iq-pack-creator:" + holder.account.address, () => action(holder));
  };
  async function dropTerms(collection, owner) {
    collection = key(collection);
    await assertConnectionChain(connection, chain, localGenesis);
    const programKey = new PublicKey(program);
    const { pool: poolKey, ops } = sealedAddresses(program, collection);
    const info = await connection.getAccountInfo(poolKey, "confirmed");
    if (!info?.owner.equals(programKey)) throw Error("No pack pool exists for this collection.");
    const pool = readPool(info.data);
    assertPackDeployment({ ...pool, program }, deployment, collection);
    if (pool.authority.toBase58() !== owner || !pool.sealedPacks || pool.retired)
      throw Error("Only the creator of an active sealed collection can add a drop.");
    const { release } = sealedAddresses(program, collection, null, pool.activeDrop);
    const receipt = await connection.getAccountInfo(release, "confirmed");
    if (!receipt?.owner.equals(programKey)) throw Error("The current drop is unavailable.");
    const latest = readSealedRelease(receipt.data);
    if (latest.drop !== pool.activeDrop || !latest.pool.equals(poolKey))
      throw Error("The current drop does not match this collection.");
    const inventory = pool.definitions.reduce((sum, item) => sum + item.remaining, 0);
    const balance = await connection.getBalance(ops, "confirmed");
    return { latest, ops, balance, outstanding: pool.outstandingTraits,
      capacity: Math.max(0, Math.floor((inventory - pool.outstandingTraits) / 4)) };
  }
  function dropReserve({ outstanding, balance }, supply) {
    return Math.max(0, (outstanding + 4 * supply) * CLAIM_BUDGET_LAMPORTS + PROVIDER_RESERVE_LAMPORTS - balance);

  }
  return {
    ...walletControls(),
    assertReviewedKit,
    authorizePackCreator,
    hasRecoverableFunding: (owner) => Boolean(owner && recovery(owner)),
    readDropTerms: (collection) => dropTerms(collection, requireWallet().account.address),
    dropReserve,
    publishDrop: (collection, reviewed) => act(async (holder) => {
      const owner = holder.account.address;
      const id = [chain, owner, key(collection), reviewed.drop].join(":");
      const pending = await reconcilePackTransaction({ ...authParams, pendingPurchases: pendingTransactions, key: id });
      if (pending.state === "unresolved")
        throw Error("Check the previous drop transaction before signing again.");
      if (pending.state === "confirmed") return pending.signature;
      const terms = await dropTerms(collection, owner);
      const { latest, capacity } = terms;
      if (latest.unminted || latest.drop + 1 !== reviewed.drop || reviewed.supply > capacity)
        throw Error("The drop or available supply changed. Review it again.");
      const reserve = dropReserve(terms, reviewed.supply);
      if (reserve > reviewed.reserve) throw Error("Delivery funding increased. Review the drop again.");
      const packCollection = Keypair.generate();
      const tx = new Transaction();
      if (reserve) tx.add(SystemProgram.transfer({ fromPubkey: new PublicKey(owner), toPubkey: terms.ops, lamports: reserve }));
      const ix = initializeSealedRelease({ ...reviewed, program, collection, creator: owner, packCollection: packCollection.publicKey });
      const signature = await sendWalletTransaction({
        ...authParams, ...holder, transaction: tx.add(ix),
        additionalSigners: [packCollection],
        beforeSubmit: (receipt) => pendingTransactions.save(id, receipt),
      });
      await pendingTransactions.clear(id, signature);
      return signature;
    }),
    async request(action, body, { signal } = {}) {
      action = action.replace(/^\/creator\/packs\//, "");
      if (!["validate", "publish", "finalize"].includes(action)) throw Error("Unsupported pack creator action");
      if (action !== "validate" && body?.sourceConsent !== true) throw Error("Review source publication before publishing packs");
      const holder = requireWallet();
      const headers = await authorizePackCreator();
      if (!holder.wallet.accounts.length) throw Error("Creator wallet changed; reconnect before continuing");
      const result = await requestJson(endpoint(action), {
        headers, body: { ...body, owner: holder.account.address }, signal,
      });
      if (action === "finalize") {
        const collection = key(body.collection);
        const pool = addresses(new PublicKey(program), new PublicKey(collection)).pool.toBase58();
        if (result.stage !== "confirmed" || result.collection !== collection || result.pool !== pool ||
            !SIGNATURE.test(result.renderKit))
          throw Error("The pack finalization receipt could not be verified");
        refreshPackHost();
      }
      return result;
    },
    async quotePackMedia({ kit }) {
      const burner = await burnerFor(requireWallet());
      return { mediaFundingLamports: await budgetFor(kit, burner) };
    },
    publishPackSetup: ({ setup, collection, operationsReserveLamports, sealedRelease }) => act((holder) =>
      publishPackSetup({ ...authParams, ...holder, setup, expectedCollection: key(collection), deployment, operationsReserveLamports, sealedRelease, pendingTransactions }),
    ),
    publishPackMedia: ({ kit, draftId, collection, readSource, maxFundingLamports, recoveredSignature, onProgress }) => act(async (holder) => {
      const burner = await burnerFor(holder);
      const owner = holder.account.address;
      const budget = await budgetFor(kit, burner);
      if (!Number.isSafeInteger(maxFundingLamports) || budget > maxFundingLamports)
        throw Error("Review the pack media funding estimate again");
      const id = [chain, owner, key(collection), draftId].join(":");
      const storageKey = "iq-pack-publication:" + id;
      const checkpoint = JSON.parse(localStorage.getItem(storageKey) || "{}");
      if (checkpoint.pending && !checkpoint.pending.signature && !recoveredSignature)
        throw Object.assign(Error("Enter the confirmed media inscription signature to resume."),
          { code: "PACK_MEDIA_RECEIPT_REQUIRED" });
      const pending = await reconcileFunding(owner, id);
      if (pending.state === "unresolved")
        throw Object.assign(Error("Confirm the previous media funding transfer before retrying"), { signature: pending.signature });
      const interrupted = recovery(owner);
      if (interrupted && interrupted.id !== id)
        throw Error("Resume or recover the previously funded pack setup before funding another draft.");
      const balance = await connection.getBalance(burner.publicKey, "confirmed");
      const deficit = budget - balance;
      if (deficit > 0) {
        if (!interrupted) localStorage.setItem(recoveryKey(owner), JSON.stringify({ id, baseline: balance, funded: 0, purpose: "pack-media" }));
        const transaction = new Transaction().add(SystemProgram.transfer({
          fromPubkey: new PublicKey(owner), toPubkey: burner.publicKey, lamports: deficit,
        }));
        await sendWalletTransaction({
          ...authParams, ...holder, transaction,
          beforeSubmit: (receipt) => pendingFunding.save(id, { ...receipt, fundedLamports: deficit }),
        });
        const confirmedFunding = await reconcileFunding(owner, id);
        if (confirmedFunding.state !== "confirmed") throw Error("Media funding still needs confirmation.");
      }
      const sdk = await import("@iqlabs-official/solana-sdk");
      sdk.setRpcUrl(connection.rpcEndpoint);
      const context = await createIqMediaContext({
        ...authParams, sdk, gateway, owner,
        signer: {
          publicKey: burner.publicKey,
          async signTransaction(tx) {
            if (!holder.wallet.accounts.length) throw Error("Creator wallet changed; reconnect before continuing");
            tx.partialSign(burner);
            return tx;
          },
        },
        saveCheckpoint: (value) => localStorage.setItem(storageKey, JSON.stringify(value)),
        onProgress: typeof onProgress === "function" ? (progress) =>
          onProgress({ ...progress, file: checkpoint.pending?.key?.startsWith("image:") ? checkpoint.pending.key.slice(6) : progress.name }) : undefined,
      });
      await publishKitArtifacts(kit, readSource, { ...context, recoveredSignature }, checkpoint);
      return checkpoint;
    }),
    sweepPackFunding: () => act(async (holder) => {
      const owner = holder.account.address;
      const record = recovery(owner);
      if (!record) return 0;
      const reconcile = (receipts) => reconcilePackTransaction({ ...authParams, pendingPurchases: receipts, key: record.id });
      const refund = await reconcile(pendingRefund);
      if (refund.state === "unresolved") throw Error("The prior refund is still awaiting confirmation.");
      if (refund.state === "confirmed") {
        localStorage.removeItem(recoveryKey(owner));
        return 0;
      }
      if ((await reconcileFunding(owner, record.id)).state === "unresolved")
        throw Error("The prior funding transfer is still awaiting confirmation.");
      const { sweep } = await import("./burner.js");
      const burner = await burnerFor(holder);
      if (!holder.wallet.accounts.length) throw Error("Creator wallet changed; reconnect before continuing");
      const refunded = await sweep(connection, burner, new PublicKey(owner), {
        retainLamports: record.baseline,
        maxDebitLamports: recovery(owner).funded,
        beforeSubmit: (receipt) => pendingRefund.save(record.id, receipt),
      });
      if (refunded && (await reconcile(pendingRefund)).state !== "confirmed")
        throw Error("Refund still needs confirmation.");
      localStorage.removeItem(recoveryKey(owner));
      return refunded;
    }),

  };
}
