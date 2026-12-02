import { getPackHost, packCollection } from "../../chain/packs.js";
import { esc, shortAddr } from "../../ui/fmt.js";
import { nftMarketOf } from "../../services/markets.js";
import { held } from "../../services/nft-backend.js";
import { frame } from "./launchpad.js";
import { packUrl, wardrobeUrl } from "./pack-links.js";
import { connectPackWallet } from "./pack-wallet-ui.js";
import { initialPoolShares, TIER_COLORS } from "./packs-rarity.js";

const SLOT_NAMES = ["Hair", "Clothing", "Background"];
const PACK_LABELS = { sealed: "Unopened", requested: "Randomness requested", fulfilled: "Ready to settle", settled: "Opened" };
const amount = new Intl.NumberFormat("en-US", { maximumFractionDigits: 9 });
const sol = (lamports) => amount.format(Number(lamports) / 1e9) + " SOL";
const openingNumber = (pack) => "Pack " + (Number(pack.id) + 1);
const signatureOf = (result) => typeof result === "string" ? result : result?.signature;

function shell(root) {
  const area = frame(root, `
    <link rel="stylesheet" href="./src/styles/packs.css">
    <link rel="stylesheet" href="./public/packs/pack-opening.css">
    <section class="win pk-shell" aria-label="Trait packs">
      <div class="wh"><span>packs.exe</span><a class="wh-right wh-x" href="?view=nft">← NFT launchpad</a></div>
      <div class="pk-body"><p class="cm" role="status">Reading pack collections…</p></div>
    </section>
  `);
  area.closest(".nf-page").classList.add("nf-pack-page");
  return area.querySelector(".pk-body");
}

export function render(root, query) {
  const collection = query.get("packs"), asset = query.get("outfit"), releaseNumber = query.get("drop");
  const wardrobe = Boolean(asset) || query.has("wardrobe");
  const body = shell(root);
  let dispose = () => {};
  load().catch((error) => {
    if (body.isConnected) body.innerHTML = `<p class="pk-error" role="alert">${esc(error.message)}</p>`;
  });
  async function load() {
    const config = await getPackHost();
    if (!body.isConnected) return;
    const entry = config?.collections.find((item) => item.collection === collection || item.slug === collection);
    if (!entry) {
      body.innerHTML = `<h1 class="pk-title">Trait packs</h1><p class="cm">Packs are unavailable for this collection.</p><a class="btn2" href="?view=nft">All collections</a>`;
    } else {
      const client = await packCollection(config, entry.collection, { asset, releaseNumber });
      if (body.isConnected) dispose = await showCollection(root, body, config, entry, client, asset, wardrobe);
    }
  }
  return () => dispose();
}

async function showCollection(root, body, config, entry, client, requestedAsset, wardrobe) {
  const name = entry.title || entry.slug || shortAddr(entry.collection);
  const chainLabel = config.chain === "solana:localnet" ? "Surfpool · Test SOL" : config.chain === "solana:devnet" ? "Devnet · Test SOL" : "Solana";
  const drop = client.sealed ? client.drop : undefined;
  const panel = body.closest(".pk-shell");
  panel.classList.add("pk-focus");
  panel.classList.remove("win");
  panel.querySelector(".wh").hidden = true;
  const backHref = entry.slug ? `?view=nft&c=${encodeURIComponent(entry.slug)}` : "?view=nft";
  const backLabel = entry.slug ? "← Collection" : "← Collections";
  body.innerHTML = `
    <div class="pk-toolbar">
      <nav class="pk-view-links" aria-label="Trait pack views">
        <a class="pk-quiet" href="${wardrobe ? packUrl(entry.collection, "", drop) : backHref}">${wardrobe ? "← Packs" : backLabel}</a>
        ${wardrobe ? "" : `<a class="pk-quiet" data-pack="wardrobe-link" href="${wardrobeUrl(entry.collection, undefined, drop)}">Your traits</a>`}
      </nav>
      <div class="pk-wallet" data-pack="wallet"></div>
    </div>
    <div class="pk-header">
      <div><h1 class="pk-title">${wardrobe ? "Your outfit" : esc(name)}</h1><p class="pk-sub">${wardrobe ? `Choose a ${esc(name)} NFT and build its outfit.` : "Open a pack to find four traits."} <span class="pk-chain">${chainLabel}</span></p></div>
      <div class="pk-checkout" ${wardrobe ? "hidden" : ""}>
        <div data-pack="sale"></div>
        <div class="pk-actions" data-pack="actions"></div>
      </div>
    </div>
    ${!wardrobe && client.sealed && client.latestDrop > 0 ? `<nav class="pk-actions pk-drops" aria-label="Pack drops">
      ${client.drop > 0 ? `<a class="btn2" href="${packUrl(entry.collection, "", client.drop - 1)}">Previous drop</a>` : ""}
      <span class="chip">Drop ${client.drop + 1} of ${client.latestDrop + 1}</span>
      ${client.drop < client.latestDrop ? `<a class="btn2" href="${packUrl(entry.collection, "", client.drop + 1)}">Next drop</a>` : ""}
    </nav>` : ""}
    <section class="pk-window pk-workspace${wardrobe ? " pk-wardrobe" : ""}" aria-label="${wardrobe ? "Your traits" : "Pack opening"}">
      <p class="pk-status" data-pack="status" role="status">Loading…</p>
      <p class="pk-error" data-pack="error" role="alert" hidden></p>
      ${wardrobe ? `
        <div class="pk-panel">
          <h2 class="pk-inventory-heading">Your traits <span data-pack="count"></span></h2>
          <div data-pack="picker" hidden></div>
          <div data-pack="inventory"></div>
        </div>` : `
        <div class="pk-stage" data-pack="stage">
          <div class="pk-seal-stage" data-pack="seal"></div>
          <div class="pk-opening" data-pack="opening" hidden></div>
        </div>
        <details class="pk-details"><summary>Pack contents and odds</summary><ul class="pk-list pk-odds" data-pack="odds"></ul></details>
        ${client.sealed ? `<details class="pk-details" hidden><summary>Your sealed packs</summary>
          <div data-pack="sealed"></div><div class="pk-actions" data-pack="sealed-pagination"></div>
        </details>` : ""}
        ${client.marketplace ? `<details class="pk-details"><summary>Listed packs</summary><div data-pack="listings"></div></details>` : ""}
        <details class="pk-details pk-history" hidden><summary>Your openings</summary>
          <div data-pack="history"></div><div class="pk-actions" data-pack="pagination"></div>
          <p class="pk-receipt" data-pack="proof" role="status" hidden></p>
          <p class="pk-receipt" data-pack="receipt" hidden></p>
        </details>`}
    </section>`;
  const ui = Object.fromEntries(Array.from(body.querySelectorAll("[data-pack]"), (node) => [node.dataset.pack, node]));
  const owner = () => client.currentWallet();
  let state, sale, buyState = "none", selected, before, animation, unsubscribe, timer, deadline, lastReceipt;
  let sealedState, sealedBefore, selectedSealed, listings;
  let disposed = false, busy = false, sequence = 0, lastWallet;
  let keepOpening = !wardrobe, buyMore = false;
  const opened = new Map();
  const askingPrices = new Map();
  const drawn = new WeakMap();
  const isCurrent = () => !disposed && body.isConnected;
  const say = (text) => { if (isCurrent()) ui.status.textContent = text; };
  function update(node, html) {
    if (drawn.get(node) === html) return;
    node.innerHTML = html;
    drawn.set(node, html);
  }
  function fail(error) {
    if (!isCurrent()) return;
    ui.error.textContent = error.message || "Could not complete this action.";
    ui.error.hidden = false;
  }

  const observer = new MutationObserver(() => { if (!body.isConnected) dispose(); });
  observer.observe(root, { childList: true });
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    observer.disconnect();
    unsubscribe?.();
    animation?.dispose();
  }

  const currentPack = () => keepOpening ? state?.packs.find((pack) => pack.address === selected && pack.owner === owner()) : null;
  const taken = () => state?.packs.filter((pack) => pack.owner === owner()) || [];
  const sealedPack = () => sealedState?.packs.find((pack) => pack.asset === selectedSealed && pack.opener === owner());
  const category = (trait) => state?.slotLabels?.[trait.slot] || SLOT_NAMES[trait.slot] || "Trait";
  function confirmedTraits(pack) {
    if (pack?.status !== "settled") return [];
    const ids = pack.traitAddresses;
    if (!Array.isArray(ids) || ids.length !== 4 || new Set(ids).size !== 4) {
      throw new Error("Four unique confirmed traits are required to reveal.");
    }
    const traits = ids.map((id) => state.traits.find((trait) => trait.address === id));
    if (traits.some((trait) => !trait)) throw new Error("A confirmed trait is missing from this read. Refresh to continue.");
    return traits;
  }

  async function read({ signature, preferNew = false } = {}) {
    const revision = ++sequence;
    const wallet = owner();
    const known = new Set(taken().map((pack) => pack.address));
    const wait = await Promise.allSettled([
      client.read({ owner: wallet || undefined, afterSignature: signature, before: sealedPack()?.epoch != null ? Number(sealedPack().epoch) + 1 : before }),
      wardrobe ? null : client.readSale(),
      client.sealed && !wardrobe ? client.readSealed({ before: sealedBefore }) : null,
    ]);
    if (!isCurrent() || revision !== sequence || owner() !== wallet) return;
    if (wait[0].status === "rejected") throw wait[0].reason;
    state = wait[0].value;
    sale = wait[1].status === "fulfilled" ? wait[1].value : null;
    const mine = taken();
    if (client.sealed && !wardrobe) {
      if (wait[2].status === "rejected") throw wait[2].reason;
      sealedState = wait[2].value;
      if (client.marketplace) {
        listings = await client.readListings(sealedState.packs.filter((pack) => !pack.opened).map((pack) => pack.asset))
          .catch(() => null);
        if (!isCurrent() || revision !== sequence || owner() !== wallet) return;
      }
      if (!selectedSealed && keepOpening && wallet) {
        selectedSealed = sealedState.packs.find((item) => item.opener === wallet && item.opened && item.status !== "refunded" && item.status !== "ready")?.asset;
      }
      const started = sealedPack();
      selected = started && mine.find((pack) => Number(pack.epoch) === Number(started.epoch) && Number(pack.sequence) === Number(started.ticket))?.address;
    } else if (!wardrobe) {
      if (preferNew) {
        keepOpening = true;
        selected = mine.find((pack) => !known.has(pack.address))?.address || selected;
      }
      if (!mine.some((pack) => pack.address === selected)) {
        selected = (mine.find((pack) => pack.status !== "settled") || mine.at(-1))?.address;
      }
    }
    draw();
  }

  async function walletChanged() {
    if (!isCurrent() || owner() === lastWallet) return;
    lastWallet = owner();
    ++sequence;
    clearTimeout(timer);
    state = undefined;
    sale = undefined;
    sealedState = undefined;
    sealedBefore = undefined;
    selectedSealed = undefined;
    listings = undefined;
    selected = undefined;
    before = undefined;
    deadline = 0;
    lastReceipt = undefined;
    keepOpening = !wardrobe;
    buyMore = false;
    buyState = "none";
    opened.clear();
    askingPrices.clear();
    if (ui.proof) ui.proof.hidden = true;
    ui.error.hidden = true;
    draw();
    if (ui.picker) ui.picker.hidden = true;
    if (wardrobe && lastWallet && entry.slug) {
      const wallet = lastWallet;
      held(wallet).then((items) => {
        if (!isCurrent() || owner() !== wallet) return;
        const owned = items.filter((item) => item.slug === entry.slug && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(item.asset || ""));
        const selectedAsset = requestedAsset || state?.avatar.address;
        ui.picker.innerHTML = owned.length ? `<label for="pk-outfit-select">Your collection NFT</label>
          <select class="inp" id="pk-outfit-select">
            <option value="" ${owned.some((item) => item.asset === selectedAsset) ? "" : "selected"} disabled>Choose an NFT</option>
            ${owned.map((item) => `<option value="${esc(item.asset)}" ${item.asset === selectedAsset ? "selected" : ""}>${esc(item.name || "#" + item.index)}</option>`).join("")}
          </select>` : `<p class="cm">This wallet has no NFTs from this collection.</p>
          <a class="btn2" href="?view=nft&amp;c=${encodeURIComponent(entry.slug)}">View collection</a>`;
        ui.picker.hidden = false;
      }).catch(() => {
        if (!isCurrent() || owner() !== wallet) return;
        ui.picker.textContent = "Could not load your collection NFTs.";
        ui.picker.hidden = false;
      });
    }
    try {
      const result = !wardrobe && owner() && await client.reconcilePurchase();
      if (!isCurrent() || lastWallet !== owner()) return;
      buyState = result?.state || "none";
      if (buyState === "confirmed") lastReceipt = result.signature;
      await read({ signature: result?.afterSignature });
      say(buyState === "unresolved" ? "This purchase is awaiting confirmation." : "");
    } catch (error) { fail(error); }
  }

  function follow(pack) {
    clearTimeout(timer);
    const pendingSealed = selectedSealed && pack?.status !== "settled" && sealedPack()?.status !== "refunded";
    if ((!pendingSealed && (!pack || pack.status === "settled")) || busy) return;
    if (!deadline) deadline = Date.now() + 90_000;
    if (Date.now() >= deadline) return;
    timer = setTimeout(() => {
      read().then(() => { if (currentPack()?.status === "settled") say(""); }).catch(fail);
    }, 2500);
  }

  const button = (label, action, disabled = false, primary = false, attrs = "") =>
    `<button type="button" class="${primary ? "btn" : "btn2"}" data-action="${esc(action)}" ${disabled ? "disabled" : ""} ${attrs}>${esc(label)}</button>`;

  function draw() {
    if (!isCurrent()) return;
    const wallet = owner();
    update(ui.wallet, wallet ? `<span class="chip" title="${esc(wallet)}">${esc(shortAddr(wallet))}</span>${`<button class="pk-quiet" data-action="connect" ${busy ? "disabled" : ""}>Switch wallet</button>`}` :
      button("Connect wallet", "connect", busy));
    if (wardrobe) {
      const select = ui.picker.querySelector("select");
      if (select) {
        select.disabled = busy;
        if (state?.avatar.address && !requestedAsset) select.value = state.avatar.address;
      }
      const count = paintInventory(ui.inventory, client, state, wallet, requestedAsset, busy);
      ui.count.textContent = wallet && state ? count : "";
      return;
    }
    const pack = currentPack();
    const pool = sale?.pool;
    const canBuy = Boolean(sale?.canPurchase && pool?.totalPrice != null);
    const canRequest = Boolean(pool?.totalPrice != null && !canBuy && (sale.release?.unminted ?? 1) > 0 && config.windowRequests && client.requestWindow);
    const blocked = buyState === "unresolved" || busy;
    const waiting = pack ? pack.status !== "settled" : Boolean(selectedSealed && sealedPack()?.status !== "refunded");
    const appearance = state?.appearance;
    try {
      const cover = appearance?.cover && client.media(appearance.cover);
      const logo = appearance?.logo && client.media(appearance.logo);
      for (const [property, media] of [["--pk-series-art", cover], ["--pk-series-logo", logo]]) {
        if (media) ui.stage.style.setProperty(property, "url(" + JSON.stringify(media) + ")");
        else ui.stage.style.removeProperty(property);
      }
    } catch {
      ui.stage.style.removeProperty("--pk-series-art");
      ui.stage.style.removeProperty("--pk-series-logo");
    }
    for (const [property, copy, limit] of [
      ["--pk-series-title", appearance?.title, 40],
      ["--pk-series-subtitle", appearance?.subtitle, 80],
      ["--pk-series-name", appearance?.collectionName, 80],
    ]) {
      if (typeof copy === "string" && !/[\x00-\x1f]/.test(copy)) {
        ui.stage.style.setProperty(property, JSON.stringify([...copy.trim()].slice(0, limit).join("")));
      } else ui.stage.style.removeProperty(property);
    }
    const inventoryPack = buyState !== "unresolved" && wallet && sealedState?.packs.find((item) => item.owner === wallet && !item.opened &&
      (!client.marketplace || listings && !listings.some((listing) => listing.asset === item.asset)));
    const revealing = pack?.status === "settled";
    const shopping = !revealing && !waiting && (!inventoryPack || buyMore);
    const showOwned = Boolean(!revealing && !waiting && inventoryPack);
    const foil = '<span class="rco-pack-wrap" aria-hidden="true"></span>';
    update(ui.seal, `<div class="pk-seal-art">${showOwned ?
      `<button type="button" class="rco-pack-sealed iq-confirmed-seal" data-action="open-sealed" data-pack-id="${esc(inventoryPack.asset)}" aria-label="Open pack" ${blocked ? "disabled" : ""}>${foil}</button>` :
      `<div class="rco-pack-sealed iq-confirmed-seal" role="img" aria-label="Trait Booster pack">${foil}</div>`}</div>
      ${showOwned ? '<p class="pk-seal-hint">Tap the pack to open it.</p>' : ""}`);
    ui.seal.hidden = Boolean(revealing && animation);
    ui.opening.hidden = !ui.seal.hidden;
    ui.sale.innerHTML = !shopping ? "" :
      pool?.totalPrice != null ? `<strong class="pk-amount">${sol(pool.totalPrice)}</strong>
        <span class="pk-balance">Includes ${sol(pool.platformFee)} platform fee · Network costs extra</span>
        ${sale.release ? `<span class="cm">${sale.release.unminted} of ${sale.release.supply} left</span>` : ""}` : "";
    update(ui.actions, [
      !revealing && !waiting && buyState === "unresolved" ? button("Check purchase", "purchase-status", busy) : "",
      showOwned && !buyMore && canBuy ? button("Buy more packs", "buy-more", blocked) : "",
      shopping && wallet && canBuy ? button("Buy pack", "buy", blocked, true) : "",
      shopping && wallet && canRequest ? button("Request opening window", "window", blocked) : "",
      waiting ? button("Check status", "refresh", busy) : "",
      revealing ? button("Back to shop", "reset", busy) : "",
    ].join(""));
    ui.history.closest("details").hidden = !wallet || !taken().length && before == null;
    update(ui.history, taken().map((item) => `<div class="pk-history-row">
      ${button(openingNumber(item), "select", busy, false, `data-pack-id="${esc(item.address)}" aria-pressed="${item.address === pack?.address}"`)}
      <span class="cm">${PACK_LABELS[item.status] || "Checking state"}</span>
      ${item.status === "settled" && item.traitAddresses?.length === 4 ? `<details><summary>View items</summary><ul>${item.traitAddresses.map((id) => state.traits.find((trait) => trait.address === id)).filter(Boolean).map((trait) => `<li>${esc(trait.name)}</li>`).join("")}</ul></details>` : ""}
      ${item.status === "settled" && client.verifyRandomness ? button("Verify draw", "proof", busy, false, `data-pack-id="${esc(item.address)}"`) : ""}
    </div>`).join("") || '<p class="cm">No confirmed openings for this wallet.</p>');
    ui.pagination.innerHTML = (before != null ? button("Latest", "latest", busy) : "") +
      (state?.pagination?.nextBefore != null ? button("Earlier", "earlier", busy) : "");
    const receipt = lastReceipt || state?.receipts?.at(-1)?.signature;
    ui.receipt.hidden = !receipt;
    ui.receipt.textContent = receipt ? "Confirmed receipt · " + receipt : "";
    const stock = state?.stock || [];
    const showOdds = stock.length && stock.every((trait) => Number.isSafeInteger(trait.initialSupply)) && stock.some((trait) => trait.initialSupply > 0);
    const shares = new Map(showOdds ? initialPoolShares(stock).map((row) => [row.id, row.perDrawShare]) : []);
    ui.odds.innerHTML = stock.map((trait) => `<li><div>${esc(trait.name)}
      ${trait.creatorTier ? `<small>${esc(trait.creatorTier)}</small>` : ""}</div>
      <span>${esc(trait.remaining)} left${shares.has(trait.id) ? " · " + (shares.get(trait.id) * 100).toFixed(2) + "% starting share per draw" : ""}</span></li>`).join("") ||
      '<li>Contents unavailable.</li>';
    if (client.sealed) {
      const own = sealedState?.packs.filter((item) => wallet && (item.owner === wallet || item.opener === wallet)) || [];
      ui.sealed.closest("details").hidden = !wallet || !own.length && sealedBefore == null;
      update(ui.sealed, own.map((item) => {
        const target = `data-pack-id="${esc(item.asset)}"`;
        const listing = listings?.find((itemListing) => itemListing.asset === item.asset);
        const tradingReady = !client.marketplace || listings != null;
        const status = item.opened ? ({ ready: "Traits ready", refunded: "Price refunded" })[item.status] || "Preparing randomness" : "Unopened pack NFT";
        return `<div class="pk-history-row"><strong>Pack ${Number(item.serial) + 1}</strong><span class="cm">${listing ? "Listed" : status}</span>
          ${!item.opened && item.owner === wallet && !listing && (revealing || waiting || item !== inventoryPack) ? button("Open pack", "open-sealed", blocked || !tradingReady, false, target) : ""}
          ${!item.opened && item.owner === wallet && tradingReady && client.marketplace && !listing ? `
            <label class="pk-ask"><span class="cm">Asking price</span><input class="inp" inputmode="decimal" placeholder="SOL" data-list-price="${esc(item.asset)}" value="${esc(askingPrices.get(item.asset) || "")}"></label>
            ${button("List pack", "list", blocked, false, target)}` : ""}
          ${item.opened && item.status === "ready" ? button("Show opening", "show-sealed", busy, false, target) : ""}</div>`;
      }).join("") || `<p class="cm">${wallet ? "No sealed packs on this page." : "Connect a wallet to see your sealed packs."}</p>`);
      ui["sealed-pagination"].innerHTML = (sealedBefore != null ? button("Latest packs", "sealed-latest", busy) : "") +
        (sealedState?.pagination?.nextBefore != null ? button("Earlier packs", "sealed-earlier", busy) : "");
    }
    if (client.marketplace) {
      update(ui.listings, listings?.map((listing) => {
        const pack = sealedState?.packs.find((item) => item.asset === listing.asset);
        if (!pack) return "";
        const own = wallet === listing.seller, target = `data-pack-id="${esc(listing.asset)}"`;
        return `<div class="pk-history-row"><strong>Pack ${Number(pack.serial) + 1}</strong><span class="cm">${sol(listing.price)} asking price</span>
          ${own ? button("Cancel listing", "cancel-listing", blocked, false, target) :
            wallet && listing.supported && !listing.expired ? button("Buy listed pack", "buy-listed", blocked, false, target) : ""}</div>`;
      }).join("") || `<p class="cm">${listings == null ? "Confirmed listings are unavailable." : "No listed packs on this page."}</p>`);
    }
    try {
      const rewards = confirmedTraits(pack);
      const definitions = new Map(stock.map((item) => [item.id, item]));
      if (rewards.length && !opened.has(pack.address)) opened.set(pack.address, new Set());
      if (animation) animation.update({
        cards: rewards.map((trait) => {
          const tier = definitions.get(trait.definition)?.creatorTier;
          return { id: trait.address, name: trait.name, category: category(trait), image: client.media(trait.image), creatorTier: tier, rarity: Object.hasOwn(TIER_COLORS, tier) ? tier : "common" };
        }),
        opened: [...(opened.get(pack?.address) || [])],
        packId: pack?.address || null,
        interactive: !busy,
      });
    } catch (error) {
      animation?.update({ cards: [], opened: [], packId: null, interactive: false });
      fail(error);
    }
    follow(pack);
  }

  async function action(event) {
    const control = event.target.closest("button[data-action]");
    if (!control || control.disabled || busy) return;
    const name = control.dataset.action, oldWallet = owner();
    const asking = control.closest(".pk-history-row")?.querySelector("[data-list-price]")?.value.trim();
    const listing = listings?.find((item) => item.asset === control.dataset.packId);
    const resale = ["list", "cancel-listing", "buy-listed"].includes(name);
    const financial = name === "buy" || name === "open-sealed" || resale;
    if (name === "buy-more") {
      buyMore = true;
      draw();
      ui.actions.querySelector('[data-action="buy"]')?.focus();
      return;
    }
    if (name === "select" || name === "reset") {
      selected = name === "select" ? control.dataset.packId : selected;
      keepOpening = name === "select";
      if (name === "reset") { selectedSealed = undefined; buyMore = false; say(""); }
      ui.proof.hidden = true;
      deadline = 0;
      if (name === "select") control.closest("details").open = false;
      draw();
      if (name === "select") ui.opening.scrollIntoView({ block: "nearest" });
      return;
    }
    busy = true;
    ui.error.hidden = true;
    draw();
    try {
      let receipt;
      if (name === "connect") {
        if (!await connectPackWallet(body, client, Boolean(oldWallet))) return;
        await walletChanged();
      } else if (name === "proof") {
        const pack = taken().find((item) => item.address === control.dataset.packId);
        ui.proof.hidden = false;
        ui.proof.textContent = "Replaying the confirmed draw…";
        const proof = await client.verifyRandomness(pack);
        if (oldWallet !== owner() || !isCurrent()) return;
        ui.proof.textContent = (proof.simulation ? "Simulated oracle · " : "") + "All four draws match · " +
          proof.draws.map((item) => item.name).join(" · ");
        const details = document.createElement("small");
        details.style.display = "block";
        details.textContent = "Oracle request " + proof.request + " · Epoch " + proof.epochId +
          " · Result hash " + proof.resultHash + " · Confirmed slot " + proof.slot;
        ui.proof.append(details);
      } else if (name === "buy") {
        say("Review the pack purchase in your wallet.");
        receipt = await client.purchase(sale.pool.totalPrice);
        buyState = "none";
        buyMore = false;
      } else if (name === "open-sealed") {
        say("Review the opening in your wallet. The pack price is already paid.");
        receipt = await client.openSealed(control.dataset.packId);
        selectedSealed = receipt.asset || control.dataset.packId;
        keepOpening = true;
      } else if (name === "show-sealed") {
        ui.sealed.closest("details").open = false;
        selectedSealed = control.dataset.packId;
        keepOpening = true;
      } else if (name === "sealed-latest" || name === "sealed-earlier") {
        sealedBefore = name === "sealed-earlier" ? sealedState?.pagination?.nextBefore : undefined;
        selectedSealed = undefined;
      } else if (name === "list") {
        const { parsePackPrice } = await import("./pack-creator.js");
        receipt = await client.listSealed({ asset: control.dataset.packId, price: BigInt(parsePackPrice(asking || "")) });
        askingPrices.delete(control.dataset.packId);
      } else if (name === "cancel-listing") {
        receipt = await client.cancelSealedListing({ listing });
      } else if (name === "buy-listed") {
        receipt = await client.buyListedSealed({ listing, maximumAmount: listing.price });
      } else if (name === "purchase-status") {
        const result = await client.reconcilePurchase();
        buyState = result.state;
        receipt = result;
        if (buyState === "unresolved") return say("The last purchase is still unresolved. Check again before purchasing.");
      } else if (name === "window") {
        await client.requestWindow();
        say("Opening window requested. Refresh to check when it becomes available.");
      } else if (name === "enable-outfits") {
        receipt = await client.enableOutfits(state.avatar.address);
      } else if (name === "equip" || name === "unequip") {
        receipt = await client.changeEquipment({ avatar: state.avatar.address, trait: control.dataset.trait, remove: name === "unequip" });
      } else if (name === "restore") {
        receipt = await client.restoreOriginal(state.avatar.address);
      } else if (name === "latest" || name === "earlier") {
        before = name === "earlier" ? state?.pagination?.nextBefore : undefined;
        selected = undefined;
        keepOpening = true;
        ui.proof.hidden = true;
      }
      if (isCurrent() && oldWallet === owner() && !["connect", "proof"].includes(name)) {
        deadline = 0;
        const signature = signatureOf(receipt);
        if (signature) lastReceipt = signature;
        await read({
          signature: name === "purchase-status" ? receipt?.afterSignature : resale ? undefined : signature,
          preferNew: name === "buy",
        });
        if (name === "show-sealed") ui.opening.scrollIntoView({ block: "nearest" });
        if (name === "open-sealed" && currentPack()?.status !== "settled") say("Preparing your pack…");
        else if (name !== "window") say("");
      }
    } catch (error) {
      if (isCurrent() && oldWallet === owner() && financial) {
        buyState = "unresolved";
        try {
          const saved = await client.reconcilePurchase();
          buyState = saved.state;
          if (buyState === "confirmed") {
            lastReceipt = saved.signature;
            await read({ signature: saved.afterSignature, preferNew: name === "buy" });
          }
        } catch { /* Do not present a retry while the first purchase is unresolved. */ }
      }
      fail(error);
    } finally {
      busy = false;
      draw();
    }
  }

  body.addEventListener("click", action);
  body.addEventListener("input", (event) => {
    if (event.target.matches("[data-list-price]")) askingPrices.set(event.target.dataset.listPrice, event.target.value);
  });
  unsubscribe = client.subscribeWallet?.(walletChanged);
  if (wardrobe) {
    ui.picker.addEventListener("change", (event) => {
      if (event.target.id !== "pk-outfit-select" || !event.target.value || busy) return;
      history.pushState(null, "", wardrobeUrl(entry.collection, event.target.value, drop));
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
  }
  const openingModule = wardrobe ? null : import("/public/packs/pack-opening.js");
  const ready = walletChanged();
  openingModule?.then(({ createPackOpening }) => {
    if (!isCurrent()) return;
    animation = createPackOpening(ui.opening, (id) => {
      const pack = currentPack();
      if (!pack || !confirmedTraits(pack).some((trait) => trait.address === id)) return false;
      opened.get(pack.address).add(id);
      draw();
      return true;
    }, () => {
      ui["wardrobe-link"].click();
    });
    draw();
  }).catch(fail);
  await ready;
  return dispose;
}

function tradeLink(asset, label, local) {
  if (local) return "";
  return `<a class="btn2" href="${esc(nftMarketOf("TCOMP").item(asset))}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`;
}

function paintInventory(node, client, state, wallet, requestedAsset, busy) {
  const avatar = state?.avatar || {};
  const ownsAvatar = wallet && avatar.owner === wallet;
  const stock = new Map((state?.stock || []).map((item) => [item.id, item]));
  const equipped = (state?.traits || []).filter((trait) => avatar.address && trait.avatar === avatar.address);
  const occupied = new Set(equipped.map((trait) => trait.slot));
  const dependent = new Set(equipped.map((trait) => {
    const definition = stock.get(trait.definition);
    return definition?.requiredSlot + ":" + definition?.requiredDefinition;
  }));
  const allTraits = (state?.traits || []).filter((trait) => wallet && !trait.burned && (trait.avatar ? ownsAvatar && trait.avatar === avatar.address : trait.freeOwner === wallet));
  const preview = ownsAvatar && avatar.outfitURL && client.media(avatar.outfitURL);
  const canEdit = ownsAvatar && avatar.outfitsEnabled;
  node.innerHTML = `
    ${wallet ? requestedAsset && state && !ownsAvatar ? '<p class="cm">Only the current holder can change this outfit.</p>' : "" : '<p class="cm">Connect your wallet to see your traits.</p>'}
    ${ownsAvatar && !client.localOnly ? `<div class="pk-actions">${tradeLink(avatar.address, "Trade NFT", client.localOnly)}</div>` : ""}
    ${preview ? `<figure class="pk-avatar"><img src="${esc(preview)}" alt="NFT outfit preview"><figcaption>Equipped outfit</figcaption></figure>` : ""}
    ${ownsAvatar && client.enableOutfits && avatar.outfitsEnabled === false ? `<div class="pk-actions">
      <button class="btn2" data-action="enable-outfits" ${busy ? "disabled" : ""}>Enable outfits on this NFT</button></div>` : ""}
    ${ownsAvatar && client.restoreOriginal && avatar.outfitsEnabled && !equipped.length ? `<div class="pk-actions"><button class="btn2" data-action="restore" ${busy ? "disabled" : ""}>Restore original metadata</button></div>` : ""}
    <ul class="pk-list">${allTraits.map((trait) => {
      const rule = stock.get(trait.definition);
      const needs = Number.isInteger(rule?.requiredSlot) && rule.requiredSlot !== 255;
      const fits = !Number.isInteger(rule?.bodyMask) || !Number.isInteger(avatar.bodyClass) || Boolean(rule.bodyMask & (1 << avatar.bodyClass));
      const ready = !needs || avatar.definitions?.[rule.requiredSlot] === rule.requiredDefinition;
      const remove = Boolean(trait.avatar);
      const required = remove && dependent.has(trait.slot + ":" + trait.definition);
      const why = remove ? (required ? "Remove dependent trait first" : "") : !fits ? "Does not fit this NFT" :
        occupied.has(trait.slot) ? "Slot in use" : !ready ? "Needs " + (stock.get(rule.requiredDefinition)?.name || "another trait") : "";
      const src = trait.image && client.media(trait.image);
      const tier = Object.hasOwn(TIER_COLORS, rule?.creatorTier) ? rule.creatorTier : "";
      return `<li class="pk-trait">${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : '<span aria-hidden="true">?</span>'}
        <div><p>${esc(trait.name)}</p><small>${esc(state?.slotLabels?.[trait.slot] || SLOT_NAMES[trait.slot] || "Trait")}${remove ? " · Equipped" : ""}</small>${tier ? `<small class="pk-tier" style="color:${TIER_COLORS[tier]}">${esc(tier)}</small>` : ""}</div>
        <div class="pk-actions">${canEdit ? `<button class="btn2" data-action="${remove ? "unequip" : "equip"}" data-trait="${esc(trait.address)}" ${busy || why ? "disabled" : ""}>${canEdit && why ? esc(why) : remove ? "Unequip" : "Equip"}</button>` : ""}
        ${!remove ? tradeLink(trait.address, "Trade trait", client.localOnly) : ""}</div></li>`;
    }).join("") || (wallet && state ? '<li class="cm">No traits yet.</li>' : "")}</ul>`;
  return allTraits.length;
}
