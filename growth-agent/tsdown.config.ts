import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["growth.ts"],
  format: "esm",
  platform: "node",
  target: "node22",
  outDir: "dist",
  // Emit .js, not .mjs — serverless.yml handlers reference dist/*.js.
  fixedExtension: false,
  // Nothing consumes a deployed handler's types; tsconfig's declaration: true
  // would auto-enable dts, so keep the dist shape plain JS.
  dts: false,
  sourcemap: true,
  minify: false,
  deps: {
    // dev.ts (local runs via tsx, never deployed) imports dotenv/config. tsdown
    // only auto-externalizes package.json `dependencies`, not `devDependencies`,
    // so dotenv needs listing explicitly or rolldown bundles it.
    neverBundle: ["dotenv"],
    // Scaleway's deploy zip ships dist/** only (see serverless.yml) — no
    // package.json, no node_modules, so nothing left as external can be
    // resolved at runtime. Every real dependency has to be bundled.
    alwaysBundle: [
      "@fretchen/agent-kit",
      "@fretchen/chain-utils",
      "@fretchen/notes",
      "@fretchen/s3-utils",
      "@x402/evm",
      "@x402/evm/batch-settlement/client",
      "@x402/fetch",
      "undici",
      "viem",
      "viem/accounts",
      "viem/chains",
      "zod",
    ],
    // Build-time guard for the same failure: any bare specifier that survives
    // into the emitted chunk and is not the dev-only external above fails the
    // build, instead of shipping a dist that cannot load without node_modules.
    onlyImport: ["dotenv"],
    // Bundling everything IS the deploy model here (dist-only zip, above), so
    // tsdown's "unintended bundling" hint is a false positive — silence it.
    // Deliberately not an onlyBundle list: an unlisted dependency would be
    // externalized and the deployed cron would fail to resolve it.
    onlyBundle: false,
  },
});
