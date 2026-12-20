# AGENTS.md: LMSafe

Self-hosted Hugging Face model archiver. pnpm monorepo: `apps/server` (Fastify, Node 26),
`apps/web` (React SPA), `packages/shared` (API contract).

## Gate

`pnpm check` (biome + typecheck + tests) must pass; `pnpm build` must succeed. Bugs get a regression
test in `apps/server/test/` when it fits (the fake Hub/CDN/OIDC fixtures cover most flows).

## Rules

- **API contract lives in `packages/shared`.** Change `schemas.ts`/`client.ts` first, then server and
  web. Repo ids go in query strings or bodies, never in URL paths (they contain `/`).
- **Repo ids:** models are `owner/name`, datasets `datasets/owner/name` (the Hub reserves
  "datasets", so they never collide). That one string keys archives, jobs, `.lmsafe.json` and the
  store path; use `repoType`/`bareRepoId`/`toRepoId` from `packages/shared/src/repo.ts`, and only
  the Hub client turns it into `/api/models/…` or `/api/datasets/…`.
- **Schema changes:** edit `apps/server/reylo/schema.sql`, run `pnpm --filter @lmsafe/server db:new <name>`
  then `db:dev`. Never edit an applied migration. CI and Docker use `db:prepare` (`reylo migrate deploy`;
  reylo refuses `migrate dev` when `CI` is set).
- **SQL lives in `.sql` files** under `apps/server/src/db/queries/`, typed by reylo
  (`tsc --runExternalCode`). Alias columns to camelCase; select flags as `x = 1 as "x"` to get booleans.
- **Server runs TS from source in dev** (Node type stripping: erasable syntax only, `.ts` import
  extensions) and **as a Rolldown bundle in production** (`dist/main.js`): reylo must stay bundled
  there or its embedded migrations are lost.
- **Downloads:** never send the Hub token to non-Hub origins; never place partial data at a final
  path (stage in `.lmsafe/parts`, rename when complete). `.lmsafe.json` is the source of truth; the
  `archives` table is a cache rebuilt by store import.
- **Packed files:** a compacted archive keeps large files under `.lmsafe/packed` and
  `.lmsafe/objects` (`apps/server/src/pack/`, format in `docs/packed-format.md`). Anything that
  asks whether a file is there or reads its bytes must go through `isFilePresent` /
  `readPacked`, never `stat` the model path. Never remove an original before its packed copy
  has decoded to the same sha256 and `.lmsafe.json` records it as packed. The format is
  append-only: readers must keep reading every version ever written.
- **Filesystems:** stores and the database may sit on NFS/SMB/FUSE. Renames into place follow an
  fsync (`atomicWrite`, `syncDir`); store probes go through `withTimeout` (a dead hard mount blocks
  forever); filesystem errors reach users via `describeError`. Never assume WAL: `db/index.ts` picks
  the journal from the mount (`fs/mounts.ts`).
- **Security:** mutating requests need `X-LMSafe-Request: 1`; keep new routes behind the auth hook
  unless deliberately listed in `PUBLIC_ROUTES`. A new route that calls the Hub belongs in
  `HUB_ROUTES` (428 `hf_token_required` until a token is configured).
- **MCP:** `/mcp` (`apps/server/src/mcp/`) takes OAuth access tokens or Settings tokens
  (`Authorization: Bearer`), never the cookie, and they never open `/api`. Sign-in is LMSafe's own
  OAuth server (`auth/oauth.ts`, `http/oauth-routes.ts`); approving needs a session. Tools call the
  same services as the routes; mutating tools go below the read-only cutoff in `tools.ts`, Hub ones
  pass `{ hub: true }`. Never add tools that manage sign-in or MCP access.
