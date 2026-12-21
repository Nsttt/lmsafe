import { rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type {
  Job,
  NotificationPayload,
  NotificationSettings,
  NotificationSettingsRequest,
} from "@lmsafe/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scheduledUpdateCheck } from "../src/context.ts";
import type { Log } from "../src/events.ts";
import { NotificationService } from "../src/services/notifications.ts";
import { bytes, FakeHub } from "./fake-hub.ts";
import { createHarness, type Harness, settled } from "./harness.ts";

/** A tiny webhook receiver: records every request; can answer with an error or never answer. */
class Receiver {
  requests: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }> = [];
  mode: "ok" | "hang" | "redirect" | "huge" | number = "ok";
  #server!: Server;
  #hanging = new Set<ServerResponse>();
  url = "";

  async start() {
    this.#server = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        this.requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (this.mode === "hang") {
          this.#hanging.add(res);
          return;
        }
        if (this.mode === "huge") {
          // An endless error body: LMSafe must read a little and hang up.
          res.writeHead(500, { "content-type": "text/plain" });
          const chunk = Buffer.alloc(64 * 1024, "x");
          const pump = () => {
            while (!res.destroyed && res.write(chunk)) {
              // Keep writing until the socket pushes back.
            }
            if (!res.destroyed) {
              res.once("drain", pump);
            }
          };
          pump();
          return;
        }
        if (this.mode === "redirect") {
          res.writeHead(307, { location: `${this.url}/elsewhere` }).end();
          return;
        }
        const status = this.mode === "ok" ? 200 : this.mode;
        res
          // Errors echo what was sent, in the reason phrase and the body.
          .writeHead(status, status === 200 ? "OK" : `Nope ${req.headers.authorization ?? ""}`, {
            "content-type": "text/plain",
          })
          .end(status === 200 ? "ok" : `nope: ${req.url} ${req.headers.authorization ?? ""}`);
      });
    });
    await new Promise<void>((r) => this.#server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** Webhook payloads received so far (webhook transport only). */
  payloads(): Array<NotificationPayload> {
    return this.requests.map((r) => JSON.parse(r.body) as NotificationPayload);
  }

  reset() {
    this.requests = [];
    this.mode = "ok";
    for (const res of this.#hanging) {
      res.destroy();
    }
    this.#hanging.clear();
  }

  async stop() {
    this.reset();
    this.#server.closeAllConnections();
    await new Promise((r) => this.#server.close(r));
  }
}

const hub = new FakeHub();
const receiver = new Receiver();
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const REPO = "org/model";
const weights = bytes(3 * 1024 * 1024 + 17, 11);

function resetRepo() {
  hub.setRepo(REPO, {
    sha: SHA1,
    files: {
      "model.safetensors": weights,
      "config.json": Buffer.from('{"model_type":"test"}'),
    },
  });
}

let h: Harness;

/** PUT notification settings as given, valid or not. */
const putSettings = (body: unknown) =>
  h.api<{ error: string }>("PUT", "/api/settings/notifications", body);

beforeAll(async () => {
  await hub.start();
  await receiver.start();
});
afterAll(async () => {
  await receiver.stop();
  await hub.stop();
});
beforeEach(async () => {
  hub.faults = {};
  receiver.reset();
  resetRepo();
  h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token });
  await h.login();
});
afterEach(async () => {
  receiver.reset(); // let hanging deliveries end before the server closes
  await h.close();
});

async function configure(patch: Partial<NotificationSettingsRequest> = {}) {
  const body: NotificationSettingsRequest = {
    enabled: true,
    transport: "webhook",
    url: `${receiver.url}/hook/secret-path-token`,
    headers: [{ name: "Authorization", value: "Bearer receiver-secret-123" }],
    events: ["updates_available", "download_finished", "job_failed", "verification_failed"],
    ...patch,
  };
  const r = await h.api<NotificationSettings>("PUT", "/api/settings/notifications", body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

async function archiveAndWait() {
  const r = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await h.waitFor(settled(REPO, "download"));
  await h.waitFor(settled(REPO, "verify"));
  return r.body.job;
}

/** Every request so far never carried the Hub token anywhere. */
function expectNoHubToken() {
  for (const r of receiver.requests) {
    expect(r.body).not.toContain(hub.token);
    expect(JSON.stringify(r.headers)).not.toContain(hub.token);
  }
}

describe("notification settings", () => {
  it("are off by default and masked when read back", async () => {
    const initial = await h.api<NotificationSettings>("GET", "/api/settings/notifications");
    expect(initial.body).toEqual({
      enabled: false,
      transport: "webhook",
      url: null,
      headers: [],
      events: ["updates_available", "download_finished", "job_failed", "verification_failed"],
    });

    const saved = await configure();
    expect(saved.url).toBe(`${receiver.url}/…oken`);
    expect(saved.headers).toEqual([{ name: "Authorization", preview: "Bea…-123" }]);
    const read = await h.api<NotificationSettings>("GET", "/api/settings/notifications");
    expect(JSON.stringify(read.body)).not.toContain("secret-path-token");
    expect(JSON.stringify(read.body)).not.toContain("receiver-secret-123");
    // Nor do they leak through the general settings view (which MCP also serves).
    const settings = await h.api("GET", "/api/settings");
    expect(JSON.stringify(settings.body)).not.toContain("receiver-secret");
  });

  it("keep saved secrets when the URL or a header value is omitted", async () => {
    await configure();
    const r = await h.api<NotificationSettings>("PUT", "/api/settings/notifications", {
      enabled: true,
      transport: "webhook",
      headers: [{ name: "authorization" }, { name: "X-Extra", value: "1" }],
      events: ["download_finished"],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.events).toEqual(["download_finished"]);
    expect((await h.api("POST", "/api/settings/notifications/test")).status).toBe(200);
    const req = receiver.requests.at(-1)!;
    expect(req.url).toBe("/hook/secret-path-token");
    expect(req.headers.authorization).toBe("Bearer receiver-secret-123");
    expect(req.headers["x-extra"]).toBe("1");
  });

  it("reject invalid settings", async () => {
    const base = { transport: "webhook", headers: [], events: [] };
    expect((await putSettings({ ...base, enabled: true })).body.error).toMatch(/Add a URL/);
    expect((await putSettings({ ...base, enabled: false, url: "ftp://x.example/a" })).status).toBe(
      400,
    );
    expect(
      (
        await putSettings({
          ...base,
          enabled: false,
          url: receiver.url,
          headers: [{ name: "Host", value: "x" }],
        })
      ).body.error,
    ).toMatch(/sets the Host header/);
    expect(
      (
        await putSettings({
          ...base,
          enabled: false,
          url: receiver.url,
          headers: [{ name: "X-New" }],
        })
      ).body.error,
    ).toMatch(/needs a value/);
    expect(
      (
        await putSettings({
          ...base,
          enabled: false,
          url: receiver.url,
          headers: [{ name: "X", value: "a\r\nb" }],
        })
      ).status,
    ).toBe(400);
    expect(
      (await putSettings({ ...base, enabled: false, transport: "ntfy", url: "https://ntfy.sh/" }))
        .body.error,
    ).toMatch(/topic/);
  });

  it("stay behind sign-in and the CSRF header", async () => {
    const body = { enabled: false, transport: "webhook", headers: [], events: [] };
    expect((await h.api("PUT", "/api/settings/notifications", body, { csrf: false })).status).toBe(
      403,
    );
    expect(
      (await h.api("POST", "/api/settings/notifications/test", {}, { csrf: false })).status,
    ).toBe(403);
    expect(
      (await h.api("GET", "/api/settings/notifications", undefined, { cookie: null })).status,
    ).toBe(401);
    expect(
      (await h.api("POST", "/api/settings/notifications/test", {}, { cookie: null })).status,
    ).toBe(401);
  });
});

describe("test notification", () => {
  it("posts the documented payload even while notifications are off", async () => {
    await configure({ enabled: false });
    const r = await h.api<{ ok: boolean; status: number }>(
      "POST",
      "/api/settings/notifications/test",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ ok: true, status: 200 });
    expect(receiver.requests).toHaveLength(1);
    const req = receiver.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers.authorization).toBe("Bearer receiver-secret-123");
    expect(req.headers["user-agent"]).toMatch(/^lmsafe\//);
    expect(JSON.parse(req.body)).toEqual({
      version: 1,
      id: expect.any(String),
      event: "test",
      timestamp: expect.any(String),
      severity: "info",
      title: "LMSafe test notification",
      message: expect.any(String),
      url: null,
      data: {},
    });
    expectNoHubToken();
  });

  it("reports a failing destination without retrying", async () => {
    await configure();
    receiver.mode = 500;
    const r = await h.api<{ error: string }>("POST", "/api/settings/notifications/test");
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/answered 500/);
    expect(receiver.requests).toHaveLength(1);
  });

  it("refuses redirects, so headers never reach another URL", async () => {
    await configure();
    receiver.mode = "redirect";
    const r = await h.api<{ error: string }>("POST", "/api/settings/notifications/test");
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/redirected/);
    expect(receiver.requests.map((q) => q.url)).toEqual(["/hook/secret-path-token"]);
  });

  it("won't save LMSafe's own credentials as a header or URL", async () => {
    const put = (body: Partial<NotificationSettingsRequest>) =>
      h.api<{ error: string }>("PUT", "/api/settings/notifications", {
        enabled: true,
        transport: "webhook",
        url: receiver.url,
        headers: [],
        events: [],
        ...body,
      });
    const hf = await put({ headers: [{ name: "Authorization", value: `Bearer ${hub.token}` }] });
    expect(hf.status).toBe(400);
    expect(hf.body.error).toMatch(/Hugging Face token/);
    expect((await put({ url: `${receiver.url}/?t=${hub.token}` })).status).toBe(400);
    // Split by a tab, which the URL parser drops before sending.
    const split = `${hub.token.slice(0, 5)}\t${hub.token.slice(5)}`;
    expect((await put({ url: `${receiver.url}/?t=${split}` })).status).toBe(400);
    // Percent-encoded, as a receiver would decode it.
    const encoded = hub.token.replaceAll(/./gs, (c) => `%${c.charCodeAt(0).toString(16)}`);
    expect((await put({ url: `${receiver.url}/?t=${encoded}` })).status).toBe(400);
    // A malformed escape elsewhere in the URL doesn't switch the check off.
    expect((await put({ url: `${receiver.url}/?bad=%E0%A4&t=${encoded}` })).status).toBe(400);
    // ...not even inside the same run of escapes.
    expect((await put({ url: `${receiver.url}/?t=%E0%A4${encoded}` })).status).toBe(400);
    const basic = Buffer.from(`user:${hub.token}`).toString("base64");
    expect(
      (await put({ headers: [{ name: "Authorization", value: `Basic ${basic}` }] })).status,
    ).toBe(400);
    expect((await put({ headers: [{ name: "lmsafe_abcdefghijklmnop", value: "x" }] })).status).toBe(
      400,
    );
    // ntfy's ?auth= carries a base64 "Basic …" or "Bearer …" header value.
    const ntfyAuth = Buffer.from(`Basic ${basic}`).toString("base64url");
    expect((await put({ url: `${receiver.url}/topic?auth=${ntfyAuth}` })).status).toBe(400);
    const bearer = Buffer.from("Bearer lmsafe_abcdefghijklmnop").toString("base64");
    expect((await put({ url: `${receiver.url}/topic?auth=${bearer}` })).status).toBe(400);
    const fine = Buffer.from("user:receiver-password").toString("base64");
    expect(
      (await put({ headers: [{ name: "Authorization", value: `Basic ${fine}` }] })).status,
    ).toBe(200);
    expect(
      (await put({ headers: [{ name: "X-Key", value: "lmsafe_abcdefghijklmnopqrstuvwxyz" }] }))
        .status,
    ).toBe(400);
  });

  it("reads only the start of an error body", async () => {
    await configure();
    receiver.mode = "huge";
    const r = await h.api<{ error: string }>("POST", "/api/settings/notifications/test");
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/answered 500 .*\(x+\)$/);
    expect(r.body.error.length).toBeLessThan(400);
  });

  it("forgets saved header values when the destination moves to another origin", async () => {
    await configure();
    const moved = await h.api<{ error: string }>("PUT", "/api/settings/notifications", {
      enabled: true,
      transport: "webhook",
      url: "https://other.example.com/hook",
      headers: [{ name: "Authorization" }],
      events: [],
    });
    expect(moved.status).toBe(400);
    expect(moved.body.error).toMatch(/destination changed/);
    // Same origin, new path: the saved value stays.
    const samePlace = await h.api("PUT", "/api/settings/notifications", {
      enabled: true,
      transport: "webhook",
      url: `${receiver.url}/another-path`,
      headers: [{ name: "Authorization" }],
      events: [],
    });
    expect(samePlace.status).toBe(200);
  });

  it("keeps the URL's secrets out of error messages", async () => {
    const userinfo = await h.api<{ error: string }>("PUT", "/api/settings/notifications", {
      enabled: true,
      transport: "webhook",
      url: "https://user:pass@hooks.example.com/x",
      headers: [],
      events: [],
    });
    expect(userinfo.status).toBe(400);
    expect(userinfo.body.error).toMatch(/Authorization header/);

    await configure();
    receiver.mode = 404; // the error body echoes the request path and Authorization header
    const echo = await h.api<{ error: string }>("POST", "/api/settings/notifications/test");
    expect(echo.status).toBe(502);
    expect(echo.body.error).not.toContain("secret-path-token");
    expect(echo.body.error).not.toContain("receiver-secret-123");
  });

  it("needs a saved URL", async () => {
    const r = await h.api<{ error: string }>("POST", "/api/settings/notifications/test");
    expect(r.status).toBe(400);
  });

  it("reshapes the message for ntfy and Apprise", async () => {
    await configure({ transport: "ntfy", url: `${receiver.url}/lmsafe-topic?auth=abc` });
    await h.api("POST", "/api/settings/notifications/test");
    let req = receiver.requests.at(-1)!;
    expect(req.url).toBe("/?auth=abc");
    expect(JSON.parse(req.body)).toEqual({
      topic: "lmsafe-topic",
      title: "LMSafe test notification",
      message: expect.any(String),
      tags: ["bell"],
      priority: 3,
    });

    await configure({ transport: "apprise", url: `${receiver.url}/notify/lmsafe` });
    await h.api("POST", "/api/settings/notifications/test");
    req = receiver.requests.at(-1)!;
    expect(req.url).toBe("/notify/lmsafe");
    expect(JSON.parse(req.body)).toEqual({
      title: "LMSafe test notification",
      body: expect.any(String),
      type: "info",
      format: "text",
    });
  });
});

describe("events", () => {
  it("download finished", async () => {
    await configure();
    const job = await archiveAndWait();
    await h.ctx.notifier.idle();
    const payloads = receiver.payloads();
    expect(payloads.map((p) => p.event)).toEqual(["download_finished"]);
    expect(payloads[0]).toMatchObject({
      version: 1,
      severity: "success",
      title: `Download finished: ${REPO}`,
      data: {
        jobId: job.id,
        repoId: REPO,
        revision: "main",
        sha: SHA1,
        reason: "archive",
        bytes: weights.length + 21,
        store: "default",
      },
    });
    expectNoHubToken();
  });

  it("only sends the events the operator picked", async () => {
    await configure({ events: ["job_failed", "verification_failed"] });
    await archiveAndWait();
    await h.ctx.notifier.idle();
    expect(receiver.requests).toHaveLength(0);

    hub.setRepo(REPO, { sha: SHA2, files: { "model.safetensors": weights } });
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    expect(receiver.requests).toHaveLength(0);

    // Switched off: nothing at all, whatever the event list says.
    await configure({ enabled: false });
    hub.setRepo(REPO, { sha: "3".repeat(40), files: { "model.safetensors": weights } });
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    expect(receiver.requests).toHaveLength(0);
  });

  it("job failed", async () => {
    await configure({ events: ["job_failed"] });
    hub.faults = { chunkDelayMs: 20 };
    const r = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    const id = r.body.job.id;
    await h.waitFor((jobs) => jobs.some((j) => j.id === id && j.status === "running"));
    await h.api("POST", `/api/jobs/${id}/pause`);
    await h.waitFor((jobs) => jobs.some((j) => j.id === id && j.status === "paused"));
    hub.setRepo(REPO, { sha: SHA1, files: {} }); // gone upstream: the next fetch is a 404
    hub.faults = {};
    await h.api("POST", `/api/jobs/${id}/resume`);
    await h.waitFor((jobs) => jobs.some((j) => j.id === id && j.status === "error"));
    await h.ctx.notifier.idle();

    const payloads = receiver.payloads();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      event: "job_failed",
      severity: "error",
      title: `Download failed: ${REPO}`,
      message: expect.stringContaining("404"),
      data: { jobId: id, type: "download", reason: "archive", repoId: REPO },
    });
    expect((payloads[0]!.data as { error: string }).error).toContain("404");
    expectNoHubToken();
  });

  it("verification failed once auto-repair gave up", async () => {
    await configure({ events: ["job_failed", "verification_failed"] });
    await archiveAndWait();
    // The Hub now serves the same bad bytes as the local copy, so re-downloading can't fix it.
    const corrupted = Buffer.from(weights);
    corrupted[1000] = (corrupted[1000]! + 1) % 256;
    hub.setRepo(REPO, {
      sha: SHA1,
      files: {
        "model.safetensors": corrupted,
        "config.json": Buffer.from('{"model_type":"test"}'),
      },
    });
    await writeFile(join(h.home, "archives", "org", "model", "model.safetensors"), corrupted);

    // Manual repair -> download -> auto verify (bad) -> auto re-download -> verify (still bad).
    await h.api("POST", "/api/archives/repair", { repoId: REPO, paths: ["model.safetensors"] });
    await h.waitFor(
      (jobs) =>
        jobs.filter((j) => j.type === "verify" && j.status === "error").length >= 2 &&
        jobs.every((j) => !["queued", "running"].includes(j.status)),
    );
    await h.ctx.notifier.idle();

    const payloads = receiver.payloads();
    // The first failed verify queued a re-download: no message for that one, and no job_failed.
    expect(payloads.map((p) => p.event)).toEqual(["verification_failed"]);
    expect(payloads[0]).toMatchObject({
      severity: "error",
      title: `Verification failed: ${REPO}`,
      data: {
        repoId: REPO,
        sha: SHA1,
        badFiles: ["model.safetensors"],
        badCount: 1,
        repairAttempted: true,
      },
    });
  });

  it("a staged update: announced once, then reported when it commits", async () => {
    await configure();
    await archiveAndWait();
    receiver.requests = [];
    hub.setRepo(REPO, {
      sha: SHA2,
      files: { "model.safetensors": weights, "config.json": Buffer.from('{"model_type":"v2"}') },
    });
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    expect(receiver.payloads().map((p) => p.event)).toEqual(["updates_available"]);

    // Plan and stage the update; while it runs, a check has nothing new to say.
    hub.faults = { chunkDelayMs: 20 };
    const up = await h.api<{ job: Job }>("POST", "/api/archives/update", {
      repoId: REPO,
      mode: "changed",
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    await scheduledUpdateCheck(h.ctx);
    hub.faults = {};
    await h.waitFor(
      (jobs) =>
        jobs.some((j) => j.id === up.body.job.id && j.status === "done") &&
        jobs.filter((j) => j.type === "verify").length >= 2 &&
        jobs.every((j) => !["queued", "running"].includes(j.status)),
    );
    await h.ctx.notifier.idle();

    const payloads = receiver.payloads();
    expect(payloads.map((p) => p.event)).toEqual(["updates_available", "download_finished"]);
    expect(payloads[1]).toMatchObject({
      title: `Download finished: ${REPO}`,
      data: { jobId: up.body.job.id, reason: "update", sha: SHA2 },
    });

    // Committed: up to date, so the next check is quiet too.
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    expect(receiver.requests).toHaveLength(2);
  });

  it("updates available: one message per check, only when something is new", async () => {
    await configure({ events: ["updates_available"] });
    await archiveAndWait();
    hub.setRepo("org/other", { sha: SHA1, files: { "config.json": Buffer.from("{}") } });
    await h.api("POST", "/api/archives", { repoId: "org/other" });
    await h.waitFor(settled("org/other", "verify"));

    hub.setRepo(REPO, { sha: SHA2, files: { "model.safetensors": weights } });
    hub.setRepo("org/other", { sha: SHA2, files: { "config.json": Buffer.from("{}") } });
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    let payloads = receiver.payloads();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      event: "updates_available",
      title: "Updates available for 2 archives",
      data: {
        checked: 2,
        total: 2,
        updates: expect.arrayContaining([
          { repoId: REPO, localSha: SHA1, remoteSha: SHA2, new: true },
          { repoId: "org/other", localSha: SHA1, remoteSha: SHA2, new: true },
        ]),
      },
    });

    // The same revisions again: nothing new, no message.
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    expect(receiver.requests).toHaveLength(1);

    // A newer revision of one of them is news again; the message lists both.
    hub.setRepo(REPO, { sha: "3".repeat(40), files: { "model.safetensors": weights } });
    await scheduledUpdateCheck(h.ctx);
    await h.ctx.notifier.idle();
    payloads = receiver.payloads();
    expect(payloads).toHaveLength(2);
    expect(payloads[1]!.data.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repoId: REPO, new: true }),
        expect.objectContaining({ repoId: "org/other", new: false }),
      ]),
    );
  });
});

describe("a hanging webhook", () => {
  it("doesn't stall downloads or the update check", async () => {
    await configure();
    receiver.mode = "hang";
    const started = Date.now();
    await archiveAndWait(); // download_finished goes out and never gets an answer
    const archive = (
      await h.api<{ archives: Array<{ complete: boolean }> }>("GET", "/api/archives")
    ).body.archives[0];
    expect(archive?.complete).toBe(true);

    hub.setRepo(REPO, { sha: SHA2, files: { "model.safetensors": weights } });
    await scheduledUpdateCheck(h.ctx);
    // Both finished well before the 10 s notification timeout.
    expect(Date.now() - started).toBeLessThan(8000);
    // Delivery is fire-and-forget: wait for the second request to arrive (still unanswered).
    for (let i = 0; receiver.requests.length < 2 && i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(receiver.requests.map((r) => JSON.parse(r.body).event)).toEqual([
      "download_finished",
      "updates_available",
    ]);
  });

  it("gives up after the timeout and only logs", async () => {
    const warnings: Array<string> = [];
    const log: Log = {
      info: () => {},
      debug: () => {},
      error: () => {},
      warn: (_obj: unknown, msg?: string) => warnings.push(msg ?? ""),
    };
    const svc = new NotificationService({
      settings: h.ctx.settings,
      log,
      publicUrl: null,
      secrets: () => [],
      timeoutMs: 200,
      retryDelayMs: 10,
    });
    await configure();
    receiver.mode = "hang";
    await expect(svc.test()).rejects.toThrow(/no answer within 0.2s/);

    const job = { type: "download", repoId: REPO, id: "j1", totalBytes: 1, reason: "archive" };
    const t0 = Date.now();
    svc.jobDone(job as never); // returns at once
    expect(Date.now() - t0).toBeLessThan(50);
    await svc.idle();
    expect(warnings).toContain("notification not delivered");
    expect(receiver.requests).toHaveLength(1 + 3); // the test, then three bounded attempts
    await svc.close();
  });

  it("is aborted on shutdown", async () => {
    await configure();
    receiver.mode = "hang";
    await h.api("POST", "/api/archives", { repoId: REPO });
    await h.waitFor(settled(REPO, "download"));
    const t0 = Date.now();
    await h.ctx.notifier.close();
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe("redaction", () => {
  it("never sends the Hub token, even inside an error message", async () => {
    await configure({ events: ["job_failed"] });
    await archiveAndWait();
    // A verify that fails with the token in its message (as a stand-in for any error text).
    await rm(join(h.home, "archives", "org", "model", ".lmsafe.json"));
    const job = (await h.api<{ job: Job }>("POST", "/api/archives/verify", { repoId: REPO })).body
      .job;
    await h.waitFor((jobs) => jobs.some((j) => j.id === job.id && j.status === "error"));
    h.ctx.notifier.jobFailed(
      Object.assign(Object.create(null), {
        id: "x",
        type: "download",
        reason: null,
        repoId: REPO,
        error: `request failed: Authorization: Bearer ${hub.token} and lmsafe_abcdefghijklmnop`,
      }),
      new Error("x"),
    );
    // A token that starts its own line: JSON's "\n" escape must not shield it.
    h.ctx.notifier.jobFailed(
      Object.assign(Object.create(null), {
        id: "y",
        type: "move",
        reason: null,
        repoId: REPO,
        error: "first line\nlmsafe_abcdefghijklmnop0123",
      }),
      new Error("y"),
    );
    await h.ctx.notifier.idle();
    const payloads = receiver.payloads();
    expect(payloads).toHaveLength(3);
    expect(receiver.requests[2]!.body).not.toContain("lmsafe_abcdefghijklmnop0123");
    expect(payloads[2]!.message).toBe("first line\n[redacted]");
    expect(payloads[0]!.data.error).toMatch(/lmsafe\.json/);
    expect(payloads[1]!.message).toBe(
      "request failed: Authorization: Bearer [redacted] and [redacted]",
    );
    expectNoHubToken();
  });
});
