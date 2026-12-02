import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initialPoolShares, TIER_COLORS } from "../src/views/nft/packs-rarity.js";
import { packUrl, wardrobeUrl, creatorPackUrl } from "../src/views/nft/pack-links.js";

test("initialPoolShares computes exact per-draw probabilities and validates bounds", () => {
  const shares = initialPoolShares([
    { id: 0, initialSupply: 30 },
    { id: 1, initialSupply: 10 },
  ]);
  assert.equal(shares.length, 2);
  assert.equal(shares[0].perDrawShare, 0.75);
  assert.equal(shares[1].perDrawShare, 0.25);
  assert.equal(typeof TIER_COLORS.legendary, "string");

  assert.throws(() => initialPoolShares([]), /1-16/);
  assert.throws(
    () => initialPoolShares(Array.from({ length: 17 }, (_, id) => ({ id, initialSupply: 1 }))),
    /1-16/,
  );
  assert.throws(() => initialPoolShares([{ id: 0, initialSupply: 0 }]), /empty catalog/);
  assert.throws(
    () => initialPoolShares([{ id: 0, initialSupply: 1 }, { id: 0, initialSupply: 1 }]),
    /Invalid initial supply/,
  );
});

test("pack-links builds collection-scoped pack, wardrobe and creator URLs", () => {
  const col = "11111111111111111111111111111111";
  const asset = "So11111111111111111111111111111111111111112";
  assert.equal(packUrl(col), `?view=nft&packs=${col}`);
  assert.equal(packUrl(col, "", 2), `?view=nft&packs=${col}&drop=2`);
  assert.equal(wardrobeUrl(col), `?view=nft&packs=${col}&wardrobe`);
  assert.equal(wardrobeUrl(col, asset, 1), `?view=nft&packs=${col}&outfit=${asset}&drop=1`);
  assert.equal(
    creatorPackUrl({ slug: "nubbies", deploySig: "sig123" }),
    "?view=nft&packs=&packCreator=&slug=nubbies&deploySig=sig123",
  );
});

test("launchpad has zero top-level Trait packs nav chrome", async () => {
  const launchpad = await readFile(new URL("../src/views/nft/launchpad.js", import.meta.url), "utf8");
  const nav = await readFile(new URL("../src/ui/nav.js", import.meta.url), "utf8");
  assert.doesNotMatch(launchpad, /Trait packs/i);
  assert.doesNotMatch(launchpad, /data-tab="packs"/);
  assert.doesNotMatch(launchpad, /getPackHost/);
  assert.doesNotMatch(nav, /pack/i);
  // Collection-scoped deep-link routes remain wired.
  assert.match(launchpad, /q\.get\("packs"\)/);
  assert.match(launchpad, /q\.has\("packCreator"\)/);
});

test("frontend removes duplicate Tensor SDK and reuses backend tensor-trade routes", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const host = await readFile(new URL("../src/chain/pack-host.js", import.meta.url), "utf8");
  const packs = await readFile(new URL("../src/chain/packs.js", import.meta.url), "utf8");
  assert.doesNotMatch(html, /@tensor-foundation\/marketplace/);
  assert.doesNotMatch(html, /@solana\/signers/);
  assert.doesNotMatch(host, /tensor-market\.mjs/);
  assert.doesNotMatch(packs, /tensorListingInstruction|tensorPurchaseInstructions|tensorCancelInstruction/);
  assert.match(packs, /sealed-trade\.mjs/);
});

test("mobile stylesheets guard against 360px-393px overflow and off-screen pack buttons", async () => {
  const baseCss = await readFile(new URL("../src/styles/base.css", import.meta.url), "utf8");
  const packsCss = await readFile(new URL("../src/styles/packs.css", import.meta.url), "utf8");
  assert.match(baseCss, /\.nf-colpage\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(baseCss, /#nc_pack_setup:not\(\[hidden\]\)\s*\{\s*display:\s*contents/);
  assert.match(packsCss, /\.nf-pack-page\s*\{[^}]*overflow-x:\s*clip/);
  assert.match(packsCss, /\.pk-shell\.win\s*\{/);
  assert.match(packsCss, /\.pk-odds li\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});
