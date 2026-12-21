---

title: Install LMSafe
description: Run LMSafe with Docker Compose on a local machine, create the admin account and connect to Hugging Face.
section: Getting started
order: 10
---

## Start the container

You'll need Docker with Compose and a machine that can reach huggingface.co. Run these commands in an empty directory and keep it for future upgrades.

```sh
curl -fsSLO https://raw.githubusercontent.com/Nsttt/lmsafe/main/compose.yaml
touch .env
docker compose up -d
```

Compose reads settings from `.env`. An empty file uses the local defaults. Docker pulls the latest release for AMD64 or ARM64 and creates the `lmsafe-data` volume for the database and your first [store](/docs/stores/).

## Create the admin password

Open [http://127.0.0.1:7860](http://127.0.0.1:7860) on the same machine. Create a password of at least 12 characters. LMSafe signs you in immediately.

> **Keep the first visit private.** Anyone who can reach the setup screen can claim the instance. For a remote server, set `LMSAFE_PASSWORD` in `.env` before starting and follow the [HTTPS guide](/docs/sign-in/).

## Connect Hugging Face

Create a free [Read token on Hugging Face](https://huggingface.co/settings/tokens). Paste it into the second setup screen. LMSafe checks it with the Hub and saves it on the server. You can replace it in **Settings**.

A token is required even for public models and datasets. Hugging Face applies strict rate limits to anonymous traffic and can throttle or temporarily block an unauthenticated IP during catalog browsing, scheduled update checks, and multi-connection downloads. Authenticating with a Read token raises those limits, reduces the risk of IP bans, and unlocks gated or private repositories.

Open **Discover**. If the catalogue loads, you're ready to [archive a model](/docs/first-archive/).

## Upgrade an installation

Back up your data, then run these commands from the original directory. Compose reuses the named volume.

```sh
docker compose pull
docker compose up -d
docker compose ps
```

Wait for the service to report `healthy`. To control when you upgrade, pin the image in `compose.yaml` to a [release](https://github.com/Nsttt/lmsafe/releases) such as `ghcr.io/nsttt/lmsafe:0.2.0`.
