import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdoptResult,
  type Archive,
  type ArchiveRequest,
  type ArchiveStatus,
  type Bandwidth,
  type FilesResponse,
  HF_TOKEN_REQUIRED,
  type HubDatasetDetail,
  type HubDatasetsPage,
  type HubModelDetail,
  type HubModelsPage,
  type Job,
  type Me,
  type Settings,
  type Store,
  type StoreImportResult,
  type UpdateCheck,
  type UpdateDiff,
} from "@lmsafe/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/password.ts";
import { loadConfig } from "../src/config.ts";
import setSetting from "../src/db/queries/set_setting.sql";
import { commitHooks } from "../src/fs/update-plan.ts";
import { importHooks } from "../src/services/archives.ts";
import { bytes, FakeHub } from "./fake-hub.ts";
import { FakeOidc } from "./fake-oidc.ts";
import { createHarness, type Harness, LOCAL_PASSWORD, settled } from "./harness.ts";

const hub = new FakeHub();
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const REPO = "org/model";
const weights = bytes(3 * 1024 * 1024 + 17, 11);
const extra = bytes(100_000, 5);
const config = Buffer.from('{"model_type":"test"}');
const card = Buffer.from("---\nlicense: mit\n---\n# Test model\n\nHello ![logo](./logo.png)\n");

function resetRepo() {
  hub.setRepo(REPO, {
    sha: SHA1,
    pipelineTag: "text-generation",
    files: {
      "model.safetensors": weights,
      "config.json": config,
      "sub/extra.bin": extra,
      "README.md": card,
    },
  });
}

const DATASET = "datasets/acme/corpus";
const shard = bytes(2 * 1024 * 1024 + 5, 21);

function resetDataset() {
  hub.setRepo(DATASET, {
    sha: SHA1,
    tags: [
      "task_categories:question-answering",
      "modality:text",
      "format:parquet",
      "size_categories:1K<n<10K",
      "size_categories:10K<n<100K",
    ],
    files: {
      "data/train-00000-of-00001.parquet": shard,
      "README.md": Buffer.from("---\npretty_name: Test Corpus\n---\n# Corpus\n"),
    },
  });
}

let h: Harness;

/** Load the config this harness's home would get with `env` set. */
const configFor = (env: Record<string, string>) => loadConfig({ LMSAFE_HOME: h.home, ...env });

beforeAll(async () => {
  await hub.start();
});
afterAll(async () => {
  await hub.stop();
});
beforeEach(async () => {
  hub.faults = {};
  resetRepo();
  resetDataset();
  h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token });
});
afterEach(async () => {
  await h.close();
});

const modelDir = () => join(h.home, "archives", "org", "model");
const planFile = () => join(modelDir(), ".lmsafe", "update.json");
const stagedDir = () => join(modelDir(), ".lmsafe", "staged");
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

/** SHA2: new weights and config, sub/extra.bin gone upstream. */
const weights2 = bytes(3 * 1024 * 1024 + 99, 12);
const config2 = Buffer.from('{"model_type":"test","v":2}');
function publishUpdate() {
  hub.setRepo(REPO, {
    sha: SHA2,
    files: { "model.safetensors": weights2, "config.json": config2, "README.md": card },
  });
}

async function archiveRecord(): Promise<Archive> {
  return (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives.find(
    (a) => a.repoId === REPO,
  )!;
}

/** The archive is exactly the SHA1 snapshot: every old file, old meta, nothing pending. */
async function expectOldCommit() {
  expect((await readFile(join(modelDir(), "model.safetensors"))).equals(weights)).toBe(true);
  expect((await readFile(join(modelDir(), "config.json"))).equals(config)).toBe(true);
  expect((await readFile(join(modelDir(), "sub/extra.bin"))).equals(extra)).toBe(true);
  const meta = JSON.parse(await readFile(join(modelDir(), ".lmsafe.json"), "utf8"));
  expect(meta.sha).toBe(SHA1);
  expect(await archiveRecord()).toMatchObject({ sha: SHA1, complete: true, nFiles: 4 });
}

async function expectNewCommit() {
  expect((await readFile(join(modelDir(), "model.safetensors"))).equals(weights2)).toBe(true);
  expect((await readFile(join(modelDir(), "config.json"))).equals(config2)).toBe(true);
  expect(await exists(join(modelDir(), "sub/extra.bin"))).toBe(false);
  expect(await exists(planFile())).toBe(false);
  expect(await exists(stagedDir())).toBe(false);
  const meta = JSON.parse(await readFile(join(modelDir(), ".lmsafe.json"), "utf8"));
  expect(meta.sha).toBe(SHA2);
  expect(await archiveRecord()).toMatchObject({
    sha: SHA2,
    complete: true,
    nFiles: 3,
    pendingUpdate: null,
  });
}

async function startUpdate(): Promise<Job> {
  const r = await h.api<{ job: Job }>("POST", "/api/archives/update", {
    repoId: REPO,
    mode: "all",
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.job;
}

/**
 * Start an update and pause it with over 1 MB of the new weights on disk. The CDN hangs partway
 * through every chunk, so the download can't finish first, and the wait is on bytes written: bytes
 * sent may still sit in socket buffers when the disk is slow, and a pause drops those.
 */
async function pauseUpdateMidway(): Promise<Job> {
  hub.faults = { stallAfterBytes: 384 * 1024, stallNext: Number.POSITIVE_INFINITY };
  const job = await startUpdate();
  const written = () =>
    h.ctx.manager.find(job.id)?.activeFiles.find((f) => f.path === "model.safetensors")
      ?.doneBytes ?? 0;
  await h.waitFor(() => written() > 1_000_000);
  await h.api("POST", `/api/jobs/${job.id}/pause`);
  await h.waitFor((jobs) => jobs.find((j) => j.id === job.id)?.status === "paused", 3000);
  hub.faults = {};
  return job;
}

async function archiveAndWait(body: ArchiveRequest = { repoId: REPO }) {
  const r = await h.api<{ job: Job }>("POST", "/api/archives", body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await h.waitFor(settled(body.repoId, "download"));
  await h.waitFor(settled(body.repoId, "verify"));
  return r.body.job;
}

describe("auth", () => {
  it("guards the API and reports login methods", async () => {
    const me = await h.api<Me>("GET", "/api/auth/me");
    expect(me.body).toMatchObject({
      authenticated: false,
      auth: { oidc: false, password: true, passwordSetup: false },
    });
    expect((await h.api("GET", "/api/archives")).status).toBe(401);
  });

  it("cannot be bypassed with an absolute-form request target", async () => {
    // Regression: Fastify routes "GET http://host/api/x" to /api/x, while an auth
    // check keyed on the raw URL saw no "/api/" prefix and let it through.
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = h.app.server.address() as AddressInfo;
    const raw = (head: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = connect(port, "127.0.0.1", () => sock.end(head));
        let out = "";
        sock.on("data", (d) => {
          out += d;
        });
        sock.on("end", () => resolve(out));
        sock.on("error", reject);
      });
    const get = await raw(
      `GET http://x/api/archives HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
    );
    expect(get.split(" ", 2)[1]).toMatch(/^40[01]$/);
    expect(get).not.toContain('"archives"');
    const put = await raw(
      `PUT http://x/api/settings/hf-token HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{"token":null}`,
    );
    expect(put.split(" ", 2)[1]).toMatch(/^40[0-3]$/);
  });

  it("requires the CSRF header on mutations", async () => {
    const r = await h.api("POST", "/api/auth/login", { password: LOCAL_PASSWORD }, { csrf: false });
    expect(r.status).toBe(403);
  });

  it("logs in, rejects wrong passwords and locks out brute force", async () => {
    expect((await h.api("POST", "/api/auth/login", { password: "wrong" })).status).toBe(401);
    await h.login();
    const me = await h.api<Me>("GET", "/api/auth/me");
    expect(me.body.user).toMatchObject({ method: "local" });
    for (let i = 0; i < 5; i++) {
      await h.api("POST", "/api/auth/login", { password: "nope" }, { cookie: null });
    }
    const locked = await h.api(
      "POST",
      "/api/auth/login",
      { password: LOCAL_PASSWORD },
      { cookie: null },
    );
    expect(locked.status).toBe(429);
  });

  it("logs out and invalidates the session", async () => {
    await h.login();
    const cookie = h.cookie;
    expect((await h.api("POST", "/api/auth/logout")).status).toBe(200);
    expect((await h.api("GET", "/api/archives", undefined, { cookie })).status).toBe(401);
  });
});

describe("password sign-in", () => {
  const ADMIN = "first-run-admin-password";

  it("lets the first visitor create the admin password when nothing else is configured", async () => {
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_PASSWORD: "" });
    const before = await h.api<Me>("GET", "/api/auth/me");
    expect(before.body.auth).toMatchObject({ oidc: false, password: false, passwordSetup: true });
    expect((await h.api("GET", "/api/archives")).status).toBe(401);
    expect((await h.api("POST", "/api/auth/login", { password: ADMIN })).status).toBe(404);
    expect((await h.api("POST", "/api/auth/setup", { password: "short" })).status).toBe(400);

    // Two first visitors racing: exactly one wins.
    const [a, b] = await Promise.all([
      h.api<Me>("POST", "/api/auth/setup", { password: ADMIN }, { cookie: "" }),
      h.api<Me>("POST", "/api/auth/setup", { password: "someone-elses-password" }, { cookie: "" }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    const winner = a.status === 200 ? ADMIN : "someone-elses-password";

    const setup = await h.api<Me>("POST", "/api/auth/setup", { password: ADMIN });
    expect(setup.status).toBe(409);
    const login = await h.api<Me>("POST", "/api/auth/login", { password: winner });
    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({
      authenticated: true,
      auth: { password: true, passwordSetup: false },
    });
    expect((await h.api("GET", "/api/archives")).status).toBe(200);
    expect((await h.api<Settings>("GET", "/api/settings")).body.password).toBe("stored");
    expect(
      (await h.api("POST", "/api/auth/login", { password: "not-the-password" }, { cookie: "" }))
        .status,
    ).toBe(401);
  });

  it("creates the password on first run, changes it, and keeps it across restarts", async () => {
    await h.close();
    const home = await mkdtemp(join(tmpdir(), "lmsafe-pw-"));
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_PASSWORD: "", LMSAFE_HOME: home });
    const setup = await h.api<Me>("POST", "/api/auth/setup", { password: ADMIN });
    expect(setup.status).toBe(200);
    expect(setup.body.authenticated).toBe(true); // signed in right away

    const wrong = await h.api("PUT", "/api/settings/password", {
      current: "nope-nope-nope",
      password: "a-brand-new-password",
    });
    expect(wrong.status).toBe(400);
    const changed = await h.api("PUT", "/api/settings/password", {
      current: ADMIN,
      password: "a-brand-new-password",
    });
    expect(changed.status).toBe(200);

    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_PASSWORD: "", LMSAFE_HOME: home });
    expect((await h.api<Me>("GET", "/api/auth/me")).body.auth.passwordSetup).toBe(false);
    expect((await h.api("POST", "/api/auth/login", { password: ADMIN })).status).toBe(401);
    expect(
      (await h.api("POST", "/api/auth/login", { password: "a-brand-new-password" })).status,
    ).toBe(200);

    // LMSAFE_PASSWORD overrides the stored one: the recovery path for a forgotten password.
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    expect(
      (await h.api("POST", "/api/auth/login", { password: "a-brand-new-password" })).status,
    ).toBe(401);
    await h.login();
    expect((await h.api<Settings>("GET", "/api/settings")).body.password).toBe("env");
    const envChange = await h.api("PUT", "/api/settings/password", {
      current: LOCAL_PASSWORD,
      password: "a-brand-new-password",
    });
    expect(envChange.status).toBe(409);
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl }); // for afterEach
  });

  it("signs out other password sessions when the password changes", async () => {
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_PASSWORD: "" });
    expect((await h.api("POST", "/api/auth/setup", { password: ADMIN })).status).toBe(200);
    const mine = h.cookie;
    const other = await h.api("POST", "/api/auth/login", { password: ADMIN }, { cookie: "" });
    const otherCookie = String(other.headers["set-cookie"]).split(";")[0] ?? "";
    expect((await h.api("GET", "/api/archives", undefined, { cookie: otherCookie })).status).toBe(
      200,
    );

    const changed = await h.api("PUT", "/api/settings/password", {
      current: ADMIN,
      password: "rotated-admin-password",
    });
    expect(changed.status).toBe(200);
    // Every session from the old password ends; the changing browser got a fresh cookie.
    const archivesWith = async (cookie: string) =>
      (await h.api("GET", "/api/archives", undefined, { cookie })).status;
    expect(await archivesWith(otherCookie)).toBe(401);
    expect(await archivesWith(mine)).toBe(401);
    expect(h.cookie).not.toBe(mine);
    expect(await archivesWith(h.cookie)).toBe(200);
  });

  it("ends sessions when LMSAFE_PASSWORD changes, without storing a fast hash of it", async () => {
    await h.close();
    const home = await mkdtemp(join(tmpdir(), "lmsafe-envpw-"));
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    await h.login();
    const oldCookie = h.cookie;
    const rows = h.ctx.db.prepare("select key, value from settings").all() as Array<{
      key: string;
      value: string;
    }>;
    const dump = JSON.stringify([rows, h.ctx.db.prepare("select credential from sessions").all()]);
    expect(dump).not.toContain(LOCAL_PASSWORD);
    const fast = createHash("sha256").update(`env:${LOCAL_PASSWORD}`).digest("base64url");
    expect(dump).not.toContain(fast);
    expect(rows.find((r) => r.key === "env_password_hash")?.value).toMatch(/^scrypt\$/);

    await h.close();
    h = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_HOME: home,
      LMSAFE_PASSWORD: "a-new-environment-password",
    });
    expect((await h.api("GET", "/api/archives", undefined, { cookie: oldCookie })).status).toBe(
      401,
    );
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl }); // for afterEach
  });

  it("keeps first-run setup closed on a database that had sign-in before", async () => {
    await h.close();
    const home = await mkdtemp(join(tmpdir(), "lmsafe-lost-env-"));
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home }); // LMSAFE_PASSWORD set
    await h.close();
    // A redeploy that lost its .env: nothing configured, but this is not a fresh install.
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home, LMSAFE_PASSWORD: "" });
    const me = await h.api<Me>("GET", "/api/auth/me");
    expect(me.body.auth).toMatchObject({ oidc: false, password: false, passwordSetup: false });
    expect(
      (await h.api("POST", "/api/auth/setup", { password: "claim-attempt-pass" })).status,
    ).toBe(409);
    expect((await h.api("POST", "/api/auth/login", { password: LOCAL_PASSWORD })).status).toBe(404);
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl }); // for afterEach
  });

  it("keeps setup closed on an upgraded database that predates the marker", async () => {
    await h.close();
    const home = await mkdtemp(join(tmpdir(), "lmsafe-legacy-"));
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    await h.login();
    // Make it look like a 0.1 database that was used: no marker, old sessions expired and pruned,
    // but a saved Hugging Face token is still there.
    h.ctx.db.exec("delete from settings; delete from sessions");
    setSetting.runSync(h.ctx.db, { key: "hf_token", value: "hf_saved_in_the_ui" });
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home, LMSAFE_PASSWORD: "" });
    expect((await h.api<Me>("GET", "/api/auth/me")).body.auth.passwordSetup).toBe(false);
    expect(
      (await h.api("POST", "/api/auth/setup", { password: "claim-attempt-pass" })).status,
    ).toBe(409);
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl }); // for afterEach
  });

  it("keeps setup closed when old sessions were the only sign of use", async () => {
    await h.close();
    const home = await mkdtemp(join(tmpdir(), "lmsafe-legacy-sessions-"));
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    await h.login();
    // A 0.1-style database: no marker, no settings, only a session as evidence of use.
    h.ctx.db.exec("delete from settings");
    await h.close();
    // Restart without any sign-in configured: startup cleanup removes that password session,
    // but the database must still not count as fresh.
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home, LMSAFE_PASSWORD: "" });
    expect((await h.api<Me>("GET", "/api/auth/me")).body.auth.passwordSetup).toBe(false);
    expect(
      (await h.api("POST", "/api/auth/setup", { password: "claim-attempt-pass" })).status,
    ).toBe(409);
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl }); // for afterEach
  });

  it("never lets two simultaneous password changes both win", async () => {
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_PASSWORD: "" });
    expect((await h.api("POST", "/api/auth/setup", { password: ADMIN })).status).toBe(200);
    const session = h.cookie;
    const change = (to: string) =>
      h.api("PUT", "/api/settings/password", { current: ADMIN, password: to }, { cookie: session });
    const [a, b] = await Promise.all([change("first-new-password"), change("second-new-password")]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    const winner = a.status === 200 ? "first-new-password" : "second-new-password";
    const loser = a.status === 200 ? "second-new-password" : "first-new-password";
    const login = async (password: string) =>
      (await h.api("POST", "/api/auth/login", { password }, { cookie: "" })).status;
    expect(await login(loser)).toBe(401);
    expect(await login(winner)).toBe(200);
  });

  it("refuses a sign-in whose check straddled a password change", async () => {
    await h.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_PASSWORD: "" });
    expect((await h.api("POST", "/api/auth/setup", { password: ADMIN })).status).toBe(200);
    const before = h.ctx.passwords.fingerprint();
    const newHash = await hashPassword("rotated-meanwhile-password");
    const checking = h.ctx.passwords.verify(ADMIN); // starts hashing against the current password
    setSetting.runSync(h.ctx.db, { key: "admin_password", value: newHash }); // a rotation lands
    expect(await checking).toBeNull();
    expect(h.ctx.passwords.fingerprint()).not.toBe(before);
  });

  it("counts each attempt before checking it, so parallel guesses can't beat the lockout", async () => {
    const guesses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        h.api("POST", "/api/auth/login", { password: `wrong-guess-${i}` }, { cookie: "" }),
      ),
    );
    const statuses = guesses.map((g) => g.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(3);
    // Locked out now, even with the right password.
    expect((await h.api("POST", "/api/auth/login", { password: LOCAL_PASSWORD })).status).toBe(429);
  });

  it("accepts the 0.1 variable name and rejects short passwords", async () => {
    // 0.1 semantics: the old password name only counts with LMSAFE_LOCAL_LOGIN=true.
    const legacy = { LMSAFE_LOCAL_LOGIN: "true", LMSAFE_LOCAL_PASSWORD: "old-name-still-works" };
    expect(configFor(legacy).password).toBe("old-name-still-works");
    expect(configFor({ LMSAFE_LOCAL_PASSWORD: "old-name-still-works" }).password).toBeNull();
    // A deployment that had switched it off must not get it back, nor fail on a short one.
    const off = configFor({ LMSAFE_LOCAL_LOGIN: "false", LMSAFE_LOCAL_PASSWORD: "short" });
    expect(off.password).toBeNull();
    expect(off.deprecatedEnv.join(" ")).toMatch(/ignored/);
    expect(() => configFor({ LMSAFE_PASSWORD: "too-short" })).toThrow(/at least 12/);
    // 0.1 refused LMSAFE_LOCAL_LOGIN=true without a password; so do we (else setup would open).
    expect(() => configFor({ LMSAFE_LOCAL_LOGIN: "true" })).toThrow(/needs a password/);
    // The example .env leaves OIDC blank; blank values must mean "not configured", not "invalid".
    const blank = configFor({
      LMSAFE_PUBLIC_URL: "https://models.example.com",
      LMSAFE_OIDC_ISSUER: "",
      LMSAFE_OIDC_CLIENT_ID: "",
      LMSAFE_OIDC_CLIENT_SECRET: "",
      LMSAFE_PASSWORD: "",
    });
    expect(blank.oidc).toBeNull();
    expect(blank.password).toBeNull();
  });
});

describe("shutdown", () => {
  it("closes promptly while a live event stream is open", async () => {
    // Regression: an open /api/events stream kept app.close() waiting forever.
    await h.login();
    await h.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = h.app.server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { cookie: h.cookie },
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    await reader.read(); // stream is live
    const started = Date.now();
    await h.app.close();
    expect(Date.now() - started).toBeLessThan(3000);
    await reader.cancel().catch(() => {});
  });
});

describe("Hugging Face token setup", () => {
  it("counts an HF_TOKEN from the environment as configured", async () => {
    await h.login();
    expect((await h.api<Me>("GET", "/api/auth/me")).body.setup.hfToken).toBe(true);
  });

  it("requires a verified token before the Hub can be used, and keeps it across restarts", async () => {
    const home = await mkdtemp(join(tmpdir(), "lmsafe-setup-"));
    let s = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    try {
      await s.login();
      expect((await s.api<Me>("GET", "/api/auth/me")).body.setup.hfToken).toBe(false);

      const blocked = await s.api<{ code: string }>("GET", "/api/hub/models?q=model");
      expect(blocked.status).toBe(428);
      expect(blocked.body.code).toBe(HF_TOKEN_REQUIRED);
      expect((await s.api("POST", "/api/archives", { repoId: REPO })).status).toBe(428);
      expect((await s.api("GET", "/api/archives")).status).toBe(200); // local data stays reachable

      const bad = await s.api<{ error: string }>("PUT", "/api/settings/hf-token", {
        token: "hf_wrong",
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/rejected this token/);
      expect((await s.api<Me>("GET", "/api/auth/me")).body.setup.hfToken).toBe(false);

      const ok = await s.api<Settings>("PUT", "/api/settings/hf-token", { token: hub.token });
      expect(ok.status).toBe(200);
      expect(ok.body.hfToken).toMatchObject({ source: "ui", user: "tester" });
      expect((await s.api<Me>("GET", "/api/auth/me")).body.setup.hfToken).toBe(true);
      expect((await s.api("GET", "/api/hub/models?q=model")).status).toBe(200);

      await s.app.close();
      await s.ctx.close();
      s = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
      await s.login();
      expect((await s.api<Me>("GET", "/api/auth/me")).body.setup.hfToken).toBe(true);

      await s.api("PUT", "/api/settings/hf-token", { token: null });
      expect((await s.api<Me>("GET", "/api/auth/me")).body.setup.hfToken).toBe(false);
    } finally {
      await s.app.close().catch(() => {});
      await s.ctx.close().catch(() => {});
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("discover", () => {
  beforeEach(() => h.login());

  it("lists hub models and model details with the card", async () => {
    const page = await h.api<HubModelsPage>("GET", "/api/hub/models?q=model&sort=downloads");
    expect(page.body.models.map((m) => m.id)).toContain(REPO);
    const detail = await h.api<HubModelDetail>("GET", `/api/hub/model?repoId=${REPO}`);
    expect(detail.status).toBe(200);
    expect(detail.body.sha).toBe(SHA1);
    expect(detail.body.card?.startsWith("# Test model")).toBe(true); // front matter stripped
    expect(detail.body.files).toHaveLength(4);
  });

  it("estimates memory from dtype metadata and config.json, and per GGUF quant", async () => {
    const arch = {
      architectures: ["Qwen2ForCausalLM"],
      num_hidden_layers: 4,
      num_attention_heads: 8,
      num_key_value_heads: 2,
      hidden_size: 512,
      max_position_embeddings: 4096,
    };
    hub.setRepo("org/llm", {
      sha: SHA1,
      safetensors: { BF16: 1_000_000, F32: 1000 },
      files: {
        "config.json": Buffer.from(JSON.stringify(arch)),
        "model.safetensors": bytes(2048, 3),
      },
    });
    // A GGUF repo without a config: the architecture comes from the quantized base.
    hub.setRepo("org/llm-GGUF", {
      sha: SHA2,
      tags: ["gguf", "base_model:quantized:org/llm"],
      files: {
        "llm-Q4_K_M.gguf": bytes(1500, 4),
        "llm-Q8_0-00001-of-00002.gguf": bytes(1200, 5),
        "llm-Q8_0-00002-of-00002.gguf": bytes(1300, 6),
        "mmproj-llm-f16.gguf": bytes(1100, 7),
      },
    });
    // KV cache: 4 layers × 2 (K,V) × 2 KV heads × 64 head dim × 4096 tokens × 2 bytes
    const kv = 4 * 2 * 2 * 64 * 4096 * 2;

    const llm = (await h.api<HubModelDetail>("GET", "/api/hub/model?repoId=org/llm")).body;
    const llmWeights = 1_000_000 * 2 + 1000 * 4;
    expect(llm.memory.contextTokens).toBe(4096); // capped at max_position_embeddings
    expect(llm.memory.architecture).toEqual({
      source: "repo",
      repoId: "org/llm",
      maxContextTokens: 4096,
    });
    expect(llm.memory.model).toEqual({
      source: "safetensors",
      dtypes: ["BF16", "F32"],
      weightsBytes: llmWeights,
      overheadBytes: Math.round(llmWeights * 0.1),
      kvCacheBytes: kv,
      totalBytes: llmWeights + Math.round(llmWeights * 0.1) + kv,
    });
    expect(llm.memory.gguf).toEqual([]);

    const gguf = (await h.api<HubModelDetail>("GET", "/api/hub/model?repoId=org/llm-GGUF")).body;
    expect(gguf.memory.architecture?.source).toBe("base-model");
    expect(gguf.memory.model).toBeNull();
    expect(
      gguf.memory.gguf.map((v) => [v.quant, v.bytes, v.paths.length, v.estimate?.totalBytes]),
    ).toEqual([
      ["Q4_K_M", 1500, 1, 1500 + 150 + kv],
      ["Q8_0", 2500, 2, 2500 + 250 + kv],
      ["F16", 1100, 1, undefined],
    ]);
    expect(gguf.memory.gguf[2]?.projector).toBe(true);

    // The stock test repo's config has no layer counts: weights known, KV cache unknown.
    const plain = (await h.api<HubModelDetail>("GET", `/api/hub/model?repoId=${REPO}`)).body;
    expect(plain.memory.architecture).toBeNull();
    expect(plain.memory.model).toMatchObject({
      source: "files",
      weightsBytes: weights.length,
      kvCacheBytes: null,
      totalBytes: null,
    });
  });

  it("serves author avatars as cached https redirects", async () => {
    const ok = await h.api("GET", "/api/hub/avatar?author=org");
    expect(ok.status).toBe(302);
    expect(ok.headers.location).toBe("https://cdn-avatars.example/org.png");
    expect(String(ok.headers["cache-control"])).toContain("max-age=86400");
    expect((await h.api("GET", "/api/hub/avatar?author=nobody")).status).toBe(404);
    expect((await h.api("GET", "/api/hub/avatar?author=../etc")).status).toBe(400);
  });

  it("rejects unsafe repo ids", async () => {
    expect((await h.api("GET", "/api/hub/model?repoId=../../etc")).status).toBe(400);
  });
});

describe("vram setting", () => {
  beforeEach(() => h.login());

  it("stores, validates and clears the operator's GPU memory", async () => {
    expect((await h.api<Settings>("GET", "/api/settings")).body.vramBytes).toBeNull();
    const GiB = 1024 ** 3;
    const set = await h.api<Settings>("PUT", "/api/settings/vram", { vramBytes: 24 * GiB });
    expect(set.status).toBe(200);
    expect(set.body.vramBytes).toBe(24 * GiB);
    expect((await h.api<Settings>("GET", "/api/settings")).body.vramBytes).toBe(24 * GiB);
    for (const bad of [0, -1, 1.5, "24"]) {
      expect((await h.api("PUT", "/api/settings/vram", { vramBytes: bad })).status).toBe(400);
    }
    const cleared = await h.api<Settings>("PUT", "/api/settings/vram", { vramBytes: null });
    expect(cleared.body.vramBytes).toBeNull();
  });
});

describe("datasets", () => {
  beforeEach(() => h.login());

  it("lists hub datasets by facet and serves dataset details", async () => {
    const q = new URLSearchParams({ q: "corpus", task: "question-answering", modality: "text" });
    const page = await h.api<HubDatasetsPage>("GET", `/api/hub/datasets?${q}`);
    expect(page.status).toBe(200);
    expect(page.body.datasets).toHaveLength(1);
    expect(page.body.datasets[0]).toMatchObject({
      id: DATASET,
      author: "acme",
      tasks: ["question-answering"],
      modalities: ["text"],
      formats: ["parquet"],
      sizeCategory: "10K<n<100K", // the largest bucket tagged
      sizeBytes: shard.length + 42,
    });
    const none = await h.api<HubDatasetsPage>("GET", "/api/hub/datasets?modality=image");
    expect(none.body.datasets).toHaveLength(0);
    const models = await h.api<HubModelsPage>("GET", "/api/hub/models");
    expect(models.body.models.map((m) => m.id)).not.toContain(DATASET);

    const detail = await h.api<HubDatasetDetail>("GET", `/api/hub/dataset?repoId=${DATASET}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      id: DATASET,
      sha: SHA1,
      prettyName: "Test Corpus",
      license: "cc-by-4.0",
      totalBytes: shard.length + 42,
    });
    expect(detail.body.card).toBe("# Corpus\n");
    expect(detail.body.hubUrl).toBe(`${hub.hubUrl}/${DATASET}`);
    expect(detail.body.files.map((f) => f.path)).toContain("data/train-00000-of-00001.parquet");

    // Each detail route only serves its own kind.
    expect((await h.api("GET", `/api/hub/model?repoId=${DATASET}`)).status).toBe(400);
    expect((await h.api("GET", `/api/hub/dataset?repoId=${REPO}`)).status).toBe(400);
    expect((await h.api("GET", "/api/hub/dataset?repoId=datasets/../etc")).status).toBe(400);
  });

  it("archives a dataset beside a model with the same owner/name", async () => {
    hub.setRepo("acme/corpus", { sha: SHA2, files: { "config.json": config } });
    await archiveAndWait({ repoId: DATASET });
    await archiveAndWait({ repoId: "acme/corpus" });

    const root = join(h.home, "archives");
    const data = await readFile(
      join(root, "datasets", "acme", "corpus", "data", "train-00000-of-00001.parquet"),
    );
    expect(data.equals(shard)).toBe(true);
    expect((await readFile(join(root, "acme", "corpus", "config.json"))).equals(config)).toBe(true);
    expect(hub.authLeakedToCdn).toBe(false);

    const archives = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body
      .archives;
    expect(archives.find((a) => a.repoId === DATASET)).toMatchObject({
      complete: true,
      fullSnapshot: true,
      nFiles: 2,
      badFiles: [],
    });
    expect(archives.find((a) => a.repoId === "acme/corpus")).toMatchObject({ nFiles: 1 });

    // Update checks go through the dataset API too.
    hub.setRepo(DATASET, { ...hub.repos.get(DATASET)!, sha: SHA2 });
    const check = await h.api<UpdateCheck>("POST", "/api/archives/check", { repoId: DATASET });
    expect(check.body).toMatchObject({ localSha: SHA1, remoteSha: SHA2, updateAvailable: true });

    // A store re-scan finds the dataset one level deeper.
    const stores = (await h.api<{ stores: Array<Store> }>("GET", "/api/stores")).body.stores;
    const imported = await h.api<{ imported: number }>(
      "POST",
      `/api/stores/${stores[0]!.id}/import`,
    );
    expect(imported.body.imported).toBe(2);
  });
});

describe("archiving", () => {
  beforeEach(() => h.login());

  it("downloads, verifies and reports a full snapshot", async () => {
    await archiveAndWait();
    const archives = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body
      .archives;
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatchObject({
      repoId: REPO,
      complete: true,
      fullSnapshot: true,
      nFiles: 4,
      nDownloaded: 4,
      badFiles: [],
    });
    expect(archives[0]?.verifiedAt).not.toBeNull();
    expect((await readFile(join(modelDir(), "model.safetensors"))).equals(weights)).toBe(true);
    expect((await readFile(join(modelDir(), "sub/extra.bin"))).equals(extra)).toBe(true);
    expect(hub.authLeakedToCdn).toBe(false);
    const status = await h.api<ArchiveStatus>("GET", `/api/archives/status?repoId=${REPO}`);
    expect(status.body).toMatchObject({ archived: true, complete: true, job: null });
  });

  it("archives selected files and adds more later at the same commit", async () => {
    await archiveAndWait({ repoId: REPO, files: ["config.json"] });
    let files = (await h.api<FilesResponse>("GET", `/api/files?repoId=${REPO}`)).body.files;
    expect(files.filter((f) => f.downloaded).map((f) => f.path)).toEqual(["config.json"]);

    hub.setRepo(REPO, { ...hub.repos.get(REPO)!, sha: SHA2 }); // upstream moved on
    hub.repos.set(`${REPO}`, { ...hub.repos.get(REPO)! });
    // the fake serves both shas with the same files
    const add = await h.api<{ job: Job }>("POST", "/api/archives/files", {
      repoId: REPO,
      paths: ["sub/extra.bin"],
    });
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect(add.body.job.reason).toBe("add-files");
    await h.waitFor((jobs) =>
      jobs.filter((j) => j.type === "download").every((j) => j.status === "done"),
    );
    files = (await h.api<FilesResponse>("GET", `/api/files?repoId=${REPO}`)).body.files;
    expect(
      files
        .filter((f) => f.downloaded)
        .map((f) => f.path)
        .sort(),
    ).toEqual(["config.json", "sub/extra.bin"]);
  });

  it("deduplicates concurrent archive requests", async () => {
    hub.faults = { chunkDelayMs: 20 };
    const a = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    const b = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    expect(b.body.job.id).toBe(a.body.job.id);
    await h.api("POST", `/api/jobs/${a.body.job.id}/cancel`);
  });

  it("pauses and resumes a running download without refetching", async () => {
    hub.faults = { chunkDelayMs: 15 };
    const { body } = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    await h.waitFor((jobs) => (jobs.find((j) => j.id === body.job.id)?.doneBytes ?? 0) > 500_000);
    const paused = await h.api<{ job: Job }>("POST", `/api/jobs/${body.job.id}/pause`);
    expect(paused.status).toBe(200);
    const jobs = await h.waitFor(
      (js) => js.find((j) => j.id === body.job.id)?.status === "paused",
      3000,
    );
    const at = jobs.find((j) => j.id === body.job.id)!.doneBytes;
    await new Promise((r) => setTimeout(r, 200));
    expect(h.ctx.manager.find(body.job.id)?.doneBytes).toBe(at); // nothing moves while paused

    hub.faults = {};
    const sentBefore = hub.cdnBytesSent;
    expect((await h.api("POST", `/api/jobs/${body.job.id}/resume`)).status).toBe(200);
    await h.waitFor(settled(REPO, "verify"));
    expect((await readFile(join(modelDir(), "model.safetensors"))).equals(weights)).toBe(true);
    expect(hub.cdnBytesSent - sentBefore).toBeLessThan(weights.length + extra.length);
  });

  it("refuses to archive more than the store can hold", async () => {
    const big = Buffer.alloc(1); // the size reported by the hub is what matters
    hub.setRepo("org/huge", { sha: SHA1, files: { "w.bin": big } });
    const orig = hub.repos.get("org/huge")!;
    // Pretend the file is 1 PB by patching the listing.
    const spy = h.ctx.hub.repoInfo.bind(h.ctx.hub);
    h.ctx.hub.repoInfo = async (id, rev) => {
      const info = await spy(id, rev);
      return id === "org/huge"
        ? { ...info, files: info.files.map((f) => ({ ...f, size: 1e15 })) }
        : info;
    };
    const r = await h.api<{ code: string }>("POST", "/api/archives", { repoId: "org/huge" });
    expect(r.status).toBe(507);
    expect(r.body.code).toBe("insufficient_space");
    expect(orig).toBeDefined();
  });
});

describe("bandwidth", () => {
  beforeEach(() => h.login());
  const KB = 1024;

  it("defaults to unlimited, validates schedules and reports the window in force", async () => {
    const initial = await h.api<Bandwidth>("GET", "/api/bandwidth");
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({
      source: "none",
      schedule: { defaultLimit: "unlimited", windows: [] },
      effective: { limit: "unlimited", window: null, until: null },
    });
    expect(initial.body.timeZone).toBeTruthy();

    const bad = [
      { defaultLimit: 100, windows: [] }, // below 1 KB/s
      { defaultLimit: "fast", windows: [] },
      {
        defaultLimit: "unlimited",
        windows: [{ days: [1], start: "9:00", end: "17:00", limit: "paused" }],
      },
      {
        defaultLimit: "unlimited",
        windows: [{ days: [1, 1], start: "09:00", end: "17:00", limit: "paused" }],
      },
      {
        defaultLimit: "unlimited",
        windows: [{ days: [7], start: "09:00", end: "17:00", limit: "paused" }],
      },
    ];
    for (const schedule of bad) {
      const r = await h.api("PUT", "/api/bandwidth", { schedule });
      expect(r.status, JSON.stringify(schedule)).toBe(400);
    }
    expect((await h.api("PUT", "/api/bandwidth", { schedule: null }, { csrf: false })).status).toBe(
      403,
    );

    // Every day, all day: the window always applies, so the limit never changes.
    const allWeek = { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "00:00", limit: "paused" };
    const set = await h.api<Bandwidth>("PUT", "/api/bandwidth", {
      schedule: { defaultLimit: 5 * 1024 * KB, windows: [allWeek] },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body).toMatchObject({
      source: "ui",
      effective: { limit: "paused", window: 0, until: null },
    });
    expect(h.ctx.bandwidth.state().source).toBe("ui");

    const cleared = await h.api<Bandwidth>("PUT", "/api/bandwidth", { schedule: null });
    expect(cleared.body).toMatchObject({ source: "none", effective: { limit: "unlimited" } });
  });

  it("takes its default from LMSAFE_BANDWIDTH_LIMIT until a schedule is saved", async () => {
    await h.close();
    h = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      HF_TOKEN: hub.token,
      LMSAFE_BANDWIDTH_LIMIT: "2MB",
    });
    await h.login();
    const r = await h.api<Bandwidth>("GET", "/api/bandwidth");
    expect(r.body).toMatchObject({
      source: "env",
      schedule: { defaultLimit: 2 * 1024 * KB, windows: [] },
      effective: { limit: 2 * 1024 * KB },
    });
    expect(() =>
      loadConfig({ LMSAFE_PASSWORD: LOCAL_PASSWORD, LMSAFE_BANDWIDTH_LIMIT: "fast" }),
    ).toThrow(/LMSAFE_BANDWIDTH_LIMIT/);
  });

  it("caps a running download and lifts the cap without restarting it", async () => {
    const set = await h.api<Bandwidth>("PUT", "/api/bandwidth", {
      schedule: { defaultLimit: 256 * KB, windows: [] },
    });
    expect(set.status).toBe(200);
    const { body } = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    const jobId = body.job.id;
    await h.waitFor((jobs) => (jobs.find((j) => j.id === jobId)?.doneBytes ?? 0) > 0, 5000);
    const t0 = performance.now();
    const b0 = h.ctx.manager.find(jobId)!.doneBytes;
    await new Promise((r) => setTimeout(r, 1500));
    const job = h.ctx.manager.find(jobId)!;
    const rate = (job.doneBytes - b0) / ((performance.now() - t0) / 1000);
    expect(job.status).toBe("running");
    // 256 KB/s, plus burst and per-connection overdraft (4 connections × 64 KB buffers).
    expect(rate).toBeLessThan(256 * KB * 1.8);
    expect(job.doneBytes).toBeLessThan(weights.length / 2);

    const sentBefore = hub.cdnBytesSent;
    const lifted = await h.api<Bandwidth>("PUT", "/api/bandwidth", {
      schedule: { defaultLimit: "unlimited", windows: [] },
    });
    expect(lifted.body.effective.limit).toBe("unlimited");
    const start = performance.now();
    await h.waitFor((jobs) => jobs.find((j) => j.id === jobId)?.status === "done", 10_000);
    expect(performance.now() - start).toBeLessThan(5000);
    const done = h.ctx.manager.find(jobId)!;
    expect(done.retries).toBe(0); // same job, same connections: nothing restarted
    // Only what was still missing was fetched after the change.
    expect(hub.cdnBytesSent - sentBefore).toBeLessThan(weights.length + extra.length);
    await h.waitFor(settled(REPO, "verify"));
    expect((await readFile(join(modelDir(), "model.safetensors"))).equals(weights)).toBe(true);
  });

  it("caps an update's staged download too", async () => {
    await archiveAndWait();
    publishUpdate();
    await h.api("PUT", "/api/bandwidth", { schedule: { defaultLimit: 256 * KB, windows: [] } });
    const job = await startUpdate();
    await h.waitFor((jobs) => (jobs.find((j) => j.id === job.id)?.doneBytes ?? 0) > 0, 5000);
    const b0 = h.ctx.manager.find(job.id)!.doneBytes;
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, 1500));
    const staging = h.ctx.manager.find(job.id)!;
    const rate = (staging.doneBytes - b0) / ((performance.now() - t0) / 1000);
    expect(staging.status).toBe("running");
    // 256 KB/s, plus burst and per-connection overdraft (4 connections × 64 KB buffers).
    expect(rate).toBeLessThan(256 * KB * 1.8);
    expect(staging.doneBytes).toBeLessThan(weights2.length / 2);
    await expectOldCommit(); // still staging: the live archive is untouched

    await h.api("PUT", "/api/bandwidth", { schedule: null });
    await h.waitFor((jobs) => jobs.find((j) => j.id === job.id)?.status === "done", 10_000);
    expect(h.ctx.manager.find(job.id)?.retries).toBe(0);
    await expectNewCommit();
  });
});

describe("updates, integrity and file management", () => {
  beforeEach(() => h.login());

  it("detects an update, diffs it and applies only the changes", async () => {
    await archiveAndWait();
    const newConfig = Buffer.from('{"model_type":"test","v":2}');
    const added = bytes(5000, 9);
    hub.setRepo(REPO, {
      sha: SHA2,
      files: {
        "model.safetensors": weights, // unchanged
        "config.json": newConfig, // changed
        "README.md": card,
        "new.bin": added, // new
        // sub/extra.bin removed upstream
      },
    });
    const check = await h.api<{ updateAvailable: boolean }>("POST", "/api/archives/check", {
      repoId: REPO,
    });
    expect(check.body.updateAvailable).toBe(true);

    const diff = (await h.api<UpdateDiff>("GET", `/api/archives/diff?repoId=${REPO}`)).body;
    const by = Object.fromEntries(diff.files.map((f) => [f.path, f.status]));
    expect(by).toEqual({
      "model.safetensors": "unchanged",
      "config.json": "changed",
      "README.md": "unchanged",
      "new.bin": "new",
      "sub/extra.bin": "removed",
    });

    const sentBefore = hub.cdnBytesSent;
    const up = await h.api<{ job: Job }>("POST", "/api/archives/update", {
      repoId: REPO,
      mode: "all",
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    await h.waitFor(
      (jobs) =>
        jobs.filter((j) => j.repoId === REPO && j.type === "verify").length >= 2 &&
        jobs.every((j) => !["queued", "running"].includes(j.status)),
    );

    expect((await readFile(join(modelDir(), "config.json"))).equals(newConfig)).toBe(true);
    expect((await readFile(join(modelDir(), "new.bin"))).equals(added)).toBe(true);
    await expect(stat(join(modelDir(), "sub/extra.bin"))).rejects.toThrow();
    expect(hub.cdnBytesSent - sentBefore).toBeLessThan(weights.length); // weights not refetched
    const a = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives[0]!;
    expect(a).toMatchObject({ sha: SHA2, updateAvailable: false, complete: true, badFiles: [] });
  });

  it("leaves the archive untouched when an update is refused for space", async () => {
    // Regression: files removed upstream were deleted before the space check,
    // so a refused update left a complete archive missing files.
    await archiveAndWait();
    hub.setRepo(REPO, {
      sha: SHA2,
      files: { "model.safetensors": weights, "config.json": config, "README.md": card },
    });
    const spy = h.ctx.hub.repoInfo.bind(h.ctx.hub);
    h.ctx.hub.repoInfo = async (id, rev) => {
      const info = await spy(id, rev);
      return info.sha === SHA2
        ? {
            ...info,
            files: info.files.map((f) =>
              f.path === "model.safetensors" ? { ...f, size: 1e15, rhash: "f".repeat(64) } : f,
            ),
          }
        : info;
    };
    const r = await h.api<{ code: string }>("POST", "/api/archives/update", {
      repoId: REPO,
      mode: "all",
    });
    expect(r.status).toBe(507);
    expect(r.body.code).toBe("insufficient_space");
    expect((await readFile(join(modelDir(), "sub/extra.bin"))).equals(extra)).toBe(true);
    const a = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives[0]!;
    expect(a).toMatchObject({ sha: SHA1, complete: true, nFiles: 4, pendingUpdate: null });
  });

  it("keeps the old commit live, removed files included, until the update commits", async () => {
    await archiveAndWait();
    publishUpdate();
    hub.faults = { chunkDelayMs: 15 };
    const sent = hub.cdnBytesSent;
    const job = await startUpdate();
    await h.waitFor(() => hub.cdnBytesSent - sent > 500_000);

    await expectOldCommit();
    expect((await archiveRecord()).pendingUpdate).toMatchObject({
      sha: SHA2,
      state: "staging",
      nFiles: 2,
      totalBytes: weights2.length + config2.length,
      nRemoved: 1,
    });
    const status = (await h.api<ArchiveStatus>("GET", `/api/archives/status?repoId=${REPO}`)).body;
    expect(status).toMatchObject({ sha: SHA1, pendingUpdate: { sha: SHA2 } });

    hub.faults = {};
    await h.waitFor((jobs) => jobs.find((j) => j.id === job.id)?.status === "done");
    await expectNewCommit();
    await h.waitFor(
      (jobs) => jobs.filter((j) => j.repoId === REPO && j.type === "verify").length >= 2,
    );
    await h.waitFor(settled(REPO, "verify"));
    expect((await archiveRecord()).badFiles).toEqual([]);
  });

  it("commits an update where a directory becomes a file", async () => {
    await archiveAndWait();
    const sub = bytes(4000, 3);
    hub.setRepo(REPO, {
      sha: SHA2,
      files: { "model.safetensors": weights, "config.json": config, "README.md": card, sub },
    });
    const job = await startUpdate();
    const jobs = await h.waitFor((js) =>
      ["done", "error"].includes(js.find((j) => j.id === job.id)?.status ?? ""),
    );
    expect(jobs.find((j) => j.id === job.id)?.error ?? null).toBeNull();
    expect((await readFile(join(modelDir(), "sub"))).equals(sub)).toBe(true);
    expect(await archiveRecord()).toMatchObject({ sha: SHA2, complete: true, pendingUpdate: null });
  });

  it("refuses to commit over files it doesn't manage, before deleting anything", async () => {
    await archiveAndWait();
    await writeFile(join(modelDir(), "sub", "notes.txt"), "mine");
    hub.setRepo(REPO, {
      sha: SHA2,
      files: { "model.safetensors": weights, "config.json": config, "README.md": card, sub: extra },
    });
    const job = await startUpdate();
    const jobs = await h.waitFor((js) => js.find((j) => j.id === job.id)?.status === "error");
    expect(jobs.find((j) => j.id === job.id)?.error).toMatch(/sub\/notes\.txt/);
    expect((await readFile(join(modelDir(), "sub/extra.bin"))).equals(extra)).toBe(true);
    expect(JSON.parse(await readFile(planFile(), "utf8")).state).toBe("staging");
    expect(await archiveRecord()).toMatchObject({ sha: SHA1, complete: true });
  });

  it("rolls a cancelled update back to the old commit", async () => {
    await archiveAndWait();
    publishUpdate();
    hub.faults = { chunkDelayMs: 15 };
    const sent = hub.cdnBytesSent;
    const job = await startUpdate();
    await h.waitFor(() => hub.cdnBytesSent - sent > 500_000);

    const r = await h.api<{ job: Job }>("POST", `/api/jobs/${job.id}/cancel`);
    expect(r.body.job.status).toBe("cancelled");
    await expectOldCommit();
    expect(await exists(planFile())).toBe(false);
    expect(await exists(stagedDir())).toBe(false);
    expect(await exists(join(modelDir(), ".lmsafe", "parts", "model.safetensors.part"))).toBe(
      false,
    );
    expect((await archiveRecord()).pendingUpdate).toBeNull();
  });

  it("resumes a paused update without refetching what it staged", async () => {
    await archiveAndWait();
    publishUpdate();
    const sent = hub.cdnBytesSent;
    const job = await pauseUpdateMidway();
    await expectOldCommit();
    // Partial progress counts, not only files that are already complete.
    expect((await archiveRecord()).pendingUpdate?.stagedBytes).toBeGreaterThan(1_000_000);

    const resumedAt = hub.cdnBytesSent;
    expect((await h.api("POST", `/api/jobs/${job.id}/resume`)).status).toBe(200);
    await h.waitFor((jobs) => jobs.find((j) => j.id === job.id)?.status === "done");
    await expectNewCommit();
    expect(resumedAt - sent).toBeGreaterThan(1_000_000);
    expect(hub.cdnBytesSent - resumedAt).toBeLessThan(weights2.length - 900_000);
  });

  it("finishes a commit interrupted by a crash when the server restarts", async () => {
    await archiveAndWait();
    publishUpdate();
    let moves = 0;
    commitHooks.beforeMove = () => {
      if (++moves === 2) {
        throw new Error("simulated crash");
      }
    };
    try {
      const job = await startUpdate();
      await h.waitFor((jobs) => jobs.find((j) => j.id === job.id)?.status === "error");
    } finally {
      commitHooks.beforeMove = null;
    }
    // Half-swapped: the journal says "committing" and recovery must go forward.
    const plan = JSON.parse(await readFile(planFile(), "utf8"));
    expect(plan.state).toBe("committing");
    expect((await archiveRecord()).pendingUpdate).toMatchObject({ state: "committing" });

    const home = h.home;
    await h.app.close();
    await h.ctx.close();
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token, LMSAFE_HOME: home });
    await h.login();
    const start = Date.now();
    while ((await exists(planFile())) && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await expectNewCommit();
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token });
  });

  it("never commits a staged file that fails the Hub's hash, and can discard it", async () => {
    await archiveAndWait();
    publishUpdate();
    const spy = h.ctx.hub.repoInfo.bind(h.ctx.hub);
    h.ctx.hub.repoInfo = async (id, rev) => {
      const info = await spy(id, rev);
      return info.sha === SHA2
        ? {
            ...info,
            files: info.files.map((f) =>
              f.path === "config.json" ? { ...f, rhash: "0".repeat(40) } : f,
            ),
          }
        : info;
    };
    const job = await startUpdate();
    const jobs = await h.waitFor((js) => js.find((j) => j.id === job.id)?.status === "error");
    expect(jobs.find((j) => j.id === job.id)?.error).toMatch(/config\.json/);
    await expectOldCommit();
    expect((await archiveRecord()).pendingUpdate).toMatchObject({ sha: SHA2, state: "staging" });

    // The other staged file is kept for a retry; discarding drops everything.
    expect(await exists(join(stagedDir(), "model.safetensors"))).toBe(true);
    const d = await h.api<{ archive: Archive }>("DELETE", `/api/archives/update?repoId=${REPO}`);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.archive.pendingUpdate).toBeNull();
    expect(await exists(planFile())).toBe(false);
    expect(await exists(stagedDir())).toBe(false);
    await expectOldCommit();
  });

  it("refuses other changes while an update is staged", async () => {
    await archiveAndWait();
    publishUpdate();
    hub.faults = { chunkDelayMs: 15 };
    const job = await startUpdate();
    await h.api("POST", `/api/jobs/${job.id}/pause`);
    await h.waitFor((jobs) => jobs.find((j) => j.id === job.id)?.status === "paused", 3000);
    const r = await h.api<{ code: string }>("DELETE", "/api/archives/files", {
      repoId: REPO,
      paths: ["README.md"],
    });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("update_pending");
    expect(
      (await h.api("POST", "/api/archives/repair", { repoId: REPO, paths: ["README.md"] })).status,
    ).toBe(409);
    expect((await h.api("DELETE", `/api/archives/update?repoId=${REPO}`)).status).toBe(409);
    await h.api("POST", `/api/jobs/${job.id}/cancel`);
    await expectOldCommit();
  });

  it("finds corrupted files and repairs them", async () => {
    await archiveAndWait();
    const target = join(modelDir(), "model.safetensors");
    const corrupted = Buffer.from(weights);
    corrupted[1000] = (corrupted[1000]! + 1) % 256; // same size, different content
    await writeFile(target, corrupted);

    await h.api("POST", "/api/archives/verify", { repoId: REPO });
    await h.waitFor(
      (jobs) =>
        jobs.filter((j) => j.type === "verify").length >= 2 &&
        jobs.every((j) => !["queued", "running"].includes(j.status)),
    );
    let a = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives[0]!;
    expect(a.badFiles).toEqual(["model.safetensors"]);

    const r = await h.api<{ job: Job }>("POST", "/api/archives/repair", { repoId: REPO });
    expect(r.body.job.reason).toBe("repair");
    await h.waitFor(
      (jobs) =>
        jobs.filter((j) => j.type === "verify").length >= 3 &&
        jobs.every((j) => !["queued", "running"].includes(j.status)),
    );
    a = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives[0]!;
    expect(a.badFiles).toEqual([]);
    expect((await readFile(target)).equals(weights)).toBe(true);
  });

  it("removes individual files", async () => {
    await archiveAndWait();
    const r = await h.api<{ archive: Archive }>("DELETE", "/api/archives/files", {
      repoId: REPO,
      paths: ["sub/extra.bin"],
    });
    expect(r.status).toBe(200);
    expect(r.body.archive).toMatchObject({ nFiles: 3, complete: true, fullSnapshot: false });
    await expect(stat(join(modelDir(), "sub"))).rejects.toThrow(); // empty dir pruned
  });

  it("moves an archive to another store and deletes it", async () => {
    await archiveAndWait();
    const otherPath = await mkdtemp(join(tmpdir(), "lmsafe-store-"));
    try {
      const created = await h.api<{ store: Store }>("POST", "/api/stores", {
        name: "second",
        path: otherPath,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const overlap = await h.api("POST", "/api/stores", {
        name: "nested",
        path: join(otherPath, "x"),
      });
      expect(overlap.status).toBe(409);

      await h.api("POST", "/api/archives/move", { repoId: REPO, storeId: created.body.store.id });
      await h.waitFor(settled(REPO, "move"));
      const moved = join(otherPath, "org", "model", "model.safetensors");
      expect((await readFile(moved)).equals(weights)).toBe(true);
      await expect(stat(modelDir())).rejects.toThrow();
      const a = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body
        .archives[0]!;
      expect(a.storeName).toBe("second");

      expect((await h.api("DELETE", `/api/stores/${created.body.store.id}`)).status).toBe(409); // not empty
      expect((await h.api("DELETE", `/api/archives?repoId=${REPO}`)).status).toBe(200);
      await expect(stat(join(otherPath, "org"))).rejects.toThrow();
      expect((await h.api("DELETE", `/api/stores/${created.body.store.id}`)).status).toBe(200);
    } finally {
      await rm(otherPath, { recursive: true, force: true });
    }
  });
});

describe("persistence", () => {
  it("rebuilds the catalog from .lmsafe.json files on import", async () => {
    await h.login();
    await archiveAndWait();
    const home = h.home;
    await h.app.close(); // not h.close(): that would delete the temp home and its archives
    await h.ctx.close();
    await rm(join(home, "lmsafe.db"), { force: true });
    await rm(join(home, "lmsafe.db-wal"), { force: true });
    await rm(join(home, "lmsafe.db-shm"), { force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    await h.login();
    expect(
      (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives,
    ).toHaveLength(0);
    const stores = (await h.api<{ stores: Array<Store> }>("GET", "/api/stores")).body.stores;
    const imported = await h.api<{ imported: number }>(
      "POST",
      `/api/stores/${stores[0]!.id}/import`,
    );
    expect(imported.body.imported).toBe(1);
    const a = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body.archives[0]!;
    expect(a).toMatchObject({ repoId: REPO, complete: true, nFiles: 4 });
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl }); // for afterEach
  });

  it("imports a store with an update in progress at its committed commit", async () => {
    await h.login();
    await archiveAndWait();
    publishUpdate();
    await pauseUpdateMidway();

    const home = h.home;
    await h.app.close();
    await h.ctx.close();
    for (const f of ["lmsafe.db", "lmsafe.db-wal", "lmsafe.db-shm"]) {
      await rm(join(home, f), { force: true });
    }
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token, LMSAFE_HOME: home });
    await h.login();
    const stores = (await h.api<{ stores: Array<Store> }>("GET", "/api/stores")).body.stores;
    await h.api("POST", `/api/stores/${stores[0]!.id}/import`);
    await expectOldCommit();
    expect((await archiveRecord()).pendingUpdate).toMatchObject({ sha: SHA2, state: "staging" });

    // Updating again picks the staged work back up.
    const resumedAt = hub.cdnBytesSent;
    const again = await startUpdate();
    await h.waitFor((jobs) => jobs.find((j) => j.id === again.id)?.status === "done");
    await expectNewCommit();
    expect(hub.cdnBytesSent - resumedAt).toBeLessThan(weights2.length);
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl });
  });

  it("clears a pending update whose plan vanished while the server was down", async () => {
    // Like a crash right after a commit removed its journal, before the catalog caught up.
    await h.login();
    await archiveAndWait();
    publishUpdate();
    hub.faults = { chunkDelayMs: 15 };
    const again = await startUpdate();
    await h.api("POST", `/api/jobs/${again.id}/pause`);
    await h.waitFor((jobs) => jobs.find((j) => j.id === again.id)?.status === "paused", 3000);
    expect((await archiveRecord()).pendingUpdate).not.toBeNull();

    const home = h.home;
    await h.app.close();
    await h.ctx.close();
    await rm(planFile(), { force: true });
    hub.faults = {};
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token, LMSAFE_HOME: home });
    await h.login();
    await h.waitFor((jobs) =>
      jobs.some(
        (j) =>
          j.repoId === REPO &&
          j.type === "verify" &&
          j.status === "done" &&
          j.createdAt > again.createdAt,
      ),
    );
    expect(await archiveRecord()).toMatchObject({ sha: SHA1, complete: true, pendingUpdate: null });
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl });
  });

  it("re-queues a download interrupted by a restart and resumes it", async () => {
    await h.login();
    hub.faults = { chunkDelayMs: 15 };
    const { body } = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    await h.waitFor((jobs) => (jobs.find((j) => j.id === body.job.id)?.doneBytes ?? 0) > 300_000);
    const home = h.home;
    await h.ctx.manager.shutdown(); // like SIGTERM
    await h.app.close();
    h.ctx.db.close();
    hub.faults = {};
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl, LMSAFE_HOME: home });
    await h.waitFor((jobs) => jobs.find((j) => j.id === body.job.id)?.status === "done");
    expect(
      (await readFile(join(home, "archives/org/model/model.safetensors"))).equals(weights),
    ).toBe(true);
    await h.close();
    await rm(home, { recursive: true, force: true });
    h = await createHarness({ HF_ENDPOINT: hub.hubUrl });
  });
});

async function defaultStore(): Promise<Store> {
  return (await h.api<{ stores: Array<Store> }>("GET", "/api/stores")).body.stores[0]!;
}

async function seedFiles(baseDir: string, files: Record<string, Buffer | string>) {
  for (const [rel, data] of Object.entries(files)) {
    const full = join(baseDir, ...rel.split("/"));
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, data);
  }
}

describe("discover and adopt untracked folders", () => {
  it("discovers untracked models and datasets on rescan and filters out noise and tracked repos", async () => {
    await h.login();
    const store = await defaultStore();

    // Archive REPO in the default store so it is tracked
    await archiveAndWait({ repoId: REPO });

    // Create a second store with an untracked copy of REPO (already tracked in store 1),
    // plus a genuinely untracked model and dataset, noise, and empty directories.
    const secondPath = join(h.home, "second-store");
    const second = (
      await h.api<{ store: Store }>("POST", "/api/stores", { name: "second", path: secondPath })
    ).body.store;

    await seedFiles(join(secondPath, "org", "model"), { "config.json": config });
    await seedFiles(join(secondPath, "acme", "untracked-model"), {
      "config.json": config,
      "sub/extra.bin": extra,
      ".git/HEAD": "ref: refs/heads/main\n",
      ".cache/tmp": "ignored",
      "@eaDir/thumb": "ignored",
    });
    await seedFiles(join(secondPath, "datasets", "acme", "corpus"), {
      "data/train-00000-of-00001.parquet": shard,
      "README.md": "---\npretty_name: Test Corpus\n---\n# Corpus\n",
    });
    await mkdir(join(secondPath, "acme", "empty-dir"), { recursive: true });
    await seedFiles(join(secondPath, ".git", "acme", "hidden"), { "a.bin": "x" });
    await seedFiles(join(secondPath, "@eaDir", "acme", "noise"), { "a.bin": "x" });
    await seedFiles(join(secondPath, "#recycle", "acme", "trash"), { "a.bin": "x" });
    await seedFiles(join(secondPath, ".snapshot", "daily", "acme", "snap"), { "a.bin": "x" });

    const res = await h.api<StoreImportResult>("POST", `/api/stores/${second.id}/import`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      imported: 0,
      skipped: 0,
      untrackedTimedOut: false,
      untracked: [
        {
          repoId: "acme/untracked-model",
          fileCount: 2,
          sizeBytes: config.length + extra.length,
          truncated: false,
        },
        {
          repoId: DATASET,
          fileCount: 2,
          sizeBytes:
            shard.length + Buffer.byteLength("---\npretty_name: Test Corpus\n---\n# Corpus\n"),
          truncated: false,
        },
      ],
    });

    // Store 1 rescan finds no untracked folders (REPO is already archived there).
    const res1 = await h.api<StoreImportResult>("POST", `/api/stores/${store.id}/import`);
    expect(res1.status).toBe(200);
    expect(res1.body.untracked).toEqual([]);
  });

  it("allows rescan without an HF token while requiring auth, CSRF and an HF token for adopt", async () => {
    const noToken = await createHarness({ HF_ENDPOINT: hub.hubUrl });
    try {
      await noToken.login();
      const store = (await noToken.api<{ stores: Array<Store> }>("GET", "/api/stores")).body
        .stores[0]!;
      await seedFiles(join(store.path, "org", "model"), { "config.json": config });

      // Rescan stays local: 200 even with no HF token configured.
      const scan = await noToken.api<StoreImportResult>("POST", `/api/stores/${store.id}/import`);
      expect(scan.status).toBe(200);
      expect(scan.body.untracked).toEqual([
        { repoId: REPO, fileCount: 1, sizeBytes: config.length, truncated: false },
      ]);

      // Adopt requires CSRF (403), session auth (401), and HF token (428).
      expect(
        (
          await noToken.api(
            "POST",
            `/api/stores/${store.id}/adopt`,
            { repoIds: [REPO] },
            { csrf: false },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await noToken.api(
            "POST",
            `/api/stores/${store.id}/adopt`,
            { repoIds: [REPO] },
            { cookie: null },
          )
        ).status,
      ).toBe(401);
      const blocked = await noToken.api<{ code: string }>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [REPO],
      });
      expect(blocked.status).toBe(428);
      expect(blocked.body.code).toBe(HF_TOKEN_REQUIRED);
    } finally {
      await noToken.close();
    }
  });

  it("adopts a full model and a dataset without downloading any bytes from the CDN", async () => {
    await h.login();
    const store = await defaultStore();
    await seedFiles(join(store.path, "org", "model"), {
      "model.safetensors": weights,
      "config.json": config,
      "sub/extra.bin": extra,
      "README.md": card,
    });
    await seedFiles(join(store.path, "datasets", "acme", "corpus"), {
      "data/train-00000-of-00001.parquet": shard,
      "README.md": "---\npretty_name: Test Corpus\n---\n# Corpus\n",
    });

    const sentBefore = hub.cdnBytesSent;
    const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
      repoIds: [REPO, DATASET, REPO], // duplicate is deduplicated
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.adopted).toHaveLength(2);
    expect(res.body.adopted[0]).toMatchObject({
      repoId: REPO,
      matchedFiles: 4,
      totalRepoFiles: 4,
    });
    expect(res.body.adopted[1]).toMatchObject({
      repoId: DATASET,
      matchedFiles: 2,
      totalRepoFiles: 2,
    });

    await h.waitFor(settled(REPO, "verify"));
    await h.waitFor(settled(DATASET, "verify"));

    // Zero bytes transferred from CDN; zero download jobs created.
    expect(hub.cdnBytesSent - sentBefore).toBe(0);
    expect(h.ctx.manager.list("all").filter((j) => j.type === "download")).toEqual([]);

    const verifyJobs = h.ctx.manager.list("all").filter((j) => j.type === "verify");
    expect(verifyJobs.find((j) => j.id === res.body.adopted[0]!.verifyJobId)?.status).toBe("done");
    expect(verifyJobs.find((j) => j.id === res.body.adopted[1]!.verifyJobId)?.status).toBe("done");

    const modelMeta = JSON.parse(await readFile(join(modelDir(), ".lmsafe.json"), "utf8"));
    expect(modelMeta).toMatchObject({ repoId: REPO, sha: SHA1, fullSnapshot: true });

    const archives = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body
      .archives;
    expect(archives.find((a) => a.repoId === REPO)).toMatchObject({
      complete: true,
      fullSnapshot: true,
      nFiles: 4,
      nDownloaded: 4,
      badFiles: [],
    });
    expect(archives.find((a) => a.repoId === REPO)?.verifiedAt).not.toBeNull();
    expect(archives.find((a) => a.repoId === DATASET)).toMatchObject({
      complete: true,
      fullSnapshot: true,
      nFiles: 2,
      nDownloaded: 2,
      badFiles: [],
    });

    // Subsequent rescan no longer lists adopted folders as untracked.
    const rescan = await h.api<StoreImportResult>("POST", `/api/stores/${store.id}/import`);
    expect(rescan.body.untracked).toEqual([]);
  });

  it("matches Hub-tracked dotfiles such as .gitattributes when adopting a full snapshot", async () => {
    await h.login();
    const store = await defaultStore();
    const dotRepo = "acme/with-gitattributes";
    const gitattributes = Buffer.from("*.safetensors filter=lfs diff=lfs merge=lfs -text\n");
    hub.setRepo(dotRepo, {
      sha: SHA1,
      files: {
        ".gitattributes": gitattributes,
        "config.json": config,
      },
    });
    try {
      await seedFiles(join(store.path, "acme", "with-gitattributes"), {
        ".gitattributes": gitattributes,
        "config.json": config,
        ".git/HEAD": "ref: refs/heads/main\n",
      });

      const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [dotRepo],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.failed).toEqual([]);
      expect(res.body.adopted).toEqual([
        expect.objectContaining({ repoId: dotRepo, matchedFiles: 2, totalRepoFiles: 2 }),
      ]);

      await h.waitFor(settled(dotRepo, "verify"));
      const archives = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body
        .archives;
      expect(archives.find((a) => a.repoId === dotRepo)).toMatchObject({
        complete: true,
        fullSnapshot: true,
        nFiles: 2,
        nDownloaded: 2,
        badFiles: [],
      });
    } finally {
      hub.repos.delete(dotRepo);
    }
  });

  it("adopts a partial folder without deleting extra local files or downloading missing ones", async () => {
    await h.login();
    const store = await defaultStore();
    await seedFiles(join(store.path, "org", "model"), {
      "config.json": config,
      "local-notes.txt": "keep me untouched",
    });

    const sentBefore = hub.cdnBytesSent;
    const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
      repoIds: [REPO],
    });
    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.adopted).toEqual([
      expect.objectContaining({ repoId: REPO, matchedFiles: 1, totalRepoFiles: 4 }),
    ]);

    await h.waitFor(settled(REPO, "verify"));
    expect(hub.cdnBytesSent - sentBefore).toBe(0);
    expect(h.ctx.manager.list("all").filter((j) => j.type === "download")).toEqual([]);

    const meta = JSON.parse(await readFile(join(modelDir(), ".lmsafe.json"), "utf8"));
    expect(meta.fullSnapshot).toBe(false);
    expect(meta.files.map((f: { path: string }) => f.path)).toEqual(["config.json"]);
    expect(await readFile(join(modelDir(), "local-notes.txt"), "utf8")).toBe("keep me untouched");

    const archive = await archiveRecord();
    expect(archive).toMatchObject({
      complete: true,
      fullSnapshot: false,
      nFiles: 1,
      nDownloaded: 1,
      badFiles: [],
    });
  });

  it("surfaces corrupted files without auto-downloading or overwriting on adopt", async () => {
    await h.login();
    const store = await defaultStore();
    const corrupted = Buffer.from(weights);
    corrupted[0] = (corrupted[0]! + 1) & 0xff;
    await seedFiles(join(store.path, "org", "model"), {
      "model.safetensors": corrupted,
      "config.json": config,
    });

    const sentBefore = hub.cdnBytesSent;
    const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
      repoIds: [REPO],
    });
    expect(res.status).toBe(200);
    expect(res.body.adopted).toHaveLength(1);

    await h.waitFor(settled(REPO, "verify"));

    // Verify ran with auto = false: zero CDN bytes, no download job, file untouched on disk.
    expect(hub.cdnBytesSent - sentBefore).toBe(0);
    expect(h.ctx.manager.list("all").filter((j) => j.type === "download")).toEqual([]);
    expect((await readFile(join(modelDir(), "model.safetensors"))).equals(corrupted)).toBe(true);

    const verifyJob = h.ctx.manager.find(res.body.adopted[0]!.verifyJobId);
    expect(verifyJob?.status).toBe("error");
    expect((await archiveRecord()).badFiles).toEqual(["model.safetensors"]);
  });

  it("handles mixed batches with partial success and clear per-folder errors", async () => {
    await h.login();
    const store = await defaultStore();

    // Already archived dataset
    await archiveAndWait({ repoId: DATASET });

    // Valid untracked model
    await seedFiles(join(store.path, "org", "model"), { "config.json": config });

    // Folder whose repo does not exist on the Hub (404)
    await seedFiles(join(store.path, "ghost", "missing"), { "weights.bin": "nope" });

    // Folder matching a real Hub repo, but none of its files exist in that repo
    hub.setRepo("acme/no-match", {
      sha: SHA1,
      files: { "real.safetensors": extra },
    });
    await seedFiles(join(store.path, "acme", "no-match"), { "unrelated.txt": "hello" });

    // Folder whose Hub repo was renamed (canonical id mismatch)
    hub.setRepo("old-org/renamed", {
      sha: SHA1,
      canonicalId: "new-org/renamed",
      files: { "config.json": config },
    });
    await seedFiles(join(store.path, "old-org", "renamed"), { "config.json": config });

    try {
      const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [REPO, "ghost/missing", "acme/no-match", DATASET, "old-org/renamed"],
      });
      expect(res.status).toBe(200);
      expect(res.body.adopted).toEqual([
        expect.objectContaining({ repoId: REPO, matchedFiles: 1, totalRepoFiles: 4 }),
      ]);
      expect(res.body.failed).toEqual([
        { repoId: "ghost/missing", error: expect.stringMatching(/not found/i) },
        {
          repoId: "acme/no-match",
          error: "No files in acme/no-match match acme/no-match on the Hub",
        },
        { repoId: DATASET, error: expect.stringMatching(/already archived/i) },
        { repoId: "old-org/renamed", error: expect.stringContaining("new-org/renamed") },
      ]);

      // Failed folders must never get a .lmsafe.json written to disk.
      expect(await exists(join(store.path, "ghost", "missing", ".lmsafe.json"))).toBe(false);
      expect(await exists(join(store.path, "acme", "no-match", ".lmsafe.json"))).toBe(false);
      expect(await exists(join(store.path, "old-org", "renamed", ".lmsafe.json"))).toBe(false);

      await h.waitFor(settled(REPO, "verify"));
    } finally {
      hub.repos.delete("acme/no-match");
      hub.repos.delete("old-org/renamed");
    }
  });

  it("rejects path traversal, unsafe repo ids and symlinks escaping the store", async () => {
    await h.login();
    const store = await defaultStore();

    for (const badId of ["../../etc", "datasets/../etc", ".hidden/model", "a/b/c"]) {
      const res = await h.api("POST", `/api/stores/${store.id}/adopt`, { repoIds: [badId] });
      expect(res.status).toBe(400);
    }

    // Symlink inside the store pointing outside the store is rejected cleanly.
    const outside = await mkdtemp(join(tmpdir(), "lmsafe-outside-"));
    try {
      await writeFile(join(outside, "config.json"), config);
      await mkdir(join(store.path, "org"), { recursive: true });
      await symlink(outside, join(store.path, "org", "model"));

      const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [REPO],
      });
      expect(res.status).toBe(200);
      expect(res.body.adopted).toEqual([]);
      expect(res.body.failed).toEqual([
        { repoId: REPO, error: expect.stringMatching(/escapes store/i) },
      ]);
      expect(await exists(join(outside, ".lmsafe.json"))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("checks file sizes on adopt, reports size mismatches, and refuses symlinked files and stale metadata", async () => {
    await h.login();
    const store = await defaultStore();

    // 1. Folder with one size-matching file and one truncated file:
    // adopts only the matching file, reports the mismatch, and never overwrites the truncated file.
    const truncated = weights.subarray(0, 128);
    await seedFiles(join(store.path, "org", "model"), {
      "config.json": config,
      "model.safetensors": truncated,
    });
    const partial = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
      repoIds: [REPO],
    });
    expect(partial.status).toBe(200);
    expect(partial.body.failed).toEqual([]);
    expect(partial.body.adopted).toEqual([
      expect.objectContaining({
        repoId: REPO,
        matchedFiles: 1,
        totalRepoFiles: 4,
        sizeMismatches: ["model.safetensors"],
      }),
    ]);
    await h.waitFor(settled(REPO, "verify"));
    expect((await archiveRecord()).complete).toBe(true);
    expect((await archiveRecord()).badFiles).toEqual([]);
    expect((await readFile(join(modelDir(), "model.safetensors"))).equals(truncated)).toBe(true);

    // 2. Folder where every matching path has the wrong size fails clearly and writes no metadata.
    const mismatchRepo = "acme/all-truncated";
    hub.setRepo(mismatchRepo, { sha: SHA1, files: { "model.safetensors": weights } });
    await seedFiles(join(store.path, "acme", "all-truncated"), {
      "model.safetensors": truncated,
    });

    // 3. Folder containing a symlinked Hub file (e.g. huggingface-cli cache symlink) is refused.
    const symlinkRepo = "acme/with-symlink";
    hub.setRepo(symlinkRepo, {
      sha: SHA1,
      files: { "config.json": config, "model.safetensors": weights },
    });
    const blobCache = await mkdtemp(join(tmpdir(), "lmsafe-hf-cache-"));
    await writeFile(join(blobCache, "blob-weights"), weights);
    await seedFiles(join(store.path, "acme", "with-symlink"), { "config.json": config });
    await symlink(
      join(blobCache, "blob-weights"),
      join(store.path, "acme", "with-symlink", "model.safetensors"),
    );

    // 4. Folder with a stale .lmsafe.json naming a different repo tells the user to remove it.
    const staleRepo = "acme/stale-meta";
    hub.setRepo(staleRepo, { sha: SHA1, files: { "config.json": config } });
    await seedFiles(join(store.path, "acme", "stale-meta"), {
      "config.json": config,
      ".lmsafe.json": JSON.stringify({
        version: 1,
        repoId: "other/repo",
        revision: "main",
        sha: SHA1,
        archivedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        fullSnapshot: true,
        pipelineTag: null,
        libraryName: null,
        files: [],
        refetch: [],
      }),
    });

    try {
      const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [mismatchRepo, symlinkRepo, staleRepo],
      });
      expect(res.status).toBe(200);
      expect(res.body.adopted).toEqual([]);
      expect(res.body.failed).toEqual([
        {
          repoId: mismatchRepo,
          error: expect.stringMatching(/size mismatch.*model\.safetensors/i),
        },
        {
          repoId: symlinkRepo,
          error: expect.stringMatching(/symlinked file.*model\.safetensors/i),
        },
        {
          repoId: staleRepo,
          error: expect.stringMatching(/stale \.lmsafe\.json.*other\/repo.*remove/i),
        },
      ]);
      expect(await exists(join(store.path, "acme", "all-truncated", ".lmsafe.json"))).toBe(false);
      expect(await exists(join(store.path, "acme", "with-symlink", ".lmsafe.json"))).toBe(false);
    } finally {
      hub.repos.delete(mismatchRepo);
      hub.repos.delete(symlinkRepo);
      hub.repos.delete(staleRepo);
      await rm(blobCache, { recursive: true, force: true });
    }
  });

  it("still imports tracked archives and invalidates events when the untracked scan times out", async () => {
    await h.login();
    // Archive REPO into a second store, then remove its DB row so rescan has a tracked archive to import.
    const secondPath = join(h.home, "slow-store");
    const second = (
      await h.api<{ store: Store }>("POST", "/api/stores", { name: "slow", path: secondPath })
    ).body.store;
    await archiveAndWait({ repoId: REPO, storeId: second.id });
    h.ctx.db.prepare("delete from archives where repo_id = ?").run(REPO);
    await seedFiles(join(secondPath, "acme", "untracked"), { "config.json": config });

    const invalidated: Array<Array<string>> = [];
    const onInvalidate = (keys: Array<string>) => invalidated.push(keys);
    h.ctx.events.on("invalidate", onInvalidate);

    let receivedSignal: AbortSignal | undefined;
    importHooks.untrackedTimeoutMs = 20;
    importHooks.scanUntracked = (_path, opts) => {
      receivedSignal = opts?.signal;
      return new Promise(() => {}); // hangs until withTimeout fires
    };

    try {
      const res = await h.api<StoreImportResult>("POST", `/api/stores/${second.id}/import`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        imported: 1,
        skipped: 0,
        untracked: [],
        untrackedTimedOut: true,
      });
      expect(receivedSignal?.aborted).toBe(true);
      await h.waitFor(() =>
        invalidated.some((keys) => keys.includes("archives") && keys.includes("stores")),
      );

      const archives = (await h.api<{ archives: Array<Archive> }>("GET", "/api/archives")).body
        .archives;
      expect(archives.map((a) => a.repoId)).toContain(REPO);
    } finally {
      importHooks.scanUntracked = null;
      importHooks.untrackedTimeoutMs = null;
      h.ctx.events.off("invalidate", onInvalidate);
    }
  });

  it("refuses same-store, store-root, and dangling symlinks, checks Hub before walking, propagates I/O errors, and uses per-op stall timeouts", async () => {
    await h.login();
    const store = await defaultStore();

    // 1. Symlinked repo dir, owner dir, store-root target, and dangling symlink all report as symlinks.
    const realTarget = join(store.path, "real-owner", "real-model");
    await seedFiles(realTarget, { "config.json": config });
    await mkdir(join(store.path, "org"), { recursive: true });
    await symlink(realTarget, join(store.path, "org", "model"));
    await symlink(join(store.path, "real-owner"), join(store.path, "link-owner"));
    await mkdir(join(store.path, "acme"), { recursive: true });
    await symlink(store.path, join(store.path, "acme", "root-link"));
    await symlink(join(h.home, "does-not-exist"), join(store.path, "acme", "broken-link"));
    hub.setRepo("link-owner/real-model", { sha: SHA1, files: { "config.json": config } });
    hub.setRepo("acme/root-link", { sha: SHA1, files: { "config.json": config } });
    hub.setRepo("acme/broken-link", { sha: SHA1, files: { "config.json": config } });

    // 2. Folder absent on the Hub should fail before scanAdoptDir ever walks it.
    await seedFiles(join(store.path, "ghost", "unrelated"), { "huge.bin": "nope" });

    // 3. Slow-but-healthy multi-directory folder whose total walk exceeds adoptOpTimeoutMs
    // still adopts as long as each individual readdir completes within the stall timeout.
    const steadyRepo = "acme/steady-adopt";
    hub.setRepo(steadyRepo, {
      sha: SHA1,
      files: {
        "config.json": config,
        "a/b/c/extra.bin": extra,
      },
    });
    await seedFiles(join(store.path, "acme", "steady-adopt"), {
      "config.json": config,
      "a/b/c/extra.bin": extra,
    });

    // 4. Stalled readdir hits per-op timeout and short-circuits remaining repos in the batch.
    const slowRepo = "acme/stalled-adopt";
    const afterStallRepo = "acme/after-stall";
    hub.setRepo(slowRepo, { sha: SHA1, files: { "config.json": config } });
    hub.setRepo(afterStallRepo, { sha: SHA1, files: { "config.json": config } });
    await seedFiles(join(store.path, "acme", "stalled-adopt"), { "config.json": config });
    await seedFiles(join(store.path, "acme", "after-stall"), { "config.json": config });

    // 5. Stalled lstat and non-ENOENT EIO errors during scanAdoptDir fail instead of writing partial metadata.
    const stalledStatRepo = "acme/stalled-lstat";
    const ioErrorRepo = "acme/io-error";
    hub.setRepo(stalledStatRepo, { sha: SHA1, files: { "config.json": config } });
    hub.setRepo(ioErrorRepo, {
      sha: SHA1,
      files: { "config.json": config, "sub/extra.bin": extra },
    });
    await seedFiles(join(store.path, "acme", "stalled-lstat"), { "config.json": config });
    await seedFiles(join(store.path, "acme", "io-error"), {
      "config.json": config,
      "sub/extra.bin": extra,
    });

    const walkedDirs: Array<string> = [];
    importHooks.adoptOpTimeoutMs = 250;
    importHooks.adoptReaddir = async (dir) => {
      walkedDirs.push(dir);
      if (dir.endsWith("stalled-adopt")) {
        return new Promise(() => {}); // simulates hung NFS mount
      }
      if (dir.includes("steady-adopt")) {
        await new Promise((r) => setTimeout(r, 80)); // 4 nested dirs * 80ms = 320ms > 250ms op timeout
      }
      return readdir(dir, { withFileTypes: true });
    };

    try {
      const res = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [
          REPO,
          "link-owner/real-model",
          "acme/root-link",
          "acme/broken-link",
          "ghost/unrelated",
          steadyRepo,
          slowRepo,
          afterStallRepo,
        ],
      });
      expect(res.status).toBe(200);
      expect(res.body.adopted).toEqual([
        expect.objectContaining({ repoId: steadyRepo, matchedFiles: 2, totalRepoFiles: 2 }),
      ]);
      expect(res.body.failed).toEqual([
        { repoId: REPO, error: expect.stringMatching(/is a symlink/i) },
        { repoId: "link-owner/real-model", error: expect.stringMatching(/is a symlink/i) },
        { repoId: "acme/root-link", error: expect.stringMatching(/is a symlink/i) },
        { repoId: "acme/broken-link", error: expect.stringMatching(/is a symlink/i) },
        { repoId: "ghost/unrelated", error: expect.stringMatching(/not found/i) },
        { repoId: slowRepo, error: expect.stringMatching(/timed out scanning folder/i) },
        { repoId: afterStallRepo, error: expect.stringMatching(/timed out scanning folder/i) },
      ]);

      // Neither symlink target got metadata, and ghost/after-stall were never walked.
      expect(await exists(join(realTarget, ".lmsafe.json"))).toBe(false);
      expect(walkedDirs.some((d) => d.includes("ghost"))).toBe(false);
      expect(walkedDirs.some((d) => d.includes("after-stall"))).toBe(false);
      await h.waitFor(settled(steadyRepo, "verify"));

      // Stalled lstat times out cleanly.
      importHooks.adoptReaddir = null;
      importHooks.adoptOpTimeoutMs = 40;
      importHooks.adoptLstat = () => new Promise(() => {});
      const statRes = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [stalledStatRepo],
      });
      expect(statRes.status).toBe(200);
      expect(statRes.body.adopted).toEqual([]);
      expect(statRes.body.failed).toEqual([
        { repoId: stalledStatRepo, error: expect.stringMatching(/timed out scanning folder/i) },
      ]);

      // Non-ENOENT filesystem error (EIO) in a subdir fails adoption rather than writing partial metadata.
      importHooks.adoptLstat = null;
      importHooks.adoptOpTimeoutMs = null;
      importHooks.adoptReaddir = async (dir) => {
        if (dir.endsWith(join("io-error", "sub"))) {
          throw Object.assign(new Error("EIO: input/output error"), { code: "EIO", path: dir });
        }
        return readdir(dir, { withFileTypes: true });
      };
      const ioRes = await h.api<AdoptResult>("POST", `/api/stores/${store.id}/adopt`, {
        repoIds: [ioErrorRepo],
      });
      expect(ioRes.status).toBe(200);
      expect(ioRes.body.adopted).toEqual([]);
      expect(ioRes.body.failed).toEqual([
        { repoId: ioErrorRepo, error: expect.stringMatching(/i\/o error|EIO/i) },
      ]);
      expect(await exists(join(store.path, "acme", "io-error", ".lmsafe.json"))).toBe(false);
    } finally {
      importHooks.adoptOpTimeoutMs = null;
      importHooks.adoptReaddir = null;
      importHooks.adoptLstat = null;
      hub.repos.delete("link-owner/real-model");
      hub.repos.delete("acme/root-link");
      hub.repos.delete("acme/broken-link");
      hub.repos.delete(steadyRepo);
      hub.repos.delete(slowRepo);
      hub.repos.delete(afterStallRepo);
      hub.repos.delete(stalledStatRepo);
      hub.repos.delete(ioErrorRepo);
    }
  });
});

describe("OIDC", () => {
  const idp = new FakeOidc();
  let oh: Harness;
  beforeAll(async () => {
    await idp.start();
  });
  afterAll(async () => {
    await idp.stop();
  });
  beforeEach(async () => {
    oh = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_PASSWORD: "",
      LMSAFE_PUBLIC_URL: "http://lmsafe.test",
      LMSAFE_OIDC_ISSUER: idp.issuer,
      LMSAFE_OIDC_CLIENT_ID: idp.clientId,
      LMSAFE_OIDC_CLIENT_SECRET: idp.clientSecret,
      LMSAFE_OIDC_ALLOWED_GROUPS: "admins",
    });
  });
  afterEach(async () => {
    await oh.close();
  });

  it("retires a first-run password, and its sessions, once OIDC is configured", async () => {
    const home = await mkdtemp(join(tmpdir(), "lmsafe-sso-"));
    const plain = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_PASSWORD: "",
      LMSAFE_HOME: home,
    });
    expect(
      (await plain.api("POST", "/api/auth/setup", { password: "before-single-sign-on" })).status,
    ).toBe(200);
    const oldCookie = plain.cookie;
    await plain.close();

    const sso = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_PASSWORD: "",
      LMSAFE_HOME: home,
      LMSAFE_PUBLIC_URL: "http://lmsafe.test",
      LMSAFE_OIDC_ISSUER: idp.issuer,
      LMSAFE_OIDC_CLIENT_ID: idp.clientId,
      LMSAFE_OIDC_CLIENT_SECRET: idp.clientSecret,
    });
    try {
      const me = await sso.api<Me>("GET", "/api/auth/me", undefined, { cookie: oldCookie });
      expect(me.body).toMatchObject({
        authenticated: false,
        auth: { oidc: true, password: false, passwordSetup: false },
      });
      expect((await sso.api("GET", "/api/archives", undefined, { cookie: oldCookie })).status).toBe(
        401,
      );
      const login = await sso.api("POST", "/api/auth/login", { password: "before-single-sign-on" });
      expect(login.status).toBe(404);
    } finally {
      await sso.close();
    }

    // Later, an emergency LMSAFE_PASSWORD beside OIDC: the retired cookie still doesn't come back.
    const both = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_PASSWORD: "emergency-env-password",
      LMSAFE_HOME: home,
      LMSAFE_PUBLIC_URL: "http://lmsafe.test",
      LMSAFE_OIDC_ISSUER: idp.issuer,
      LMSAFE_OIDC_CLIENT_ID: idp.clientId,
      LMSAFE_OIDC_CLIENT_SECRET: idp.clientSecret,
    });
    try {
      const archives = await both.api("GET", "/api/archives", undefined, { cookie: oldCookie });
      expect(archives.status).toBe(401);
      const login = async (password: string) =>
        (await both.api("POST", "/api/auth/login", { password })).status;
      expect(await login("before-single-sign-on")).toBe(401);
      expect(await login("emergency-env-password")).toBe(200);
    } finally {
      await both.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  async function signIn(returnTo = "/archives") {
    const start = await oh.api(
      "GET",
      `/api/auth/oidc/login?returnTo=${encodeURIComponent(returnTo)}`,
    );
    expect(start.status).toBe(302);
    const authorize = String(start.headers.location);
    expect(authorize.startsWith(`${idp.issuer}/authorize`)).toBe(true);
    const res = await fetch(authorize, { redirect: "manual" });
    const callback = new URL(String(res.headers.get("location")));
    expect(callback.origin).toBe("http://lmsafe.test");
    return oh.api("GET", callback.pathname + callback.search);
  }

  it("signs in through the provider with PKCE and returns to the page", async () => {
    const me0 = await oh.api<Me>("GET", "/api/auth/me");
    // OIDC alone is a sign-in method: no password, and no first-run password setup either.
    expect(me0.body.auth).toMatchObject({ oidc: true, password: false, passwordSetup: false });
    expect((await oh.api("POST", "/api/auth/login", { password: "x" })).status).toBe(404);

    const done = await signIn("/archives");
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe("/archives");
    const me = await oh.api<Me>("GET", "/api/auth/me");
    expect(me.body.user).toMatchObject({ id: "u-1", name: "Ada Lovelace", method: "oidc" });

    const out = await oh.api<{ logoutUrl: string }>("POST", "/api/auth/logout");
    expect(out.body.logoutUrl).toContain(`${idp.issuer}/logout`);
    expect(out.body.logoutUrl).toContain("id_token_hint=");
  });

  it("ends OIDC sessions once OIDC is no longer configured", async () => {
    expect((await signIn()).status).toBe(302);
    const ssoCookie = oh.cookie;
    const home = oh.home;
    await oh.app.close(); // keep the home: oh.close() would delete it
    await oh.ctx.close();
    const plain = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_PASSWORD: "now-a-password-only",
      LMSAFE_HOME: home,
    });
    try {
      const archives = await plain.api("GET", "/api/archives", undefined, { cookie: ssoCookie });
      expect(archives.status).toBe(401);
      const left = plain.ctx.db
        .prepare("select count(*) as n from sessions where method = 'oidc'")
        .get();
      expect(left).toEqual({ n: 0 });
    } finally {
      await plain.close();
      await rm(home, { recursive: true, force: true });
    }
    oh = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      LMSAFE_PASSWORD: "",
      LMSAFE_PUBLIC_URL: "http://lmsafe.test",
      LMSAFE_OIDC_ISSUER: idp.issuer,
      LMSAFE_OIDC_CLIENT_ID: idp.clientId,
      LMSAFE_OIDC_CLIENT_SECRET: idp.clientSecret,
    }); // for afterEach
  });

  it("rejects users outside the allowed groups", async () => {
    idp.user = { sub: "u-2", name: "Mallory", groups: ["guests"] };
    const done = await signIn();
    expect(done.status).toBe(302);
    expect(String(done.headers.location)).toMatch(/^\/login\?error=/);
    expect((await oh.api<Me>("GET", "/api/auth/me")).body.authenticated).toBe(false);
    idp.user = { sub: "u-1", name: "Ada Lovelace", email: "ada@example.com", groups: ["admins"] };
  });

  it("refuses open redirects and replayed state", async () => {
    const done = await signIn("//evil.example/steal");
    expect(done.headers.location).toBe("/");
    const replay = await oh.api("GET", "/api/auth/oidc/callback?code=x&state=bogus");
    expect(String(replay.headers.location)).toMatch(/^\/login\?error=/);
  });
});
