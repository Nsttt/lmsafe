<img src="assets/icon.svg" width="64" height="64" alt="">

# LMSafe

A self-hosted safe for Hugging Face models and datasets. Browse the Hub the way you
would on huggingface.co, pick a model or dataset (or just the files you want), and
LMSafe downloads it to your own disks, verifies every byte against the Hub's hashes, tells
you when the upstream repo changes, and updates only what changed.

It is written in TypeScript, built as a monorepo with a modern web UI and single sign-on
through your identity provider (any OpenID Connect server).

![LMSafe's Discover page: Hugging Face models searched for "SmolLM2" in a two-column catalogue, two of them marked "In safe" and one transferring at 38%](assets/screenshots/discover.png)

## What it does

**Discover.** Trending, most downloaded, most liked or recently updated models, filtered
by task (text generation, image-text-to-text, speech recognition, …) and library
(Transformers, GGUF, MLX, Diffusers, …), with search and infinite scroll. Each model has a
page with its rendered model card, files, license, parameter count, base models and tags.
Switch the catalogue to **Datasets** to browse those the same way, filtered by modality
(text, image, audio, tabular, …), row count, file format and task; each dataset has a page
with its dataset card, files, size and license. Pasting a huggingface.co model or dataset
link opens it directly.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/datasets.png" alt="The Datasets catalogue filtered to Question Answering, with SQuAD marked In safe"></td>
    <td width="50%"><img src="assets/screenshots/model-dark.png" alt="A model page in dark mode: the rendered model card beside the archive panel showing it archived"></td>
  </tr>
  <tr>
    <td align="center">Datasets, filtered by modality, size, format and task</td>
    <td align="center">A model page, here in the dark theme</td>
  </tr>
</table>

**Archive.** Models and datasets archive the same way. One click archives a whole snapshot; the file picker archives a subset (say,
one GGUF quantization out of twenty). Archives live in _stores_, which are directories on
any disk you mount. A store shows its free space, and a download that wouldn't fit is refused
up front, counting everything already queued for that store.

**Smaller archives.** Two things shrink what you keep, and neither loses a byte. When a repo
ships the same weights several times over (`model.safetensors` beside `pytorch_model.bin`,
`tf_model.h5` and `flax_model.msgpack`), the file picker points out what looks like a copy and
skips it in one click; that alone is often more than half the repo. And _Compact_ packs an archive's large
files in place: float weights are compressed (about 29% smaller for BF16, 15% for FP16 and
FP32), and tensors that several files share are stored once, which is most of a GGUF repo
when you keep more than one quantization. See [Compacting archives](#compacting-archives).

**A download engine that survives real life.** Files download over parallel HTTP range
requests with byte-level resume. Pause, a restart of the server, a dropped connection or a
stalled CDN all continue from the bytes already on disk. Partial files are staged under
`.lmsafe/` and moved into place only when complete, so an archive directory never contains a
truncated file.

**Integrity and updates.** Every finished download is verified (SHA-256 for LFS files,
the git blob hash for regular files) and a corrupted file is re-downloaded automatically,
once. Archives are checked for upstream changes every 12 hours (configurable). An update shows
a per-file diff (changed, new, removed, missing) and fetches only the changed files.
The old copy stays usable until each replacement is complete.

**Jobs you can steer.** Downloads, moves between stores, verifications and compacting run as
jobs: pause, resume, cancel, retry, reprioritise ("run now" preempts the least advanced running
job), or edit a paused download's file selection. Hashing and compacting run in their own lane,
so they never hold up the next download. Progress, speed and ETA update live in the browser.

![The Jobs page: a 3.2 GB download at 78% with speed and ETA, above the history of finished downloads and verifications](assets/screenshots/jobs.png)

**Works on a phone.** The whole app adapts to small screens, so you can check on a download or
queue a model from the couch.

<p align="center">
  <img src="assets/screenshots/phone.png" width="320" alt="Discover on a phone: the same catalogue in a single column, with In safe and transfer progress">
</p>

**Agents can drive it too.** LMSafe serves a [Model Context Protocol](https://modelcontextprotocol.io)
endpoint, so Claude Code or any other MCP client can search the Hub, archive a model, check
for updates and follow the jobs, with the same rules as the web app. See
[Agents and scripts (MCP)](#agents-and-scripts-mcp).

**Your data stays readable without the app.** Each archive directory holds the files exactly as
on the Hub plus a `.lmsafe.json` describing the archive (files you chose to compact are packed
instead, in a [documented format](docs/packed-format.md) that a short script can restore). Models live at `<store>/<owner>/<name>/`
and datasets at `<store>/datasets/<owner>/<name>/`, the same paths huggingface.co uses. The database is only a cache of those
files: point a fresh install at a store, press _Rescan_, and the catalog is rebuilt.

## Run it

The [LMSafe documentation](https://lmsafe.nstlopez.com/docs/) walks through installation,
your first archive and adding a NAS share.

### Docker Compose (recommended)

```bash
curl -fsSLO https://raw.githubusercontent.com/Nsttt/lmsafe/main/compose.yaml
curl -fsSL https://raw.githubusercontent.com/Nsttt/lmsafe/main/.env.example -o .env
# edit .env: set LMSAFE_PUBLIC_URL (everything else is optional)
docker compose up -d
```

Compose pulls `ghcr.io/nsttt/lmsafe`, a multi-arch image (`linux/amd64`, `linux/arm64`, so
NAS boxes and Raspberry Pis work too). Tags:

| Tag      | What it is                                           |
| -------- | ---------------------------------------------------- |
| `0.2.0`  | An exact release. Pin this for predictable upgrades. |
| `0.2`    | The latest patch of a minor release.                 |
| `latest` | The latest release.                                  |
| `edge`   | The current `main` branch, rebuilt on every push.    |

To build from a checkout instead, clone the repo and uncomment `build: .` in `compose.yaml`.

The container listens on `127.0.0.1:7860` and keeps its database, sessions and the default
store in the `lmsafe-data` volume. Put your reverse proxy (Traefik, Caddy, nginx) in front
with TLS and route your domain to it. For more disks, mount them into the container
(see `compose.yaml`) and add them as stores in the UI.

The image is about 100 MB (Node 26 slim, non-root user) and has a healthcheck. It shuts down
gracefully: running downloads are parked and resume on the next start.

### First run: an admin password, then Hugging Face

Open LMSafe in a browser. If you haven't configured a way to sign in (no `LMSAFE_PASSWORD`, no
OpenID Connect provider), the first screen asks you to create the admin password: you're signed in
with it right away and use it from then on. Do this before the instance is reachable by anyone
else, because until then whoever opens the page first can claim it. To decide the password up
front instead, set `LMSAFE_PASSWORD` (at least 12 characters) in `.env`; that also skips the
screen, and it replaces a first-run password if you ever forget yours.

LMSafe browses and downloads through a Hugging Face access token, and it requires one. After
signing in, a second setup screen asks for a token (a **Read** token from
[huggingface.co/settings/tokens](https://huggingface.co/settings/tokens) is enough). LMSafe checks
it with the Hub before saving, then stores it on the server, so it is asked for once and never
again. You can replace or remove it later in Settings. To skip the screen entirely, set
`HF_TOKEN` in `.env` instead. Until a token is configured, every Hub-facing API endpoint answers
`428` with the code `hf_token_required`.

### Sign-in

Password sign-in is the default: the admin password from the first run, or `LMSAFE_PASSWORD`.
Failed attempts are locked out per IP after 5 tries. A password created on first run can be
changed in Settings; one from `LMSAFE_PASSWORD` is changed in `.env`.

#### Optional: single sign-on with OpenID Connect

If you already run an identity provider, LMSafe can use it instead of (or alongside) the
password. LMSafe is an OpenID Connect client, so any compliant provider works. In yours:

1. Create a **confidential** OAuth2/OpenID client with the redirect URI
   `https://models.example.com/api/auth/oidc/callback` and the `openid`, `profile` and
   `email` scopes.
2. Grant access to the users or groups who should be able to sign in.
3. Copy the provider's **issuer URL** (the one serving `/.well-known/openid-configuration`),
   the client ID and the secret into `.env`:

```env
LMSAFE_PUBLIC_URL=https://models.example.com
LMSAFE_OIDC_ISSUER=https://auth.example.com
LMSAFE_OIDC_CLIENT_ID=...
LMSAFE_OIDC_CLIENT_SECRET=...
LMSAFE_OIDC_LABEL=SSO
# optional: only members of these groups (from the "groups" claim) may sign in
LMSAFE_OIDC_ALLOWED_GROUPS=lmsafe-users
```

The login uses the authorization code flow with PKCE, state and nonce. Signing out also ends
the provider session (RP-initiated logout) when the provider supports it. With OIDC configured
and no `LMSAFE_PASSWORD`, single sign-on is the only way in: a password created on first run
stops working, and sessions signed in with it end. Set `LMSAFE_PASSWORD` as well to keep a
password for when the provider is down.

### Without Docker

Requires Node.js 26 and pnpm 12.

```bash
pnpm install
pnpm build
LMSAFE_PASSWORD='change-me-please' pnpm start
```

Then open http://127.0.0.1:7860. `pnpm start` reads the environment only, so pass the variables
or export them first.

## Configuration

All configuration is environment variables. `.env.example` documents every one; the main ones:

| Variable                                                                   | Default                         | Purpose                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `LMSAFE_PUBLIC_URL`                                                        | —                               | Public https URL. Enables secure cookies and HSTS; required for OIDC.                               |
| `LMSAFE_OIDC_ISSUER`, `LMSAFE_OIDC_CLIENT_ID`, `LMSAFE_OIDC_CLIENT_SECRET` | —                               | Optional single sign-on.                                                                            |
| `LMSAFE_OIDC_ALLOWED_GROUPS`                                               | —                               | Restrict sign-in to these groups (`groups` claim).                                                  |
| `LMSAFE_PASSWORD`                                                          | first-run setup                 | Admin password (12+ characters). Without it, you create one on first run.                           |
| `LMSAFE_HOME`                                                              | `~/.lmsafe` (`/data` in Docker) | Database and default store.                                                                         |
| `LMSAFE_ARCHIVE_DIR`                                                       | `$LMSAFE_HOME/archives`         | The default store's directory (more stores can be added in the UI).                                 |
| `LMSAFE_DB_JOURNAL`                                                        | `auto`                          | SQLite journal: `auto`, `wal` or `delete`. See [Storage](#storage-local-disks-nas-shares-and-fuse). |
| `LMSAFE_TRUST_PROXY`                                                       | `false` (`true` in compose)     | Trust `X-Forwarded-*` from your proxy.                                                              |
| `LMSAFE_ALLOWED_HOSTS`                                                     | any                             | Host header allowlist.                                                                              |
| `HF_TOKEN`                                                                 | —                               | Hugging Face token. Required: set it here or enter it on the first-run setup screen (which wins).   |
| `HF_ENDPOINT`                                                              | `https://huggingface.co`        | Hub endpoint, for mirrors.                                                                          |
| `LMSAFE_MAX_ACTIVE` / `LMSAFE_MAX_VERIFY`                                  | `1` / `1`                       | Concurrent transfer and verify jobs.                                                                |
| `LMSAFE_CONNECTIONS` / `LMSAFE_CHUNK_MB`                                   | `8` / `32`                      | Parallel connections per download, and range chunk size.                                            |
| `LMSAFE_UPDATE_CHECK_HOURS`                                                | `12`                            | Automatic update checks (`0` disables).                                                             |
| `LMSAFE_AUTO_COMPACT`                                                      | `false`                         | Compact each archive once downloaded. See [Compacting archives](#compacting-archives).              |

## Storage: local disks, NAS shares and FUSE

LMSafe keeps two kinds of data, and they can live in different places:

- **The database** (`$LMSAFE_HOME/lmsafe.db`): stores, jobs, sessions and the Hugging Face
  token. It is small and is the only thing that needs care.
- **Stores**: directories holding the archives themselves. Each archive carries a `.lmsafe.json`,
  so a store survives a lost database: add it again and press _Rescan_.

At startup LMSafe reads the mount table and logs where the database landed; Settings → Database
and each store card show the same. What it does with that:

| Where it lives                                                         | Database                                                                       | Stores                                                                                                     |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Local disk (ext4, xfs, btrfs, ZFS, APFS, a Docker volume)              | WAL journal. Other processes can read it, e.g. `sqlite3 lmsafe.db .backup`.    | Fully supported.                                                                                           |
| NFS or SMB share, Docker Desktop bind mount, other network filesystems | Rollback journal and an exclusive lock held while LMSafe runs.                 | Fully supported.                                                                                           |
| FUSE (sshfs, mergerfs, rclone, …)                                      | Same as a network share, plus a warning: prefer a local disk if it misbehaves. | rclone and S3-style mounts need a write cache (rclone: `--vfs-cache-mode writes`) for resumable downloads. |

SQLite's WAL mode keeps its index in shared memory, which network filesystems can't provide, so
on a share LMSafe switches to the classic rollback journal. The exclusive lock also means a
second LMSafe instance pointed at the same database refuses to start instead of corrupting it.
`LMSAFE_DB_JOURNAL=wal` or `=delete` overrides the choice. On a share you'll see `lmsafe.db-journal` next to the database the
whole time: in exclusive mode SQLite reuses that file instead of recreating it per commit.

**Running the database on a NAS share** works, with three rules:

1. **Mount with `hard`, never `soft`.** A soft mount turns a NAS hiccup into a failed write in
   the middle of a transaction. LMSafe warns at startup if it sees `soft`.
2. **Keep file locking on.** NFSv4 locks by itself; NFSv3 needs the lock daemon (no `nolock`,
   no `local_lock=all`), SMB needs byte-range locks (no `nobrl`). Without them the lock can't
   stop a second machine, and LMSafe warns about it.
3. **One instance per database.** Run LMSafe from one place; share the stores, not the database.

While the NAS is unreachable on a hard mount, database calls wait for it, so LMSafe pauses
with it and carries on when the share is back. If you want the UI to stay up during NAS
maintenance, keep `LMSAFE_HOME` on a local disk and put only the stores on the share; that is
also the fastest setup.

**Stores on shares** need no special setup. LMSafe probes each store with a time limit, so a
NAS that disappears shows its stores as _not responding_ (and refuses new downloads into them)
instead of hanging the app. Downloads are staged under `.lmsafe/` and only renamed into place
after an fsync; `.lmsafe.json` is written the same way. Rescans look only where archives can be
(`<owner>/<name>` and `datasets/<owner>/<name>`), skipping NAS housekeeping folders such as
`@eaDir`, `#recycle` and `.snapshot`. A move between stores on different filesystems copies,
fsyncs and only then deletes the original.

**Permissions.** The Docker image runs as uid 1000. If your share belongs to another user (on
a Synology that is often `1026:100`), run the container as that user with `user: "1026:100"`
in `compose.yaml`, or map users on the NAS (`all_squash` with an `anonuid`). When a write is
refused, the error names the uid and gid LMSafe ran as. FAT32 can't hold files over 4 GB, and
SMB and exFAT reject some characters in file names; LMSafe reports both plainly.

## Agents and scripts (MCP)

LMSafe serves the [Model Context Protocol](https://modelcontextprotocol.io) over Streamable HTTP
at `/mcp`, on the same port as the web app, so an agent can do anything the web app does.

**Sign-in.** MCP clients sign in with your LMSafe account. Add the endpoint to a client; for
Claude Code:

```bash
claude mcp add --transport http lmsafe https://models.example.com/mcp
```

The client opens LMSafe in your browser. You sign in as usual (password or single sign-on) and
choose **full** or **read-only** access for that app on a consent screen; only someone who can
sign in to LMSafe can let an app in. Under the hood LMSafe is the app's OAuth 2.1 authorization
server, as the MCP spec describes: clients find it through the endpoint's `401` (RFC 9728),
register themselves (RFC 7591), and use PKCE. Access tokens last an hour and refresh tokens
rotate on every use (a refresh token that comes back after it was used revokes the whole
connection, since it must have leaked); an app that stays away for 30 days has to sign in again. Every connected app
is listed in **Settings → MCP access**, with who approved it and when it was last used, and can be
revoked there. Clients may insist on https for sign-in outside `localhost`, so set
`LMSAFE_PUBLIC_URL` when LMSafe sits behind a reverse proxy.

**Scripts** that can't open a browser use a token instead: create one in **Settings → MCP access**
(it is shown once) and send it as `Authorization: Bearer lmsafe_...`.

**Tools.** Everything the web app does, except managing sign-in itself:

| Area                  | Tools                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Discover              | `search_models`, `search_datasets`, `list_facets`, `get_repo`, `list_files`                                           |
| Archives              | `list_archives`, `get_archive_status`, `archive_repo`, `add_files`, `remove_files`, `move_archive`, `delete_archive`  |
| Updates and integrity | `check_updates`, `get_update_diff`, `apply_update`, `verify_archive`, `repair_archive`                                |
| Disk space            | `compact_archive`, `unpack_archive`                                                                                   |
| Jobs                  | `list_jobs`, `get_job`, `control_job` (pause, resume, run now, cancel, retry), `set_job_files`, `clear_finished_jobs` |
| Stores                | `list_stores`, `create_store`, `rescan_store`, `set_default_store`, `remove_store`                                    |
| Settings              | `get_summary`, `get_settings`, `set_hf_token`                                                                         |

Read-only access gets only the tools that look. The admin password and MCP access itself are
managed in the web app only, so a connected app can't lock you out or let other apps in.

## Compacting archives

_Compact_ (in an archive's menu) packs the archive's large files to save disk space. It is
lossless: _Unpack_ gives back the original files, byte for byte.

What it saves depends on what the files are:

| Files                                            | Typical saving                                       |
| ------------------------------------------------ | ---------------------------------------------------- |
| BF16 weights (most current LLMs as safetensors)  | about 29%                                            |
| FP16 and FP32 weights                            | about 15%                                            |
| Several GGUF quantizations of one model          | around half: the variants reuse each other's tensors |
| A single GGUF quantization                       | 2–5%                                                 |
| Text data (JSON Lines, CSV)                      | most of it                                           |
| Already compressed data (Parquet, images, audio) | nothing, so these are left as they are               |

What to know before you use it:

- **A packed file is not a plain file any more.** It leaves the archive directory and lives
  under `.lmsafe/` until you unpack it, so tools that read the directory directly (llama.cpp,
  Ollama, `from_pretrained`) need the archive unpacked first. Files under 8 MiB are never
  packed: configs, tokenizers and the README stay where they are.
- **Nothing is removed until its packed copy is proven.** Each file is packed, read back, and
  compared against its SHA-256; only then is the original deleted. A file that already fails its
  hash is refused. Pausing, cancelling or losing power midway leaves every file either as it was
  or packed.
- **Everything else keeps working.** Verification decodes packed files and checks them against
  the Hub's hashes, a damaged one is repaired by downloading it again, updates replace what
  changed, and moves carry the packed data along.
- **Compacting needs room for one file**: the largest file is written packed before its original
  goes. Unpacking needs room for the difference, plus one file.
- **It runs in the verify lane**, so it does not compete with downloads. Expect roughly
  100–400 MB/s on a local disk; a NAS is usually the limit.

Set `LMSAFE_AUTO_COMPACT=true` to compact every archive after it has downloaded and verified.
The on-disk format is specified in [docs/packed-format.md](docs/packed-format.md), and
[docs/unpack.py](docs/unpack.py) restores packed files without LMSafe.

## How it works

```
apps/
  site/       Public website and docs                  (Astro, static HTML)
  server/     Fastify API, job engine, Hub client       (Node 26, TypeScript)
  web/        React SPA                                 (Vite 8, TanStack Router/Query, Tailwind 4)
packages/
  shared/     zod schemas for the API contract, typed client, formatting
```

**Downloads.** The Hub's `/resolve/` endpoint redirects LFS files to a CDN and Xet-backed files to
the Xet bridge, and both honour HTTP `Range`. So a single segmented downloader covers every file type
without a Xet client. Each file downloads into a preallocated `.part` with a sidecar recording which
byte ranges are on disk; a pool of connections pulls chunks across the job's files. Checkpoints fsync
the data before recording it, signed CDN URLs are cached until they expire, a connection that goes
quiet is retried with backoff, and the auth token is never sent to CDN redirect targets.

**Compacting.** A packed file is a small container listing the file as segments. Large tensors
(found by parsing the safetensors or GGUF header) become objects named by the SHA-256 of their
bytes, so a tensor that several files of an archive share is stored once; everything else stays
in the container. Data is cut into 4 MiB blocks, each split into byte planes by element width
and compressed with zstd from `node:zlib`, which is what makes float weights compressible: the
sign and exponent bytes repeat, the mantissa bytes do not.

**Database.** SQLite through Node's built-in `node:sqlite` (no native modules). Queries are plain
`.sql` files in `apps/server/src/db/queries/`, typed by [reylo](https://reylo.dev) from the live
schema at compile time, and migrations (`apps/server/reylo/`) run in-process at startup. The
production build is one bundle with the queries compiled and the migrations embedded.

**Live updates.** The browser holds one Server-Sent Events stream: a snapshot of all jobs whenever
progress changes (throttled to 4 Hz), and invalidation events when archives, stores or settings
change.

**Security.** Session cookies are `HttpOnly` and `SameSite=Lax` (plus `Secure` over https).
Only a SHA-256 of the session id is stored. Every mutating request needs an `X-LMSafe-Request` header,
which cross-site pages cannot send without a CORS preflight the server never grants. Cross-site
fetches are refused via `Sec-Fetch-Site`. Responses carry a strict CSP, `X-Frame-Options: DENY`
and HSTS over https. Repo ids and file paths from the Hub are validated before they touch the
filesystem. MCP access tokens (from OAuth sign-in or Settings) are stored as SHA-256 hashes too,
are accepted only in the `Authorization` header (never as a cookie, so there is nothing for a
cross-site page to ride on) and open the MCP endpoint only, never the cookie API. Approving an
app takes a signed-in session and the CSRF header; redirect addresses must be registered exactly
(https, loopback http, or an app's own scheme), and an unverified one never receives a code or an
error.

## Development

Run `pnpm dev:site` to work on the [public site](apps/site/README.md) independently.
The regular `pnpm dev` command starts the server and web app.

```bash
pnpm install
cp .env.example .env    # for dev, e.g. LMSAFE_PASSWORD=some-dev-password
pnpm dev                # API on :7860 (watch mode) + web on http://localhost:5173
```

| Command                                      | What it does                                                        |
| -------------------------------------------- | ------------------------------------------------------------------- |
| `pnpm check`                                 | Biome lint + typecheck (including SQL) + all tests                  |
| `pnpm test`                                  | Unit and integration tests (fake Hub, fake CDN, fake OIDC provider) |
| `pnpm build`                                 | Web app + server bundle                                             |
| `pnpm --filter @lmsafe/server db:new <name>` | Write a migration after editing `reylo/schema.sql`                  |
| `pnpm --filter @lmsafe/server db:dev`        | Apply it to the dev database                                        |

The server tests run the real HTTP stack against an in-process fake Hub whose CDN can inject
failures, stalls and ignored `Range` headers, and a fake OIDC provider that checks PKCE and signs
real RS256 ID tokens.

### Releasing

Use Conventional Commits on `main`. Release Please opens or updates one release PR for
LMSafe, including the changelog and all four package versions. A `fix:` bumps the patch
version and a `feat:` bumps the minor version. Before 1.0, breaking changes bump the minor
version too. Every push to `main` still publishes `edge`.

Review and merge the release PR when you're ready to ship. Release Please tags the merge
commit as `vX.Y.Z`, drafts a GitHub Release and starts the Release workflow on that tag.
It checks the versions and changelog, runs the full gate, publishes the multi-arch image
to `ghcr.io/nsttt/lmsafe` with SBOM and provenance, then publishes the release with the
changelog notes and image digest. If publishing fails, rerun **Release** on the same tag.

The workflow uses the built-in `GITHUB_TOKEN`. Under **Settings → Actions → General**,
enable **Allow GitHub Actions to create and approve pull requests**. Release Please
only opens and updates PRs. A maintainer decides when to merge.

## License

[MIT](LICENSE)
