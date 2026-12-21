---

title: Configuration
description: Set environment variables in the .env file beside compose.yaml, then run docker compose up -d to apply changes.
section: Reference
order: 70
---

The [example environment file](https://github.com/Nsttt/lmsafe/blob/main/.env.example) lists the available settings. Its example HTTPS address is for a reverse proxy. Leave `LMSAFE_PUBLIC_URL` unset for local HTTP.

## Server and sessions

- `LMSAFE_PUBLIC_URL` sets the external origin. [Single sign-on](/docs/sign-in/) requires it to build the callback URL.
- `LMSAFE_HOST` and `LMSAFE_PORT` default to `127.0.0.1` and `7860` outside Docker. Inside Docker the server listens on `0.0.0.0`. Compose publishes the port on host loopback only.
- `LMSAFE_TRUST_PROXY` defaults to `false`. Compose sets it to `true` for the proxy.
- `LMSAFE_ALLOWED_HOSTS` is a comma-separated list of allowed host names. An empty list allows any host.
- `LMSAFE_SESSION_DAYS` defaults to 14 days. Activity extends the session.
- `LMSAFE_PASSWORD` overrides the first-run admin password. The minimum length is 12 characters.

## Storage

- `LMSAFE_HOME` holds the database. It defaults to `~/.lmsafe` or `/data` in Docker.
- `LMSAFE_ARCHIVE_DIR` sets the first store. The default is `archives` under the home directory.
- `LMSAFE_DB_JOURNAL` accepts `auto`, `wal` or `delete`. Leave it on `auto` unless [mount detection](/docs/stores/#database-on-a-share) is wrong.

## Hugging Face

- `HF_TOKEN` supplies the required Hugging Face token at startup. A token saved in **Settings** takes precedence. LMSafe requires a token even for public repos to stay within Hugging Face's authenticated rate limits and avoid anonymous IP throttling or temporary bans during browsing and multi-connection downloads.
- `HF_ENDPOINT` defaults to `https://huggingface.co`. Only use a mirror you trust with your token.

## Downloads and maintenance

- `LMSAFE_MAX_ACTIVE` and `LMSAFE_MAX_VERIFY` each default to one concurrent job. Downloads and moves share the first limit.
- `LMSAFE_CONNECTIONS` defaults to 8 parallel connections per download.
- `LMSAFE_CHUNK_MB` defaults to 32 MB per range.
- `LMSAFE_STALL_SECS` defaults to 60 seconds without data before a retry.
- `LMSAFE_BANDWIDTH_LIMIT` caps download speed for all running downloads together, in binary units per second (`500K`, `20MB`, `1.5G`). Unset or `unlimited` means no cap. A schedule saved in **Settings → Bandwidth** replaces it.
- `LMSAFE_UPDATE_CHECK_HOURS` defaults to 12 hours. Set it to `0` to disable automatic checks.
- `LMSAFE_JOB_HISTORY_DAYS` defaults to 30 days of finished jobs.

## Bandwidth schedule

**Settings → Bandwidth** sets one speed cap that every running download shares, across all of its connections. A default applies at all times, and weekly windows override it on chosen days and hours. A window's limit can be a speed, unlimited, or paused. While downloads are paused they keep their place and pick up where they left off when the window ends. Changes apply to downloads already running, with no restart. Moves between stores are local disk copies and are never throttled.

Windows use the server's local time zone, and the Settings page shows which zone that is. Docker containers default to UTC, so set `TZ` (for example `TZ=Europe/Madrid`) to schedule in your own time. A window whose end is at or before its start runs past midnight, and a window from `00:00` to `00:00` covers the whole day. When windows overlap, the lowest limit wins.
