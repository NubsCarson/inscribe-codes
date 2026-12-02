import { getPackHost } from "../../chain/pack-host.js";

export function packUrl(collection = "", asset = "", drop) {
  const query = new URLSearchParams({ view: "nft", packs: collection });
  if (asset) query.set("outfit", asset);
  if (drop != null) query.set("drop", String(drop));
  return "?" + query;
}

export function wardrobeUrl(collection, asset, drop) {
  return asset ? packUrl(collection, asset, drop) : packUrl(collection, "", drop) + "&wardrobe";
}

export async function appendPackLink(node, { collection, asset, text = "Trait packs" } = {}) {
  if (!node) return;
  const config = await getPackHost();
  if (!node.isConnected || !config || !config.collections.length) return;
  if (collection && !config.collections.some((entry) => entry.collection === collection)) return;
  const link = document.createElement("a");
  link.className = "btn2 nf-packs-link";
  link.href = packUrl(collection, asset);
  link.textContent = text;
  node.append(link);
}

const receiptKey = (collection, owner) => "inscribe:pack-deploy:" + collection + ":" + owner;

export function creatorPackUrl({ slug, deploySig } = {}) {
  const query = new URLSearchParams({ view: "nft", packs: "", packCreator: "" });
  if (slug) query.set("slug", slug);
  if (deploySig) query.set("deploySig", deploySig);
  return "?" + query;
}

export async function updatePackManager(node, collection, currentOwner) {
  if (!node) return;
  node.hidden = true;
  node.replaceChildren();
  if (collection.chain && collection.chain !== "solana" || currentOwner() !== collection.creator) return;
  const config = await getPackHost();
  if (!node.isConnected || !config?.creator || currentOwner() !== collection.creator) return;
  const existing = config.collections.some((entry) => entry.collection === collection.collection);
  let deploySig = collection.deploySig;
  try { deploySig ||= localStorage.getItem(receiptKey(collection.collection, collection.creator)); } catch { /* The receipt can also be pasted. */ }
  const link = document.createElement("a");
  link.className = "btn2";
  link.href = creatorPackUrl({ slug: collection.slug, deploySig });
  if (existing) link.href += "&manage=" + encodeURIComponent(collection.collection);
  link.textContent = existing ? "Manage trait packs" : "Set up trait packs";
  node.replaceChildren(link);
  node.hidden = false;
}
