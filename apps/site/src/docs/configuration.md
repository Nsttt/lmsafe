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

- `HF_TOKEN` supplies the token at startup. A token saved in **Settings** takes precedence.
- `HF_ENDPOINT` defaults to `https://huggingface.co`. Only use a mirror you trust with your token.

## Downloads and maintenance

- `LMSAFE_MAX_ACTIVE` and `LMSAFE_MAX_VERIFY` each default to one concurrent job. Downloads and moves share the first limit.
- `LMSAFE_CONNECTIONS` defaults to 8 parallel connections per download.
- `LMSAFE_CHUNK_MB` defaults to 32 MB per range.
- `LMSAFE_STALL_SECS` defaults to 60 seconds without data before a retry.
- `LMSAFE_UPDATE_CHECK_HOURS` defaults to 12 hours. Set it to `0` to disable automatic checks.
- `LMSAFE_JOB_HISTORY_DAYS` defaults to 30 days of finished jobs.
- `LMSAFE_AUTO_COMPACT` is off by default. Set it to `true` to [compact](/docs/compacting/) each archive once its download has verified.
