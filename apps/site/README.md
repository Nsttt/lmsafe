# LMSafe website and documentation

This workspace builds the static site at [lmsafe.nstlopez.com](https://lmsafe.nstlopez.com).
Run these commands from the repository root.

```sh
pnpm install
pnpm dev:site
pnpm --filter @lmsafe/site build
pnpm --filter @lmsafe/site preview
```

Add a Markdown file in `src/docs/` with `title`, `description`, `section` and a numeric
`order` in its front matter. Keep each section's order values together. The filename
becomes the URL under `/docs/`, except for `install.md`, which opens at `/docs/`.
Second-level headings populate the page outline. The same collection generates the
sidebar and previous and next links. Use fenced blocks marked `sh`, `yaml` or `env`
for copyable examples.

The homepage lives in `src/pages/index.astro`. The dev, typecheck and build commands
run `scripts/assets.mjs` to crop the original screenshots and render the 1200 × 630
social image with the site's fonts. Run `pnpm assets` from this directory to regenerate
them while editing. When changing the artwork, update the image URL version and alt
text in `src/layouts/Site.astro`.

## Previews and deployment

Cloudflare Workers Builds connects this repository to the `lmsafe-nstlopez` Worker.
It watches `apps/site/`, `assets/screenshots/`, and the root package manifest, pnpm
lockfile and workspace configuration. Push a site change to a branch and look for
Cloudflare's comment on the pull request. The branch URL updates with each site
build. The deployment URL points to one specific build.

Merging a site change into `main` publishes it to [lmsafe.nstlopez.com](https://lmsafe.nstlopez.com)
independently of the LMSafe container release. Workers Builds installs and builds
the site workspace from the repository root, then runs `pnpm exec cf previews deploy dist`
for branches or `pnpm exec cf deploy dist` for production from `apps/site`.
The Worker and custom domain are defined in `cloudflare.config.ts`.
