# AGENTS.md: LMSafe

Self-hosted Hugging Face model archiver. pnpm monorepo: `apps/server` (Fastify, Node 26),
`apps/web` (React SPA), `packages/shared` (API contract).

## Gate

`pnpm check` (oxlint + oxfmt + typecheck + tests) must pass; `pnpm build` must succeed. Bugs get a regression
test in `apps/server/test/` when it fits (the fake Hub/CDN/OIDC fixtures cover most flows).
Lint is oxlint with `@nkzw/oxlint-config` (type-aware through tsrs), format is oxfmt; typecheck is
`tsrs`. Call oxlint through `pnpm lint`/`pnpm format`: they set `TSRS_LINT_RUN_EXTERNAL_CODE=1` so
reylo's SQL types load. Fix findings rather than disabling rules.

## Rules

- **API contract lives in `packages/shared`.** Change `schemas.ts`/`client.ts` first, then server and
  web. Repo ids go in query strings or bodies, never in URL paths (they contain `/`). Exception: the
  read-only Hub mirror under `/hf`, where Hugging Face client compatibility requires repo ids in URL
  paths.
- **Repo ids:** models are `owner/name`, datasets `datasets/owner/name` (the Hub reserves
  "datasets", so they never collide). That one string keys archives, jobs, `.lmsafe.json` and the
  store path; use `repoType`/`bareRepoId`/`toRepoId` from `packages/shared/src/repo.ts`, and only
  the Hub client turns it into `/api/models/…` or `/api/datasets/…`.
- **Schema changes:** edit `apps/server/reylo/schema.sql`, run `pnpm --filter @lmsafe/server db:new <name>`
  then `db:dev`. Never edit an applied migration. CI and Docker use `db:prepare` (`reylo migrate deploy`;
  reylo refuses `migrate dev` when `CI` is set).
- **SQL lives in `.sql` files** under `apps/server/src/db/queries/`, typed by reylo
  (`tsrs --runExternalCode`). Alias columns to camelCase; select flags as `x = 1 as "x"` to get booleans.
- **Server runs TS from source in dev** (Node type stripping: erasable syntax only, `.ts` import
  extensions) and **as a Rolldown bundle in production** (`dist/main.js`): reylo must stay bundled
  there or its embedded migrations are lost.
- **Downloads:** never send the Hub token to non-Hub origins; never place partial data at a final
  path (stage in `.lmsafe/parts`, rename when complete). `.lmsafe.json` is the source of truth; the
  `archives` table is a cache rebuilt by store import. Updates never touch live files before commit:
  they stage in `.lmsafe/staged` behind `.lmsafe/update.json`, and `commitPlan` (`fs/update-plan.ts`)
  journals then rolls forward; keep its steps idempotent.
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
- **Notifications:** `services/notifications.ts`, fire-and-forget (timeout, bounded retries,
  log only); never await delivery from jobs or the scheduler. Payload v1 is documented in
  `apps/site/src/docs/notifications.md`: add fields, never change them. Config stays off MCP.
