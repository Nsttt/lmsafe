# Changelog

Release Please adds GitHub's generated release notes for each version. Versions follow
[Semantic Versioning](https://semver.org/).

## 0.4.1 (2026-12-22)

## What's Changed
* fix: use per-op stall timeout on adopt, catch dangling symlinks, show scan badge by @jbroma in https://github.com/Nsttt/lmsafe/pull/17
* refactor: split the Settings page into sections by @Nsttt in https://github.com/Nsttt/lmsafe/pull/18


**Full Changelog**: https://github.com/Nsttt/lmsafe/compare/v0.4.0...v0.4.1

## 0.4.0 (2026-12-21)

## What's Changed
* fix(server): make archive updates all-or-nothing by @Nsttt in https://github.com/Nsttt/lmsafe/pull/9
* feat: outgoing notifications (webhook, ntfy, Apprise) by @Nsttt in https://github.com/Nsttt/lmsafe/pull/8
* feat: download bandwidth limit with a weekly schedule by @Nsttt in https://github.com/Nsttt/lmsafe/pull/6
* feat: estimate the memory a model needs and mark what fits your GPU by @Nsttt in https://github.com/Nsttt/lmsafe/pull/7
* docs: explain why a Hugging Face token is required by @jbroma in https://github.com/Nsttt/lmsafe/pull/13
* feat: discover and adopt untracked folders on store rescan by @jbroma in https://github.com/Nsttt/lmsafe/pull/11
* feat: add read-only HF_ENDPOINT mirror for archived repos by @jbroma in https://github.com/Nsttt/lmsafe/pull/12
* build: adopt oxlint, oxfmt, tsrs and @nkzw/oxlint-config by @Nsttt in https://github.com/Nsttt/lmsafe/pull/14
* test: pause updates on bytes written, not bytes sent by @Nsttt in https://github.com/Nsttt/lmsafe/pull/15
* ci: switch the changelog to GitHub-generated release notes by @Nsttt in https://github.com/Nsttt/lmsafe/pull/16

## New Contributors
* @jbroma made their first contribution in https://github.com/Nsttt/lmsafe/pull/13

**Full Changelog**: https://github.com/Nsttt/lmsafe/compare/v0.3.0...v0.4.0

## [0.3.0](https://github.com/Nsttt/lmsafe/compare/v0.2.0...v0.3.0) (2026-12-20)


### Features

* **server:** serve an MCP endpoint with OAuth sign-in and API tokens ([ae45212](https://github.com/Nsttt/lmsafe/commit/ae4521227bdef725010d8c1612d4782eb92392f4))
* **web:** add MCP access to Settings and a consent screen for app sign-in ([1eb18e2](https://github.com/Nsttt/lmsafe/commit/1eb18e2e31b62591d29fe27321b3574ebea55138))


### Bug Fixes

* **server:** check the OAuth resource parameter in linear time ([92b2e8a](https://github.com/Nsttt/lmsafe/commit/92b2e8a91b15e76e63c68ae3587e490157c259d0))
* **server:** revoke an OAuth grant when a spent refresh token is reused ([eb9149c](https://github.com/Nsttt/lmsafe/commit/eb9149cc2dc55efb89cd82e54622d077120de15a))
* **site:** enable workers.dev URLs for branch previews ([4eec01f](https://github.com/Nsttt/lmsafe/commit/4eec01f8ed2a5535235773dace8c43b7073bd4c3))

### [MCP access](https://github.com/Nsttt/lmsafe#agents-and-scripts-mcp)

- An MCP endpoint at `/mcp` (Streamable HTTP) so agents can do everything the web app does:
  search the Hub, archive, update, verify, repair, move and delete archives, steer jobs, and
  manage stores and the Hugging Face token.
- MCP clients sign in with your LMSafe account: LMSafe is their OAuth 2.1 authorization server
  (discovery, dynamic client registration, PKCE, rotating refresh tokens), and a signed-in user
  approves each app with full or read-only access on a consent screen.
- **Settings → MCP access** lists every connected app and token with who approved it and when it
  was last used, revokes them, and creates tokens (shown once) for scripts that can't sign in.

## [0.2.0] - 2026-12-20

### Changed

- OpenID Connect is now optional. Password sign-in is the default: set `LMSAFE_PASSWORD`, or
  create the admin password in the browser on first run when no sign-in method is configured.
  A password created on first run is stored hashed and can be changed in Settings (which signs
  out other password sessions); `LMSAFE_PASSWORD` replaces it if it is forgotten. Once OIDC is
  configured, only `LMSAFE_PASSWORD` keeps a password beside it.
- `LMSAFE_LOCAL_PASSWORD` is now `LMSAFE_PASSWORD`, which turns password sign-in on by itself.
  The 0.1 pair (`LMSAFE_LOCAL_LOGIN=true` with `LMSAFE_LOCAL_PASSWORD`) still works; a password
  that 0.1 had switched off stays off.
- Password checks are counted against the per-IP lockout before they run, and at most two run
  at once, so bursts of guesses can't get past the limit or tie up the file I/O threads.

### Fixed

- Blank values in `.env` (such as the empty OIDC lines in `.env.example`) are treated as unset
  instead of failing validation at startup.

## [0.1.0] - 2026-12-19

The first release.

### Discover

- Browse the Hugging Face Hub the way huggingface.co does: trending, most downloaded, most
  liked, recently updated or created, with search and infinite scroll.
- Models filter by task and library; datasets filter by modality, row count, file format
  and task. Entries show author avatars, size, recency, downloads and likes, plus whether
  the repo is already in your safe.
- Model and dataset pages with the rendered card, files, license and tags. Paste a
  huggingface.co link or `owner/name` to open one directly.

### Archive

- Archive a whole model or dataset, or pick individual files. Stores are directories on
  any disk; downloads that wouldn't fit are refused up front.
- Resumable, parallel HTTP Range downloads that survive pauses, restarts, dropped
  connections and stalled CDNs. Partial files never appear in the archive.
- Every file is verified against the Hub's hashes and repaired once if corrupt. Update
  checks show a per-file diff and fetch only what changed.
- Jobs can be paused, resumed, cancelled, retried and reprioritised, with live progress.
- Each archive carries a `.lmsafe.json`, so a store can be rescanned to rebuild the catalog.

### Self-hosting

- Sign-in through any OpenID Connect identity provider, with group
  restrictions, plus an opt-in local password for break-glass access.
- First-run setup for the required Hugging Face token, verified before it is saved.
- Runs on local disks, NFS and SMB shares, FUSE mounts and Docker Desktop: SQLite picks
  its journal and locking from the filesystem, a second instance on the same database is
  refused, and unreachable shares show as such instead of hanging the app.
- Multi-arch container image (`linux/amd64`, `linux/arm64`) at `ghcr.io/nsttt/lmsafe`,
  running as a non-root user with a healthcheck and graceful shutdown.

[0.2.0]: https://github.com/Nsttt/lmsafe/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Nsttt/lmsafe/releases/tag/v0.1.0
