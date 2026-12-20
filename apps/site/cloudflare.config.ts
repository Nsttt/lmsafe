// Deploy target for `cf deploy dist`. Assets-only Worker: Astro builds the
// static site into dist/, and cf serves it on the custom domain. The account
// comes from the cf profile selected by the operator.
import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "lmsafe-nstlopez",
    compatibilityDate: "2026-11-20",
    domains: ["lmsafe.nstlopez.com"],
    workersDev: false,
    previewUrls: true,
  },
});
