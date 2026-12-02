import { getPackHost, packCreator } from "../../chain/packs.js";
import { bytesToBase64 } from "../../chain/nft.js";
import { sha256Hex } from "../../ui/hash.js";
import { esc, shortAddr } from "../../ui/fmt.js";
import { collection as readCollection } from "../../services/nft-backend.js";
import { frame } from "./launchpad.js";
import { packUrl } from "./pack-links.js";
import { connectPackWallet } from "./pack-wallet-ui.js";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const RECIPE_LIMIT = 2_000_000;
const MAX_FILE = 20_000_000;
const BATCH_LIMIT = 8_000_000;
const fmtAmount = (n) => (Number(n) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 9 }) + " SOL";
const safeImagePath = (name) => typeof name === "string" && /\.(png|webp)$/i.test(name) &&
  !/[\\\x00-\x1f]/.test(name) && name.split("/").every((part) => part && !part.startsWith(".") &&
    !["__proto__", "constructor", "prototype"].includes(part));

async function confirmedPackMetadata(value, gateway, signal) {
  const uri = new URL(value);
  if (uri.origin !== gateway || uri.username || uri.password || uri.search || uri.hash ||
      !/^\/token-meta\/[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(uri.pathname) || uri.href.length > 159)
    throw Error("Use a confirmed pack metadata URL on the configured IQ gateway.");
  const response = await fetch(uri, { signal, redirect: "error" });
  if (!response.ok || typeof (await response.json())?.name !== "string")
    throw Error("Pack metadata could not be read from the configured IQ gateway.");
  return uri.href;
}

export function parsePackPrice(value) {
  if (value.length > 32 || !/^(?:\d+(?:\.\d{0,9})?|\.\d{1,9})$/.test(value)) throw new Error("Enter a positive SOL amount with up to nine decimal places.");
  const [whole, fraction = ""] = value.split(".");
  const n = BigInt(whole || "0") * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
  if (n < 1n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Enter a supported positive pack price.");
  return Number(n);
}

function sourceNames(kit) {
  if (kit?.schema !== "iq-trait-kit/1" || !Array.isArray(kit.config?.groups) || !Array.isArray(kit.items)) {
    throw new Error("Choose an iq-trait-kit/1 recipe.");
  }
  const names = new Set();
  for (const group of kit.config.groups) for (const asset of group.assets || []) {
    if (asset.file !== null) names.add(asset.file);
    if (asset.occlusion) names.add(asset.occlusion.maskFile);
  }
  for (const item of kit.items) names.add(item.file);
  for (const key of ["coverFile", "logoFile"]) if (kit.appearance?.[key]) names.add(kit.appearance[key]);
  if (names.size > 11000 || [...names].some((name) => !safeImagePath(name))) throw new Error("Use relative PNG or WebP paths in the kit.");
  return names;
}

export function render(root, query) {
  const area = frame(root, `
    <link rel="stylesheet" href="./src/styles/packs.css">
    <section class="win pk-shell pk-create" aria-label="Set up trait packs">
      <div class="wh"><span>pack setup.exe</span><a class="wh-right wh-x" href="${packUrl()}">← Trait packs</a></div>
      <div class="pk-body"><p class="cm" role="status">Checking pack setup…</p></div>
    </section>
  `);
  area.closest(".nf-page").classList.add("nf-pack-page");
  const panel = area.querySelector(".pk-body");
  const abort = new AbortController();
  getPackHost().then(async (config) => {
    if (!panel.isConnected) return;
    if (!config?.creator) {
      panel.innerHTML = '<h1 class="pk-title">Pack setup</h1><p class="cm">Pack setup is unavailable on this host.</p>';
      return;
    }
    const client = await packCreator(config);
    if (!panel.isConnected) return;
    const manage = query.get("manage");
    if (manage) mountDrops(panel, client, config.gateway, manage, abort.signal);
    else mount(panel, client, config.gateway, query, abort.signal);
  }).catch((error) => {
    if (panel.isConnected) panel.innerHTML = `<p class="pk-error" role="alert">${esc(error.message)}</p>`;
  });
  return () => abort.abort();
}

function mount(panel, client, gateway, query, signal) {
  panel.innerHTML = `
    <div class="pk-header">
      <div><h1 class="pk-title">Set up trait packs</h1><p class="pk-sub">Use a confirmed Inscribe collection and its trait kit.</p></div>
      <div class="pk-wallet"><span class="chip" data-creator="wallet" hidden></span><button type="button" class="btn2" data-creator="connect">Connect wallet</button></div>
    </div>
    <div class="pk-window">
      <div class="wh"><h2>Pack configuration</h2></div>
      <div class="pk-panel">
        <fieldset class="pk-inputs" data-creator="input">
          <label>Collection slug <input class="inp" data-creator="slug" value="${esc(query.get("slug") || "")}" autocomplete="off"></label>
          <label>Collection deploy transaction <input class="inp" data-creator="deploySig" value="${esc(query.get("deploySig") || "")}" autocomplete="off"></label>
          <label>Pack price (SOL) <input class="inp" data-creator="price" inputmode="decimal" autocomplete="off"></label>
          <label>Pack format <select class="inp" data-creator="format"><option value="instant">Open on purchase</option><option value="sealed">Transferable sealed packs</option></select></label>
          <div class="pk-inputs" data-creator="sealed" hidden>
            <label>Sealed supply <input class="inp" data-creator="supply" type="number" min="1" max="250000" step="1"></label>
            <label>Pack name <input class="inp" data-creator="name" maxlength="32"></label>
            <label>Confirmed pack metadata URL <input class="inp" data-creator="uri" type="url"></label>
          </div>
          <label>Trait kit recipe <input data-creator="recipe" type="file" accept=".json,application/json"></label>
          <label>Kit images folder <input data-creator="images" type="file" webkitdirectory multiple></label>
        </fieldset>
        <div class="pk-actions"><button type="button" class="btn" data-creator="validate">Review kit and quote</button></div>
        <p class="pk-status" data-creator="status" role="status"></p>
        <p class="pk-error" data-creator="error" role="alert" hidden></p>
        <div class="pk-review" data-creator="review" hidden>
          <dl class="pk-checks" data-creator="quote"></dl>
          <label class="pk-inputs" data-creator="recovery" hidden>Confirmed media inscription signature <input class="inp" data-creator="signature" autocomplete="off" spellcheck="false"></label>
          <label class="pk-consent"><input type="checkbox" data-creator="consent"> I approve publishing the reviewed trait layers and recipes. Holders approve outfits separately.</label>
          <div class="pk-actions"><button type="button" class="btn" data-creator="publish" disabled>Review setup in wallet</button></div>
        </div>
        <div class="pk-actions"><button type="button" class="btn2" data-creator="refund" hidden>Return unused funding</button></div>
        <div class="pk-actions" data-creator="result" hidden>
          <a class="btn2" data-creator="browse" href="${packUrl()}">View pack collections</a>
        </div>
      </div>
    </div>`;
  const ui = Object.fromEntries([...panel.querySelectorAll("[data-creator]")].map((element) => [element.dataset.creator, element]));
  let checked, lastWallet, busy = false;
  const show = (message) => { if (panel.isConnected) ui.status.textContent = message; };
  const fail = (error) => {
    if (!panel.isConnected || signal.aborted) return;
    ui.error.hidden = false;
    if (error.code === "PACK_MEDIA_RECEIPT_REQUIRED") ui.recovery.hidden = false;
    ui.error.textContent = error.message || "Pack setup could not complete.";
  };
  function state() {
    const wallet = client.currentWallet();
    if (lastWallet !== wallet) {
      checked = undefined;
      ui.consent.checked = false;
      ui.review.hidden = true;
      ui.recovery.hidden = true;
      ui.signature.value = "";
      lastWallet = wallet;
    }
    ui.wallet.hidden = !wallet;
    ui.wallet.textContent = shortAddr(wallet);
    ui.connect.textContent = wallet ? "Switch wallet" : "Connect wallet";
    ui.connect.disabled = busy;
    ui.input.disabled = busy;
    ui.validate.disabled = busy || !wallet;
    ui.publish.disabled = busy || !checked || !ui.consent.checked || checked.owner !== wallet;
    ui.signature.disabled = busy;
    ui.refund.hidden = !client.hasRecoverableFunding(wallet);
    ui.refund.disabled = busy;
  }
  async function run(operation) {
    if (busy) return;
    busy = true;
    ui.error.hidden = true;
    state();
    try { await operation(); }
    catch (error) { fail(error); }
    finally { busy = false; state(); }
  }
  const unsubscribe = client.subscribeWallet?.(state);
  signal.addEventListener("abort", () => unsubscribe?.(), { once: true });
  function clearReview() {
    checked = undefined;
    ui.consent.checked = false;
    ui.review.hidden = true;
    ui.recovery.hidden = true;
    ui.signature.value = "";
    state();
  }
  ui.format.onchange = () => { ui.sealed.hidden = ui.format.value !== "sealed"; };
  ui.input.addEventListener("input", clearReview);
  ui.input.addEventListener("change", clearReview);
  ui.consent.addEventListener("input", state);
  ui.connect.onclick = () => run(async () => {
    if (await connectPackWallet(panel, client, Boolean(client.currentWallet()))) show("Creator wallet connected.");
  });
  ui.validate.onclick = () => run(async () => {
    checked = undefined;
    ui.review.hidden = true;
    ui.consent.checked = false;
    const wallet = client.currentWallet();
    if (!wallet) throw new Error("Connect the collection creator wallet.");
    const slug = ui.slug.value.trim(), deploySig = ui.deploySig.value.trim();
    if (!/^[a-z0-9-]{3,60}$/.test(slug) || !SIGNATURE.test(deploySig)) throw new Error("Enter a collection slug and its confirmed deployment transaction.");
    const collection = await readCollection(slug);
    if (!ADDRESS.test(collection.collection) || !ADDRESS.test(collection.registry) || collection.creator !== wallet) {
      throw new Error("The collection registry and connected creator wallet must match.");
    }
    if (collection.chain && collection.chain !== "solana") throw new Error("Choose a Solana collection.");
    const price = parsePackPrice(ui.price.value.trim()), settings = { priceLamports: price };
    const recipeFile = ui.recipe.files[0];
    if (!recipeFile || recipeFile.size > RECIPE_LIMIT) throw new Error("Choose a recipe JSON file of at most 2 MB.");
    const manifest = JSON.parse(await recipeFile.text());
    if (manifest.items?.length !== collection.maxSupply) throw new Error("The trait kit item count must match the collection supply.");
    const names = sourceNames(manifest);
    const files = new Map();
    for (const file of ui.images.files) {
      const path = file.webkitRelativePath.split("/").slice(1).join("/");
      if (!names.has(path)) continue;
      if (files.has(path) || file.size > MAX_FILE) throw new Error("Invalid image in the kit: " + path);
      files.set(path, file);
    }
    if (files.size !== names.size) throw new Error("Choose the folder containing all images referenced by the recipe.");
    if ([...files.values()].reduce((size, file) => size + file.size, 0) > 2_000_000_000) throw new Error("The recipe images exceed the 2 GB staging limit.");
    let draftId, key = "";
    const save = () => {
      try { localStorage.setItem(key, draftId); } catch { /* This browser can still finish this session. */ }
    };
    if (globalThis.crypto.subtle) {
      const hash = await sha256Hex(new TextEncoder().encode(JSON.stringify(manifest)));
      key = "inscribe:packs-draft:" + collection.collection + ":" + wallet + ":" + price + ":" + hash;
      try { draftId = localStorage.getItem(key); } catch { /* Start a new draft. */ }
    }
    const request = (action, body) => client.request(action, { ...body, owner: wallet }, { signal });
    if (draftId) {
      try { await request("validate", { draftId, files: [], settings, final: false }); }
      catch (error) {
        if (error.status !== 404) throw error;
        draftId = undefined;
      }
    }
    if (!draftId) ({ draftId } = await request("validate", { manifest, files: [], settings, final: false }));
    if (!draftId) throw new Error("The pack validator did not return a draft receipt.");
    save();
    let batch = [], bytes = 0, finished = 0;
    const send = async () => {
      if (!batch.length) return;
      await request("validate", { draftId, files: batch, settings, final: false });
      finished += batch.length;
      show("Checking recipe images · " + finished + " / " + files.size);
      batch = [];
      bytes = 0;
    };
    for (const [name, file] of files) {
      if (batch.length && bytes + file.size > BATCH_LIMIT) await send();
      batch.push({ name, base64: bytesToBase64(new Uint8Array(await file.arrayBuffer())) });
      bytes += file.size;
    }
    await send();
    const verified = await request("validate", { draftId, files: [], settings, final: true });
    if (verified.summary?.itemCount !== collection.maxSupply || !verified.publicationKit) throw new Error("The creator service did not confirm this recipe.");
    await client.assertReviewedKit(manifest, verified.publicationKit);
    let sealedRelease;
    if (ui.format.value === "sealed") {
      const supply = Number(ui.supply.value), name = ui.name.value.trim();
      if (!Number.isSafeInteger(supply) || supply < 1 || supply > Math.min(250000, verified.summary.packCount))
        throw new Error("Choose a fixed sealed supply covered by the trait inventory.");
      if (!name || new TextEncoder().encode(name).length > 32) throw new Error("Pack name must fit 32 UTF-8 bytes.");
      const uri = await confirmedPackMetadata(ui.uri.value, gateway, signal);
      sealedRelease = { supply, name, uri };
    }
    const cost = { ...verified.cost, ...await client.quotePackMedia({ kit: verified.publicationKit }) };
    const reserve = sealedRelease
      ? Math.max(cost.operationsReserveLamports, sealedRelease.supply * 48_000_000 + 100_000_000)
      : cost.operationsReserveLamports;
    if (!Number.isSafeInteger(cost.mediaFundingLamports) || cost.mediaFundingLamports < 0) throw new Error("An exact media funding cap is required.");
    checked = { owner: wallet, draftId, deploySig, collection, manifest, files, settings, cost, sealedRelease, kit: verified.publicationKit };
    ui.quote.innerHTML = `
      <div><dt>Pack price</dt><dd>${fmtAmount(price)}</dd></div>
      <div><dt>Media funding cap</dt><dd>${fmtAmount(cost.mediaFundingLamports)}</dd></div>
      <div><dt>Format</dt><dd>${sealedRelease ? "Transferable sealed packs" : "Open on purchase"}</dd></div>
      <div><dt>Operations reserve</dt><dd>${fmtAmount(reserve || 0)}</dd></div>
      <div><dt>Trait types</dt><dd>${esc(verified.summary.definitionCount)}</dd></div>
      <div><dt>Available packs</dt><dd>${esc(sealedRelease?.supply ?? verified.summary.packCount)}</dd></div>`;
    ui.review.hidden = false;
    show("Recipe and funding cap verified.");
  });
  ui.publish.onclick = () => run(async () => {
    if (!checked || !ui.consent.checked || checked.owner !== client.currentWallet()) {
      throw new Error("Review the kit and approve publication with the same creator wallet.");
    }
    const job = checked;
    const recoveredSignature = ui.signature.value.trim() || undefined;
    if (recoveredSignature && !SIGNATURE.test(recoveredSignature))
      throw Error("Enter the confirmed media inscription signature.");
    const again = await client.request("validate", { draftId: job.draftId, files: [], final: true, settings: job.settings }, { signal });
    await client.assertReviewedKit(job.manifest, again.publicationKit);
    const publicationCheckpoint = await client.publishPackMedia({
      kit: again.publicationKit,
      draftId: job.draftId,
      collection: job.collection.collection,
      maxFundingLamports: job.cost.mediaFundingLamports,
      recoveredSignature,
      readSource: async (name) => {
        const file = job.files.get(name);
        if (!file) throw new Error("The reviewed kit is missing " + name);
        return new Uint8Array(await file.arrayBuffer());
      },
      onProgress: () => show("Publishing reviewed pack media…"),
    });
    const request = {
      draftId: job.draftId, collection: job.collection.collection, registry: job.collection.registry,
      collectionReceipt: job.deploySig, settings: job.settings, publicationCheckpoint, sourceConsent: true,
    };
    let result = await client.request("publish", request, { signal });
    if (result.stage === "setup") {
      await client.publishPackSetup({ setup: result, collection: job.collection.collection, operationsReserveLamports: job.cost.operationsReserveLamports, sealedRelease: job.sealedRelease });
      result = await client.request("finalize", request, { signal });
    }
    if (!ADDRESS.test(result.pool) || !SIGNATURE.test(result.renderKit)) throw new Error("Pack setup is awaiting a confirmed receipt.");
    ui.review.hidden = true;
    ui.recovery.hidden = true;
    ui.signature.value = "";
    ui.result.hidden = false;
    ui.browse.href = packUrl(job.collection.collection);
    checked = undefined;
    show("Pack setup confirmed.");
  });
  ui.refund.onclick = () => run(async () => {
    const amount = await client.sweepPackFunding();
    show(amount ? "Returned " + fmtAmount(amount) + " of unused funding." : "No unused funding remains to return.");
  });
  state();
}

function mountDrops(panel, client, gateway, collection, signal) {
  panel.innerHTML = `<h1 class="pk-title">Manage trait packs</h1>
    <p><a class="btn2" href="${packUrl(collection)}">View pack drops</a></p>
    <button type="button" class="btn2" data-drop="connect">Connect creator wallet</button>
    <p class="pk-status" data-drop="status" role="status"></p>
    <form data-drop="form" hidden>
      <p class="cm">Add a sealed drop from the collection’s remaining trait inventory. Packs from earlier drops stay openable.</p>
      <fieldset class="pk-inputs">
        <label>Pack name <input class="inp" name="name" maxlength="32" required></label>
        <label>Fixed supply <input class="inp" name="supply" type="number" min="1" step="1" required></label>
        <label>Price (SOL) <input class="inp" name="price" inputmode="decimal" required></label>
        <label>Confirmed pack metadata URL <input class="inp" name="uri" type="url" required></label>
      </fieldset>
      <button class="btn" type="submit">Review next drop</button>
      <p data-drop="quote"></p>
      <button type="button" class="btn2" data-drop="publish" disabled>Publish next drop</button>
    </form>`;
  const ui = Object.fromEntries([...panel.querySelectorAll("[data-drop]")].map((element) => [element.dataset.drop, element]));
  const fieldset = ui.form.querySelector("fieldset");
  let terms, reviewed, busy = false;

  function clearReview() {
    reviewed = null;
    ui.quote.textContent = "";
    ui.publish.disabled = true;
  }
  async function refresh() {
    clearReview();
    ui.form.hidden = true;
    terms = undefined;
    const wallet = client.currentWallet();
    ui.connect.textContent = wallet ? "Switch wallet" : "Connect creator wallet";
    if (!wallet) return;
    const candidate = await client.readDropTerms(collection);
    if (signal.aborted || client.currentWallet() !== wallet) return;
    terms = candidate;
    const { latest, capacity } = terms;
    ui.status.textContent = "Drop " + (latest.drop + 1) + " · " + latest.minted + " / " + latest.supply + " sold. " +
      (latest.unminted ? "The next drop opens for setup after this one sells out." : capacity + " more packs fit in the remaining catalog.");
    ui.form.hidden = Boolean(latest.unminted || !capacity);
    ui.form.elements.supply.max = Math.min(250000, capacity);
  }
  async function run(action) {
    if (busy || signal.aborted) return;
    busy = true;
    ui.connect.disabled = fieldset.disabled = true;
    ui.publish.disabled = true;
    try { await action(); }
    catch (error) { if (!signal.aborted) ui.status.textContent = error.message; }
    finally {
      busy = false;
      ui.connect.disabled = fieldset.disabled = false;
      ui.publish.disabled = !reviewed;
    }
  }
  ui.form.oninput = clearReview;
  ui.connect.onclick = () => run(async () => {
    await connectPackWallet(panel, client, Boolean(client.currentWallet()));
    await refresh();
  });
  ui.form.onsubmit = (event) => {
    event.preventDefault();
    const values = new FormData(ui.form);
    void run(async () => {
      clearReview();
      const owner = client.currentWallet();
      const supply = Number(values.get("supply"));
      const name = String(values.get("name")).trim();
      if (!terms || !owner || !Number.isSafeInteger(supply) || supply < 1 || supply > Math.min(250000, terms.capacity))
        throw Error("Choose a supply within the confirmed inventory.");
      if (!name || new TextEncoder().encode(name).length > 32) throw Error("Pack name must fit 32 UTF-8 bytes.");
      const creatorPrice = parsePackPrice(String(values.get("price")).trim());
      const uri = await confirmedPackMetadata(String(values.get("uri")), gateway, signal);
      if (client.currentWallet() !== owner || signal.aborted) return;
      const drop = terms.latest.drop + 1, reserve = client.dropReserve(terms, supply);
      reviewed = { owner, release: { drop, supply, name, creatorPrice, uri, reserve } };
      ui.quote.textContent = name + " · " + supply + " sealed packs at " + fmtAmount(creatorPrice) +
        " each. Delivery reserve top-up " + fmtAmount(reserve) + ", plus account rent and the network fee.";
    });
  };
  ui.publish.onclick = () => run(async () => {
    if (!reviewed || reviewed.owner !== client.currentWallet()) throw Error("Review the drop with the connected creator wallet.");
    const signature = await client.publishDrop(collection, reviewed.release);
    await refresh();
    ui.status.textContent = "Drop confirmed · " + signature;
  });
  const unsubscribe = client.subscribeWallet(() => { if (!busy) void run(refresh); });
  signal.addEventListener("abort", unsubscribe, { once: true });
  void run(refresh);
}
