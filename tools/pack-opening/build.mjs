import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const rooted = (path) => fileURLToPath(new URL(path, import.meta.url));

// Only the dedicated pack page loads this bundle. The main site stays build-free.
await build({
  entryPoints: [rooted("../../src/views/nft/pack-opening.jsx")],
  outfile: rooted("../../public/packs/pack-opening.js"),
  nodePaths: [rooted("./node_modules")],
  bundle: true,
  platform: "browser",
  format: "esm",
  minify: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
