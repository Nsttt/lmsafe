/**
 * Production build: one ESM bundle at dist/main.js.
 *
 * Reylo's plugin compiles every `.sql` import into plain JS (types and decoders
 * resolved at build time against the dev database) and embeds the locked
 * migrations, so the deployed server needs no dev database, no reylo cache and
 * no TypeScript at runtime. npm dependencies stay external, except reylo's
 * runtime: the plugin swaps in the embedded migrations only for modules inside
 * the bundle. Workspace packages (TypeScript sources) are bundled too.
 */
import { builtinModules } from "node:module";
import reylo from "reylo/rolldown";
import { defineConfig } from "rolldown";
import pkg from "./package.json" with { type: "json" };

const external = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  ...Object.keys(pkg.dependencies).filter((d) => !d.startsWith("@hf-cloner/") && d !== "reylo"),
];

export default defineConfig({
  input: "src/main.ts",
  platform: "node",
  plugins: [reylo()],
  external: (id) => external.some((e) => id === e || id.startsWith(`${e}/`)),
  output: {
    file: "dist/main.js",
    format: "esm",
    sourcemap: true,
    codeSplitting: false,
  },
});
