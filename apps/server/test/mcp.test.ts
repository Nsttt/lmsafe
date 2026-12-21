import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type {
  AdoptResult,
  ApiToken,
  ApiTokenCreated,
  Archive,
  Job,
  JsonObject,
  StoreImportResult,
} from "@lmsafe/shared";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isOurResource } from "../src/auth/oauth.ts";
import { bytes, FakeHub } from "./fake-hub.ts";
import { createHarness, type Harness, settled } from "./harness.ts";

const hub = new FakeHub();
const SHA1 = "1".repeat(40);
const REPO = "org/model";
const weights = bytes(1024 * 1024 + 3, 7);

let h: Harness;
let base: string;
const clients: Array<Client> = [];

beforeAll(async () => {
  await hub.start();
});
afterAll(async () => {
  await hub.stop();
});
beforeEach(async () => {
  hub.faults = {};
  hub.setRepo(REPO, {
    sha: SHA1,
    pipelineTag: "text-generation",
    files: {
      "model.safetensors": weights,
      "config.json": Buffer.from('{"model_type":"test"}'),
      "README.md": Buffer.from("---\nlicense: mit\n---\n# Test model\n"),
    },
  });
  h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token });
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
  await h.login();
});
afterEach(async () => {
  for (const c of clients.splice(0)) {
    await c.close().catch(() => {});
  }
  await h.close();
});

async function createToken(name: string, readOnly = false): Promise<ApiTokenCreated> {
  const r = await h.api<ApiTokenCreated>("POST", "/api/tokens", { name, readOnly });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

async function connect(secret: string): Promise<Client> {
  return connectWith({ requestInit: { headers: { Authorization: `Bearer ${secret}` } } });
}

async function connectWith(
  opts: ConstructorParameters<typeof StreamableHTTPClientTransport>[1],
): Promise<Client> {
  const client = new Client({ name: "lmsafe-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), opts));
  clients.push(client);
  return client;
}

/** Call a tool and parse its JSON text result. */
async function call<T = JsonObject>(
  client: Client,
  name: string,
  args: JsonObject = {},
): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const first = res.content[0];
  const text = first?.type === "text" ? first.text : "";
  if (res.isError) {
    throw new Error(`tool ${name} failed: ${text}`);
  }
  return JSON.parse(text) as T;
}

/** POST a raw JSON-RPC message to /mcp. */
const rawMcp = (headers: Record<string, string>) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

describe("API tokens", () => {
  it("shows the secret once and only a prefix afterwards", async () => {
    const created = await createToken("agent");
    expect(created.secret).toMatch(/^lmsafe_[A-Za-z0-9_-]{43}$/);
    expect(created.token).toMatchObject({ kind: "token", createdBy: "Admin", expiresAt: null });
    expect(created.secret.startsWith(created.token.prefix ?? "-")).toBe(true);
    const list = await h.api<{ tokens: Array<ApiToken> }>("GET", "/api/tokens");
    expect(list.body.tokens).toEqual([created.token]);
    expect(JSON.stringify(list.body)).not.toContain(created.secret);
  });

  it("are managed with a session only and never open the cookie API", async () => {
    const { secret } = await createToken("agent");
    const bearer = { authorization: `Bearer ${secret}` };
    const noCookie = { cookie: null, csrf: true } as const;
    expect((await h.api("GET", "/api/tokens", undefined, noCookie)).status).toBe(401);
    expect((await h.api("POST", "/api/tokens", { name: "x" }, noCookie)).status).toBe(401);
    // A token is no substitute for a session on /api.
    const res = await fetch(`${base}/api/archives`, { headers: bearer });
    expect(res.status).toBe(401);
    // Creating one needs the CSRF header like every other mutation.
    expect((await h.api("POST", "/api/tokens", { name: "x" }, { csrf: false })).status).toBe(403);
    expect((await h.api("POST", "/api/tokens", { name: "" })).status).toBe(400);
  });

  it("guards /mcp: no token, a wrong token, a cookie or a revoked token get 401", async () => {
    const created = await createToken("agent");
    const none = await rawMcp({});
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await rawMcp({ authorization: "Bearer lmsafe_nope" })).status).toBe(401);
    expect((await rawMcp({ authorization: `Basic ${created.secret}` })).status).toBe(401);
    expect((await rawMcp({ cookie: h.cookie, "x-lmsafe-request": "1" })).status).toBe(401);

    expect((await rawMcp({ authorization: `Bearer ${created.secret}` })).status).toBe(200);
    expect((await h.api("DELETE", `/api/tokens/${created.token.id}`)).status).toBe(200);
    expect((await rawMcp({ authorization: `Bearer ${created.secret}` })).status).toBe(401);
    expect((await h.api("DELETE", `/api/tokens/${created.token.id}`)).status).toBe(404);
  });

  it("records when a token was last used", async () => {
    const created = await createToken("agent");
    expect(created.token.lastUsedAt).toBeNull();
    await rawMcp({ authorization: `Bearer ${created.secret}` });
    const list = await h.api<{ tokens: Array<ApiToken> }>("GET", "/api/tokens");
    expect(list.body.tokens[0]?.lastUsedAt).not.toBeNull();
  });
});

describe("MCP tools", () => {
  it("discovers, archives, inspects and deletes a model end to end", async () => {
    const client = await connect((await createToken("agent")).secret);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["search_models", "archive_repo", "get_job"]));

    const page = await call<{ models: Array<{ id: string }> }>(client, "search_models", {
      q: "model",
    });
    expect(page.models.map((m) => m.id)).toContain(REPO);

    const detail = await call<{ sha: string; nFiles: number; card?: string }>(client, "get_repo", {
      repoId: REPO,
    });
    expect(detail).toMatchObject({ sha: SHA1, nFiles: 3 });
    expect(detail.card).toBeUndefined();
    // The memory estimate rides along, judged against the GPU memory set in Settings.
    h.ctx.settings.setVramBytes(1024 ** 3);
    const { memory } = await call<{
      memory: { vramBytes: number; model: { fit: string; kvCacheBytes: null } };
    }>(client, "get_repo", { repoId: REPO });
    expect(memory.vramBytes).toBe(1024 ** 3);
    // The test config.json has no layer counts, so the KV cache (and the verdict) is uncertain.
    expect(memory.model).toMatchObject({ kvCacheBytes: null, fit: "uncertain" });
    const withCard = await call<{ card: string }>(client, "get_repo", {
      repoId: REPO,
      includeCard: true,
    });
    expect(withCard.card.startsWith("# Test model")).toBe(true);

    const { job } = await call<{ job: Job }>(client, "archive_repo", { repoId: REPO });
    expect(job).toMatchObject({ type: "download", repoId: REPO });
    await h.waitFor(settled(REPO, "download"));
    await h.waitFor(settled(REPO, "verify"));
    const done = await call<{ job: Job }>(client, "get_job", { jobId: job.id });
    expect(done.job.status).toBe("done");

    const { archives } = await call<{ archives: Array<Archive> }>(client, "list_archives");
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatchObject({ repoId: REPO, complete: true, badFiles: [] });
    const archived = join(h.home, "archives", "org", "model", "model.safetensors");
    expect((await readFile(archived)).equals(weights)).toBe(true);

    const files = await call<{ files: Array<{ path: string; downloaded: boolean }> }>(
      client,
      "list_files",
      { repoId: REPO, match: "config" },
    );
    expect(files.files).toEqual([
      expect.objectContaining({ path: "config.json", downloaded: true }),
    ]);

    await call(client, "delete_archive", { repoId: REPO });
    expect((await call<{ archives: Array<Archive> }>(client, "list_archives")).archives).toEqual(
      [],
    );
  });

  it("gives a read-only token only the tools that look", async () => {
    const client = await connect((await createToken("viewer", true)).secret);
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["search_models", "list_archives", "get_job"]));
    expect(names).toContain("get_bandwidth");
    for (const name of [
      "archive_repo",
      "adopt_store_folders",
      "delete_archive",
      "control_job",
      "remove_files",
      "set_bandwidth",
    ]) {
      expect(names).not.toContain(name);
    }
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    // The tool doesn't exist for this token, so calling it anyway is a protocol error.
    await expect(
      client.callTool({ name: "archive_repo", arguments: { repoId: REPO } }),
    ).rejects.toThrow(/not found/);
    expect(h.ctx.manager.list("all")).toEqual([]);
  });

  it("reports bad input and service errors as tool errors", async () => {
    const client = await connect((await createToken("agent")).secret);
    const unsafe = await client.callTool({ name: "get_repo", arguments: { repoId: "../../etc" } });
    expect(unsafe.isError).toBe(true);
    const missing = await client.callTool({ name: "get_job", arguments: { jobId: "nope" } });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain("No job nope");
    const notArchived = await client.callTool({
      name: "verify_archive",
      arguments: { repoId: REPO },
    });
    expect(notArchived.isError).toBe(true);
  });

  it("asks for a Hugging Face token before using the Hub", async () => {
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl });
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
    await h.login();
    const client = await connect((await createToken("agent")).secret);
    const res = await client.callTool({ name: "search_models", arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("Hugging Face token");
    expect(await call(client, "get_summary")).toMatchObject({ archives: 0 });
  });
});

// ---------------------------------------------------------------------- OAuth

const REDIRECT = "http://127.0.0.1:43123/callback";

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(redirectUris = [REDIRECT], name = "Test Agent") {
  const res = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris }),
  });
  return { status: res.status, body: (await res.json()) as JsonObject };
}

/** GET /oauth/authorize without following the redirect; returns the Location. */
async function authorize(params: Record<string, string>): Promise<URL> {
  const res = await fetch(`${base}/oauth/authorize?${new URLSearchParams(params)}`, {
    redirect: "manual",
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location") ?? "", base);
}

const token = (params: Record<string, string>) =>
  fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, string> }));

/** Register, authorize, approve as the signed-in admin and return the code. */
async function signIn(opts: { readOnly?: boolean; scope?: string; redirect?: string } = {}) {
  const reg = await register();
  const clientId = reg.body.client_id as string;
  const { verifier, challenge } = pkce();
  const consent = await authorize({
    client_id: clientId,
    redirect_uri: opts.redirect ?? REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
    ...(opts.scope ? { scope: opts.scope } : null),
  });
  expect(consent.pathname).toBe("/connect");
  const id = consent.searchParams.get("request") ?? "";
  const decided = await h.api<{ redirectTo: string }>("POST", `/api/oauth/requests/${id}`, {
    approve: true,
    readOnly: opts.readOnly ?? false,
  });
  expect(decided.status, JSON.stringify(decided.body)).toBe(200);
  const back = new URL(decided.body.redirectTo);
  return { clientId, verifier, back, code: back.searchParams.get("code") ?? "" };
}

describe("MCP sign-in (OAuth)", () => {
  it("advertises how to sign in", async () => {
    const res = await rawMcp({});
    const challenge = res.headers.get("www-authenticate") ?? "";
    const metaUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metaUrl).toBe(`${base}/.well-known/oauth-protected-resource/mcp`);
    const prm = (await (await fetch(metaUrl ?? "")).json()) as JsonObject;
    expect(prm).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    const as = (await (
      await fetch(`${base}/.well-known/oauth-authorization-server`)
    ).json()) as JsonObject;
    expect(as).toMatchObject({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    const bad = await rawMcp({ authorization: "Bearer lmsafe_nope" });
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("signs in a real MCP client through the browser consent screen", async () => {
    // The official client SDK drives discovery, registration, PKCE and the code exchange.
    let authUrl: URL | null = null;
    let info: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
    let saved: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
    let verifier = "";
    const provider: OAuthClientProvider = {
      redirectUrl: REDIRECT,
      clientMetadata: {
        client_name: "SDK Agent",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      clientInformation: () => info,
      saveClientInformation: (i) => {
        info = i;
      },
      tokens: () => saved,
      saveTokens: (t) => {
        saved = t;
      },
      redirectToAuthorization: (url) => {
        authUrl = url;
      },
      saveCodeVerifier: (v) => {
        verifier = v;
      },
      codeVerifier: () => verifier,
    };
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      authProvider: provider,
    });
    await expect(
      new Client({ name: "sdk", version: "1" }).connect(transport),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(authUrl).not.toBeNull();

    // The "browser": /oauth/authorize hands over to the consent screen...
    const res = await fetch(authUrl ?? "", { redirect: "manual" });
    const consent = new URL(res.headers.get("location") ?? "", base);
    expect(consent.pathname).toBe("/connect");
    const id = consent.searchParams.get("request") ?? "";
    // ...which only a signed-in user can read or answer.
    expect(
      (await h.api("GET", `/api/oauth/requests/${id}`, undefined, { cookie: null })).status,
    ).toBe(401);
    const shown = await h.api<{ clientName: string; redirectTarget: string }>(
      "GET",
      `/api/oauth/requests/${id}`,
    );
    expect(shown.body).toMatchObject({
      clientName: "SDK Agent",
      redirectTarget: "127.0.0.1:43123",
    });
    const decided = await h.api<{ redirectTo: string }>("POST", `/api/oauth/requests/${id}`, {
      approve: true,
    });
    await transport.finishAuth(new URL(decided.body.redirectTo).searchParams);

    const client = await connectWith({ authProvider: provider });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("archive_repo");
    const list = await h.api<{ tokens: Array<ApiToken> }>("GET", "/api/tokens");
    expect(list.body.tokens).toEqual([
      expect.objectContaining({
        name: "SDK Agent",
        kind: "oauth",
        createdBy: "Admin",
        prefix: null,
      }),
    ]);
  });

  it("exchanges a code once, with PKCE, and rotates refresh tokens", async () => {
    const { clientId, verifier, back, code } = await signIn();
    expect(back.searchParams.get("state")).toBe("st4te");
    expect(back.searchParams.get("iss")).toBe(base);
    const redeem = {
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code,
    };

    expect((await token({ ...redeem, code_verifier: pkce().verifier })).body.error).toBe(
      "invalid_grant",
    );
    // The failed attempt burned the code: it is single use.
    expect((await token({ ...redeem, code_verifier: verifier })).body.error).toBe("invalid_grant");

    const again = await signIn();
    const wrongRedirect = await token({
      grant_type: "authorization_code",
      client_id: again.clientId,
      redirect_uri: "http://127.0.0.1:43123/other",
      code: again.code,
      code_verifier: again.verifier,
    });
    expect(wrongRedirect.body.error).toBe("invalid_grant");

    const third = await signIn();
    const ok = await token({
      grant_type: "authorization_code",
      client_id: third.clientId,
      redirect_uri: REDIRECT,
      code: third.code,
      code_verifier: third.verifier,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read write" });
    const access = ok.body.access_token ?? "";
    expect((await rawMcp({ authorization: `Bearer ${access}` })).status).toBe(200);

    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: third.clientId,
      refresh_token: ok.body.refresh_token ?? "",
    });
    expect(refreshed.status).toBe(200);
    expect((await rawMcp({ authorization: `Bearer ${access}` })).status).toBe(401);
    expect((await rawMcp({ authorization: `Bearer ${refreshed.body.access_token}` })).status).toBe(
      200,
    );
    // Another client can't use the new refresh token...
    const stolen = await token({
      grant_type: "refresh_token",
      client_id: again.clientId,
      refresh_token: refreshed.body.refresh_token ?? "",
    });
    expect(stolen.body.error).toBe("invalid_grant");
    // ...and revoking in Settings ends the grant.
    const [grant] = (await h.api<{ tokens: Array<ApiToken> }>("GET", "/api/tokens")).body.tokens;
    expect((await h.api("DELETE", `/api/tokens/${grant?.id}`)).status).toBe(200);
    expect((await rawMcp({ authorization: `Bearer ${refreshed.body.access_token}` })).status).toBe(
      401,
    );
  });

  it("revokes the whole grant when a spent refresh token comes back", async () => {
    // Regression: rotation forgot spent tokens, so after a thief refreshed first the
    // replay was just refused and the thief's pair stayed valid (RFC 9700 §4.14.2).
    const { clientId, verifier, code } = await signIn();
    const first = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
    });
    const refresh = (refresh_token: string) =>
      token({ grant_type: "refresh_token", client_id: clientId, refresh_token });
    // The thief trades the stolen token in, twice over...
    const thief1 = await refresh(first.body.refresh_token ?? "");
    const thief2 = await refresh(thief1.body.refresh_token ?? "");
    expect(thief2.status).toBe(200);
    // ...then the real client shows up with the token it still holds.
    const replay = await refresh(first.body.refresh_token ?? "");
    expect(replay.body.error).toBe("invalid_grant");
    expect((await rawMcp({ authorization: `Bearer ${thief2.body.access_token}` })).status).toBe(
      401,
    );
    expect((await refresh(thief2.body.refresh_token ?? "")).body.error).toBe("invalid_grant");
    expect((await h.api<{ tokens: Array<ApiToken> }>("GET", "/api/tokens")).body.tokens).toEqual(
      [],
    );
  });

  it("expires access tokens and honours RFC 7009 revocation", async () => {
    const { clientId, verifier, code } = await signIn();
    const ok = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
    });
    const access = ok.body.access_token ?? "";
    h.ctx.db.prepare("update api_tokens set expires_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await rawMcp({ authorization: `Bearer ${access}` })).status).toBe(401);
    const res = await fetch(`${base}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: ok.body.refresh_token ?? "" }),
    });
    expect(res.status).toBe(200);
    expect((await h.api<{ tokens: Array<ApiToken> }>("GET", "/api/tokens")).body.tokens).toEqual(
      [],
    );
  });

  it("grants read-only access when asked, by the user or by the client's scope", async () => {
    for (const opts of [{ readOnly: true }, { scope: "read" }]) {
      const { clientId, verifier, code } = await signIn(opts);
      const ok = await token({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code,
        code_verifier: verifier,
      });
      expect(ok.body.scope).toBe("read");
      const client = await connect(ok.body.access_token ?? "");
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("list_archives");
      expect(names).not.toContain("archive_repo");
    }
  });

  it("lets a loopback client change ports, and sends a denial back as access_denied", async () => {
    const { back } = await signIn({ redirect: "http://127.0.0.1:50000/callback" });
    expect(back.origin).toBe("http://127.0.0.1:50000");

    const reg = await register();
    const consent = await authorize({
      client_id: reg.body.client_id as string,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
    });
    const id = consent.searchParams.get("request") ?? "";
    const denied = await h.api<{ redirectTo: string }>("POST", `/api/oauth/requests/${id}`, {
      approve: false,
    });
    expect(new URL(denied.body.redirectTo).searchParams.get("error")).toBe("access_denied");
    // A request is answered once.
    expect((await h.api("POST", `/api/oauth/requests/${id}`, { approve: true })).status).toBe(404);
  });

  it("checks the resource parameter in linear time", async () => {
    // Regression: an unanchored /\/+$/ on a long run of slashes took quadratic time
    // on the public token endpoint, stalling the event loop for everyone.
    const reg = await register();
    const started = Date.now();
    const res = await token({
      grant_type: "authorization_code",
      client_id: reg.body.client_id as string,
      redirect_uri: REDIRECT,
      code: "x",
      code_verifier: pkce().verifier,
      resource: `${"/".repeat(200_000)}x`,
    });
    expect(res.body.error).toBe("invalid_target");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(isOurResource(`${base}/mcp///`, `${base}/mcp`)).toBe(true);
    expect(isOurResource(`${base}/mcpx`, `${base}/mcp`)).toBe(false);
  });

  it("refuses unsafe registrations and never redirects to an unverified address", async () => {
    expect((await register(["http://evil.example/cb"])).body.error).toBe("invalid_redirect_uri");
    expect((await register(["javascript:alert(1)"])).body.error).toBe("invalid_redirect_uri");
    expect((await register(["https://app.example/cb#frag"])).body.error).toBe(
      "invalid_redirect_uri",
    );
    expect((await register([])).status).toBe(400);
    const ok = await register(["https://app.example/cb", "cursor://anysphere.cursor/callback"]);
    expect(ok.status).toBe(201);
    expect(ok.body.token_endpoint_auth_method).toBe("none");

    const clientId = ok.body.client_id as string;
    const { challenge } = pkce();
    const base = { client_id: clientId, response_type: "code", code_challenge: challenge };
    // Unknown client or redirect: the user sees the error; the address gets nothing.
    const unknownClient = await authorize({
      ...base,
      client_id: "mcp_nope",
      redirect_uri: "https://app.example/cb",
      code_challenge_method: "S256",
    });
    expect(unknownClient.pathname).toBe("/connect");
    expect(unknownClient.searchParams.get("error")).toBeTruthy();
    const unregistered = await authorize({
      ...base,
      redirect_uri: "https://evil.example/cb",
      code_challenge_method: "S256",
    });
    expect(unregistered.origin).not.toBe("https://evil.example");
    expect(unregistered.searchParams.get("error")).toBeTruthy();
    // A known client and redirect: protocol errors go back to it.
    const plain = await authorize({
      ...base,
      redirect_uri: "https://app.example/cb",
      code_challenge_method: "plain",
      state: "s",
    });
    expect(plain.origin).toBe("https://app.example");
    expect(plain.searchParams.get("error")).toBe("invalid_request");
    expect(plain.searchParams.get("state")).toBe("s");
    const wrongResource = await authorize({
      ...base,
      redirect_uri: "https://app.example/cb",
      code_challenge_method: "S256",
      resource: "https://other.example/mcp",
    });
    expect(wrongResource.searchParams.get("error")).toBe("invalid_target");
  });
});

describe("OAuth client registration limits", () => {
  it("makes room by evicting unused registrations, never approved ones", async () => {
    // Regression: a flood of junk registrations filled the cap and locked new clients out.
    const { clientId, verifier, code } = await signIn();
    const ok = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
    });
    expect(ok.status).toBe(200);
    const insert = h.ctx.db.prepare(
      "insert into oauth_clients (id, name, redirect_uris, client_uri, created_at) values (?, 'junk', '[]', null, ?)",
    );
    for (let i = 0; i < 1000; i++) {
      insert.run(`junk_${i}`, new Date().toISOString());
    }

    const fresh = await register();
    expect(fresh.status).toBe(201);
    const count = h.ctx.db.prepare("select count(*) as n from oauth_clients").get() as {
      n: number;
    };
    expect(count.n).toBeLessThanOrEqual(1000);
    expect(h.ctx.oauth.client(clientId)).not.toBeNull();
    expect((await rawMcp({ authorization: `Bearer ${ok.body.access_token}` })).status).toBe(200);
  });

  it("never lets one client's sign-in requests displace another's", async () => {
    // Regression: at the pending cap, any new request evicted the oldest one of any client.
    const ask = (clientId: string) =>
      authorize({
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: "code",
        code_challenge: pkce().challenge,
        code_challenge_method: "S256",
      });
    const victim = (await register()).body.client_id as string;
    const victimRequest = (await ask(victim)).searchParams.get("request") ?? "";
    const noisy = (await register()).body.client_id as string;
    const noisyIds: Array<string> = [];
    for (let i = 0; i < 25; i++) {
      noisyIds.push((await ask(noisy)).searchParams.get("request") ?? "");
    }
    // A client only displaces its own older requests.
    expect(h.ctx.oauth.request(noisyIds[0] ?? "")).toBeNull();
    expect(h.ctx.oauth.request(noisyIds[24] ?? "")).not.toBeNull();
    expect(h.ctx.oauth.request(victimRequest)).not.toBeNull();
    // One address can only start so many (30 per window; 26 so far).
    for (let i = 0; i < 4; i++) {
      await ask(noisy);
    }
    expect((await ask(noisy)).searchParams.get("error")).toBe("temporarily_unavailable");

    // A full queue (from many clients and addresses) turns new requests away
    // instead of evicting one a user is about to approve.
    const params = {
      response_type: "code",
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
    };
    const resource = `${base}/mcp`;
    let n = 0;
    for (let c = 0; h.ctx.oauth.request(victimRequest) && c < 400; c++) {
      const client = h.ctx.oauth.register(
        { name: `flood ${c}`, redirectUris: [REDIRECT], clientUri: null },
        `10.0.${c >> 4}.${c & 15}`,
      );
      try {
        for (let k = 0; k < 5; k++, n++) {
          h.ctx.oauth.begin(params, client, REDIRECT, base, resource, `10.1.${c}.${k}`);
        }
      } catch (error) {
        expect((error as Error).message).toMatch(/Too many sign-ins in progress/);
        break;
      }
    }
    expect(n).toBeGreaterThan(900);
    expect(h.ctx.oauth.request(victimRequest)).not.toBeNull();
  });

  it("limits registrations per address", async () => {
    const statuses: Array<number> = [];
    for (let i = 0; i < 21; i++) {
      statuses.push((await register()).status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe("MCP tools for the rest of the app", () => {
  it("manages stores, settings and job history", async () => {
    const client = await connect((await createToken("agent")).secret);
    const facets = await call<{ models: { libraries: Array<string> } }>(client, "list_facets");
    expect(facets.models.libraries).toContain("gguf");
    const settings = await call<{ hfToken: { source: string; preview: string } }>(
      client,
      "get_settings",
    );
    expect(settings.hfToken.source).toBe("env");
    expect(JSON.stringify(settings)).not.toContain(hub.token);

    const { store } = await call<{ store: { id: string; name: string } }>(client, "create_store", {
      name: "Second",
      path: join(h.home, "second"),
    });
    expect(store.name).toBe("Second");
    await call(client, "set_default_store", { storeId: store.id });
    const stores = (
      await call<{ stores: Array<{ id: string; isDefault: boolean }> }>(client, "list_stores")
    ).stores;
    expect(stores.find((s) => s.id === store.id)?.isDefault).toBe(true);
    const refused = await client.callTool({
      name: "remove_store",
      arguments: { storeId: store.id },
    });
    expect(refused.isError).toBe(true); // the default store stays
    expect(await call(client, "rescan_store", { storeId: store.id })).toMatchObject({
      imported: 0,
      untracked: [],
    });
    expect(await call(client, "clear_finished_jobs")).toMatchObject({ removed: 0 });
  });

  it("discovers and adopts untracked folders through MCP", async () => {
    const client = await connect((await createToken("agent")).secret);
    const { stores } = await call<{ stores: Array<{ id: string; path: string }> }>(
      client,
      "list_stores",
    );
    const store = stores[0]!;
    const dir = join(store.path, "org", "model");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "model.safetensors"), weights);
    await writeFile(join(dir, "config.json"), '{"model_type":"test"}');
    await writeFile(join(dir, "README.md"), "---\nlicense: mit\n---\n# Test model\n");

    const scanned = await call<StoreImportResult>(client, "rescan_store", { storeId: store.id });
    expect(scanned).toEqual({
      imported: 0,
      skipped: 0,
      untrackedTimedOut: false,
      untracked: [
        {
          repoId: REPO,
          fileCount: 3,
          sizeBytes:
            weights.length +
            Buffer.byteLength('{"model_type":"test"}') +
            Buffer.byteLength("---\nlicense: mit\n---\n# Test model\n"),
          truncated: false,
        },
      ],
    });

    const sentBefore = hub.cdnBytesSent;
    const adopted = await call<AdoptResult>(client, "adopt_store_folders", {
      storeId: store.id,
      repoIds: [REPO],
    });
    expect(adopted.failed).toEqual([]);
    expect(adopted.adopted).toEqual([
      expect.objectContaining({ repoId: REPO, matchedFiles: 3, totalRepoFiles: 3 }),
    ]);

    await h.waitFor(settled(REPO, "verify"));
    expect(hub.cdnBytesSent - sentBefore).toBe(0);
    const { archives } = await call<{ archives: Array<Archive> }>(client, "list_archives");
    expect(archives).toEqual([
      expect.objectContaining({ repoId: REPO, complete: true, fullSnapshot: true, badFiles: [] }),
    ]);
  });

  it("requires a Hugging Face token for adopt_store_folders but not rescan_store", async () => {
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl });
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
    await h.login();

    const client = await connect((await createToken("agent")).secret);
    const { stores } = await call<{ stores: Array<{ id: string; path: string }> }>(
      client,
      "list_stores",
    );
    const store = stores[0]!;
    await mkdir(join(store.path, "org", "model"), { recursive: true });
    await writeFile(join(store.path, "org", "model", "config.json"), '{"model_type":"test"}');

    const scanned = await call<StoreImportResult>(client, "rescan_store", { storeId: store.id });
    expect(scanned.untracked).toHaveLength(1);

    const blocked = await client.callTool({
      name: "adopt_store_folders",
      arguments: { storeId: store.id, repoIds: [REPO] },
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain("Hugging Face token");
  });

  it("reads and sets the bandwidth schedule", async () => {
    const client = await connect((await createToken("agent")).secret);
    expect(await call(client, "get_bandwidth")).toMatchObject({
      source: "none",
      effective: { limit: "unlimited" },
    });
    const night = { days: [5], start: "22:00", end: "06:00", limit: "unlimited" };
    const set = await call<{ source: string; schedule: { windows: Array<unknown> } }>(
      client,
      "set_bandwidth",
      { schedule: { defaultLimit: 4 * 1024 * 1024, windows: [night] } },
    );
    expect(set).toMatchObject({ source: "ui", schedule: { windows: [night] } });
    expect(h.ctx.bandwidth.schedule().schedule.defaultLimit).toBe(4 * 1024 * 1024);
    const bad = await client.callTool({
      name: "set_bandwidth",
      arguments: { schedule: { defaultLimit: "slow", windows: [] } },
    });
    expect(bad.isError).toBe(true);
    await call(client, "set_bandwidth", { schedule: null });
    expect(h.ctx.bandwidth.state().source).toBe("none");
  });
});
