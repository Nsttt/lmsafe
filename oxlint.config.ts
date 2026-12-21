import nkzw from "@nkzw/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [nkzw],
  env: nkzw.env,
  // `pnpm typecheck` runs tsc with --runExternalCode for reylo and Astro content mappers;
  // the bundled type checker cannot load them.
  options: { ...nkzw.options, typeCheck: false },
  // Astro injects `Astro` into frontmatter; `pnpm typecheck` covers its type.
  overrides: [{ files: ["apps/site/**/*.astro"], globals: { Astro: "readonly" } }],
  ignorePatterns: [
    "assets/**",
    "apps/server/reylo/.cache/**",
    ".impeccable/**",
    "**/.impeccable/**",
    "**/routeTree.gen.ts",
    "**/.wxt/**",
    "**/.output/**",
  ],
});
