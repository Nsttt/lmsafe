---

title: HTTPS and sign-in
description: Put LMSafe behind a reverse proxy and choose who can sign in with a password or OpenID Connect.
section: Administration
order: 50
---

## Serve LMSafe over HTTPS

If this is a new installation, set a private `LMSAFE_PASSWORD` of at least 12 characters in `.env` before exposing the service. Alternatively, finish the [local setup](/docs/) first.

1. Terminate TLS at your reverse proxy. On the Docker host, proxy requests to `http://127.0.0.1:7860`. Keep the port bound to loopback.
2. Forward the original host and scheme. Have the proxy overwrite any client-supplied forwarding headers. Compose enables `LMSAFE_TRUST_PROXY`.
3. Set `LMSAFE_PUBLIC_URL` to your external HTTPS origin in `.env`. Recreate the service with `docker compose up -d`.

```env
LMSAFE_PUBLIC_URL=https://models.example.com
```

Open your HTTPS address to sign in. An HTTPS public URL enables secure cookies, so remove the sample URL if you switch back to local HTTP.

## Connect an identity provider

Register a confidential OpenID Connect client with the scopes `openid profile email`. For the example above, the exact redirect URI is `https://models.example.com/api/auth/oidc/callback`.

Grant access only to the intended users at the provider. Add the issuer and credentials to `.env`, replacing the example values with your own.

```env
LMSAFE_OIDC_ISSUER=https://auth.example.com
LMSAFE_OIDC_CLIENT_ID=your-client-id
LMSAFE_OIDC_CLIENT_SECRET=your-client-secret
```

To restrict access further, set `LMSAFE_OIDC_ALLOWED_GROUPS` to a comma-separated list. By default LMSafe reads group names from the `groups` claim.

## Test access

Run `docker compose up -d` and sign in through your provider in a private window. Confirm that you can open **Discover**.

> **Check your fallback before switching.** Enabling OIDC disables the password created in the browser and ends those password sessions. Set `LMSAFE_PASSWORD` as well if you need password access during a provider outage.

To replace a forgotten password, set `LMSAFE_PASSWORD` in `.env` and recreate the container. Change an environment-managed password in that file.
