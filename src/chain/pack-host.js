const CHAIN = "solana:localnet";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const hosts = new WeakMap();
let hostRequest;

const local = (value, base, protocols = ["http:", "https:"]) => {
  const url = new URL(value, base);
  if (!LOOPBACK.has(url.hostname) || !protocols.includes(url.protocol) || url.username || url.password || url.hash || url.search)
    throw Error("Pack preview requires explicit local endpoints");
  return url;
};
const asOrigin = (value, base) => {
  const url = local(value, base);
  if (url.pathname !== "/") throw Error("Pack API and gateway must be origin roots");
  return url.origin;
};

// A marketplace config is served only by an explicit local acceptance host.
// Ordinary hosted NFT routes never opt into these draft programs.
export function getPackHost() {
  if (!LOOPBACK.has(location.hostname)) return Promise.resolve(null);
  hostRequest ??= (async () => {
    const response = await fetch("/pack-config.json", { credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (response.status === 404 || !response.headers.get("content-type")?.includes("json")) return null;
    if (!response.ok) throw Error("Could not load the pack configuration");
    const input = await response.json();
    if (input.enabled === false) return null;
    if (input.chain !== CHAIN || typeof input.rpc !== "string" || !input.rpc ||
        typeof input.windowRequests !== "boolean" || !ADDRESS.test(input.localGenesis || ""))
      throw Error("Incomplete local pack deployment");
    const { Connection, PublicKey } = await import("@solana/web3.js");
    const key = (value) => new PublicKey(value).toBase58();
    const deployment = Object.freeze(Object.fromEntries(
      ["program", "nftProgram", "provider", "providerTreasury"].map((name) => [name, key(input[name])]),
    ));
    const apiBase = asOrigin(input.apiBase || "/", location.href);
    const gateway = asOrigin(input.gateway || "/", location.href);
    if (apiBase !== location.origin || gateway !== location.origin)
      throw Error("The local pack API and gateway must use the current site");
    const rpc = local(input.rpc, location.href).href;
    const wsEndpoint = input.wsEndpoint || input.wsUrl;
    const connection = new Connection(rpc, {
      commitment: "confirmed",
      ...(wsEndpoint ? { wsEndpoint: local(wsEndpoint, location.href, ["ws:", "wss:"]).href } : {}),
    });
    if (await connection.getGenesisHash() !== input.localGenesis) throw Error("RPC chain mismatch");
    let venue = null;
    if (input.marketplace === "tensor" || input.marketplace === true) {
      const adapter = await import("./trait-packs/client/tensor-market.mjs");
      const account = await connection.getAccountInfo(adapter.TENSOR_PROGRAM, "confirmed");
      if (account?.executable) venue = adapter;
    }
    const collections = Object.freeze((input.collections || []).map((item) => {
      const entry = typeof item === "string" ? { collection: item } : item;
      return Object.freeze({
        collection: key(entry.collection),
        ...(typeof entry.title === "string" ? { title: entry.title } : {}),
        ...(typeof entry.slug === "string" ? { slug: entry.slug } : {}),
        ...(entry.sealed === true ? { sealed: true } : {}),
      });
    }));
    const config = Object.freeze({
      ...deployment, deployment, chain: CHAIN, localGenesis: input.localGenesis,
      rpc, apiBase, gateway, collections, windowRequests: input.windowRequests,
      creator: input.creator === true,
    });
    hosts.set(config, { connection, burners: new Map(), venue });
    return config;
  })().catch((error) => { hostRequest = null; throw error; });
  return hostRequest;
}

export function hostFor(config) {
  const internal = hosts.get(config);
  if (!internal) throw Error("Verified local pack configuration is required");
  return internal;
}

export function refreshPackHost() {
  hostRequest = null;
}
