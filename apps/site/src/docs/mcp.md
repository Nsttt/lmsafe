---

title: Connect an MCP client
description: Give an agent access to the catalogue and choose whether it can start downloads or change archives.
section: Administration
order: 60
---

## Check your version

Look for **Settings → MCP access**. MCP is available on the [main branch](https://github.com/Nsttt/lmsafe) and the `edge` image. The 0.2.0 release doesn't include it. Check the [release notes](https://github.com/Nsttt/lmsafe/releases) before changing versions.

## Sign in from a client

Add your LMSafe address with `/mcp` at the end as a Streamable HTTP server. For example, in Claude Code, replace the domain in this command with your own.

```sh
claude mcp add --transport http lmsafe https://models.example.com/mcp
```

Connect from the client. A browser window opens for you to sign in to LMSafe and approve the app. Use **Read-only** to start. Full access also permits changes, including deleting archives.

Ask the client to list your stores and their free space. Compare its answer with **Stores** in LMSafe. This check works without downloading a model.

## Connect a script

Create a token under **Settings → MCP access**. Save it in your secret manager when LMSafe shows it. Configure your client to send it as a bearer token in the `Authorization` header to `/mcp`.

A Settings token opens `/mcp` and the read-only `/hf` Hub mirror (not the web API), while browser OAuth sign-in grants open `/mcp` only. LMSafe keeps the Hugging Face token on the server.

## Revoke access

In **Settings → MCP access**, find the connected app or token. Check its last use and revoke it when it's no longer needed.
