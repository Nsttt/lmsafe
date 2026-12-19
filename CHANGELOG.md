# Changelog

All notable changes to LMSafe are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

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

[Unreleased]: https://github.com/Nsttt/lmsafe/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Nsttt/lmsafe/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Nsttt/lmsafe/releases/tag/v0.1.0
