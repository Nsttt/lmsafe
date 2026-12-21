import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { type AddressInfo, connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ApiTokenCreated, Archive, Job } from "@lmsafe/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readMeta, writeMeta } from "../src/fs/archive-dir.ts";
import {
  commitHooks,
  commitPlan,
  readPlan,
  stagedPath,
  type UpdatePlan,
  writePlan,
} from "../src/fs/update-plan.ts";
import { hfMirrorHooks } from "../src/http/hf-mirror.ts";
import { bytes, FakeHub } from "./fake-hub.ts";
import { createHarness, type Harness, settled } from "./harness.ts";

const hub = new FakeHub();
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const MODEL = "org/model";
const UNARCHIVED = "org/not-archived";
const DATASET = "datasets/org/corpus";

const configBuf = Buffer.from('{"model_type":"test"}\n');
const readmeBuf = Buffer.from("# Test model\n");
const weightsBuf = bytes(64 * 1024 + 17, 7);
const shardBuf = bytes(4096, 11);
const nestedBuf = Buffer.from('{"nested":true}\n');
const emptyBuf = Buffer.alloc(0);
const dsParquetBuf = bytes(8192, 19);
const dsReadmeBuf = Buffer.from("# Corpus\n");

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const gitBlob = (b: Buffer) =>
  createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");

let h: Harness;
let base: string;
let port: number;
let webDir: string;

beforeAll(async () => {
  await hub.start();
  // Create a fake built web dir with index.html so tests also prove /hf/* never falls back to SPA HTML.
  webDir = await mkdtemp(join(tmpdir(), "lmsafe-hf-web-"));
  await writeFile(join(webDir, "index.html"), "<!doctype html><title>LMSafe SPA</title>");
});
afterAll(async () => {
  await hub.stop();
  await rm(webDir, { recursive: true, force: true });
});

beforeEach(async () => {
  hub.faults = {};
  hub.repos.clear();
  hub.setRepo(MODEL, {
    sha: SHA1,
    pipelineTag: "text-generation",
    files: {
      "config.json": configBuf,
      "README.md": readmeBuf,
      "empty.txt": emptyBuf,
      "model.safetensors": weightsBuf,
      "weights/shard-001.bin": shardBuf,
      "weights/nested/meta.json": nestedBuf,
    },
  });
  hub.setRepo(UNARCHIVED, {
    sha: SHA1,
    pipelineTag: "text-generation",
    files: { "config.json": Buffer.from("{}") },
  });
  hub.setRepo(DATASET, {
    sha: SHA1,
    files: {
      "README.md": dsReadmeBuf,
      "data/train-000.parquet": dsParquetBuf,
    },
  });
  h = await createHarness({
    HF_ENDPOINT: hub.hubUrl,
    HF_TOKEN: hub.token,
    LMSAFE_WEB_DIR: webDir,
  });
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  port = (h.app.server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  await h.login();
});

afterEach(async () => {
  await h.close();
});

async function createToken(name: string, readOnly = true): Promise<ApiTokenCreated> {
  const r = await h.api<ApiTokenCreated>("POST", "/api/tokens", { name, readOnly });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

async function archiveRepo(repoId: string): Promise<void> {
  const r = await h.api<{ job: Job }>("POST", "/api/archives", { repoId });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await h.waitFor(settled(repoId, "download"));
  await h.waitFor(settled(repoId, "verify"));
  const list = await h.api<{ archives: Array<Archive> }>("GET", "/api/archives");
  const arch = list.body.archives.find((a) => a.repoId === repoId);
  expect(arch?.complete).toBe(true);
}

const authHeader = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** Raw HTTP/1.1 request over TCP so the client never normalizes `..` segments. */
function rawRequest(
  method: string,
  target: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = tcpConnect(port, "127.0.0.1", () => {
      const lines = [
        `${method} ${target} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "Connection: close",
        "",
        "",
      ];
      sock.write(lines.join("\r\n"));
    });
    let raw = "";
    sock.on("data", (c) => {
      raw += c.toString("utf8");
    });
    sock.on("error", reject);
    sock.on("end", () => {
      const [head = "", ...rest] = raw.split("\r\n\r\n");
      const status = Number(head.split(" ")[1] ?? "0");
      resolve({ status, body: rest.join("\r\n\r\n") });
    });
  });
}

describe("HF mirror auth and method isolation", () => {
  it("requires a valid Bearer token on all /hf paths, never accepts cookies, and never opens /api", async () => {
    await archiveRepo(MODEL);
    const ro = await createToken("mirror-ro", true);
    const rw = await createToken("mirror-rw", false);

    // Missing token -> 401 with WWW-Authenticate: Bearer on matched AND unmatched /hf paths.
    for (const path of [
      "/hf",
      "/hf/api/whoami-v2",
      `/hf/api/models/${MODEL}`,
      `/hf/${MODEL}/resolve/main/config.json`,
      "/hf/nonexistent/path",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    }

    // Invalid token -> 401.
    const bad = await fetch(`${base}/hf/api/whoami-v2`, {
      headers: authHeader("lmsafe_not_a_real_token"),
    });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toBe("Bearer");
    await bad.text();

    // Valid browser session cookie WITHOUT Bearer token -> 401 (never accepts cookies!).
    const cookieOnly = await fetch(`${base}/hf/api/models/${MODEL}`, {
      headers: { cookie: h.cookie, "x-lmsafe-request": "1" },
    });
    expect(cookieOnly.status).toBe(401);
    await cookieOnly.text();
    const cookieResolve = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
      headers: { cookie: h.cookie },
    });
    expect(cookieResolve.status).toBe(401);
    await cookieResolve.text();

    // Valid Bearer token on LMSafe /api/* -> 401 (never opens cookie API!).
    const apiWithBearer = await fetch(`${base}/api/archives`, {
      headers: authHeader(rw.secret),
    });
    expect(apiWithBearer.status).toBe(401);
    await apiWithBearer.text();

    // Both readOnly: true and readOnly: false tokens work on /hf/*.
    for (const tok of [ro, rw]) {
      const whoami = await fetch(`${base}/hf/api/whoami-v2`, { headers: authHeader(tok.secret) });
      expect(whoami.status).toBe(200);
      expect(await whoami.json()).toEqual({
        type: "user",
        name: tok.token.name,
        auth: {
          type: "access_token",
          accessToken: { displayName: tok.token.name, role: "read" },
        },
      });
    }

    // OAuth grant tokens issued for `/mcp` are refused on `/hf/*`: only Settings tokens authenticate here.
    const client = h.ctx.oauth.register(
      { name: "OAuth Client", redirectUris: ["http://127.0.0.1/cb"], clientUri: null },
      "127.0.0.1",
    );
    const grant = h.ctx.tokens.grant({
      clientId: client.id,
      name: client.name,
      readOnly: true,
      createdBy: "Admin",
    });
    const oauthWhoami = await fetch(`${base}/hf/api/whoami-v2`, {
      headers: authHeader(grant.accessToken),
    });
    expect(oauthWhoami.status).toBe(401);
    expect(oauthWhoami.headers.get("www-authenticate")).toBe("Bearer");
    await oauthWhoami.text();
    const oauthResolve = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
      headers: authHeader(grant.accessToken),
    });
    expect(oauthResolve.status).toBe(401);
    await oauthResolve.text();

    // Revoked token -> 401 immediately.
    expect((await h.api("DELETE", `/api/tokens/${ro.token.id}`)).status).toBe(200);
    const afterRevoke = await fetch(`${base}/hf/api/whoami-v2`, {
      headers: authHeader(ro.secret),
    });
    expect(afterRevoke.status).toBe(401);
    await afterRevoke.text();
  });

  it("rejects write methods with 405 and returns JSON 404 (not SPA HTML) for unknown /hf paths", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror-ro", true);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await fetch(`${base}/hf/api/models/${MODEL}`, {
        method,
        headers: authHeader(secret),
      });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
      await res.text();
    }

    const opt = await fetch(`${base}/hf/api/models/${MODEL}`, {
      method: "OPTIONS",
      headers: authHeader(secret),
    });
    expect(opt.status).toBe(204);
    expect(opt.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    await opt.text();

    // Unmatched /hf paths return JSON 404 even when the SPA index.html exists.
    for (const path of ["/hf", "/hf/unknown", "/hf/api/unknown"]) {
      const res = await fetch(`${base}${path}`, { headers: authHeader(secret) });
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "Not found" });
    }
  });
});

describe("HF mirror archived-only invariant", () => {
  it("returns 404 for unarchived Hub repos without making any outbound Hub requests", async () => {
    const { secret } = await createToken("mirror", true);
    const hubBefore = hub.hubRequests;
    const cdnBefore = hub.cdnRequests;

    for (const path of [
      `/hf/api/models/${UNARCHIVED}`,
      `/hf/api/models/${UNARCHIVED}/revision/main`,
      `/hf/api/models/${UNARCHIVED}/tree/main`,
      `/hf/${UNARCHIVED}/resolve/main/config.json`,
      `/hf/api/datasets/org/corpus`,
      `/hf/datasets/org/corpus/resolve/main/README.md`,
    ]) {
      const res = await fetch(`${base}${path}`, { headers: authHeader(secret) });
      expect(res.status, path).toBe(404);
      expect(res.headers.get("x-error-code"), path).toBe("RepoNotFound");
      expect(await res.json()).toEqual({ error: "Repository not found" });
    }

    expect(hub.hubRequests).toBe(hubBefore);
    expect(hub.cdnRequests).toBe(cdnBefore);
  });
});

describe("HF mirror models, datasets, tree, and file resolve", () => {
  it("serves model and dataset metadata across default, branch, and commit SHA revisions", async () => {
    await archiveRepo(MODEL);
    await archiveRepo(DATASET);
    const { secret } = await createToken("mirror", true);

    const hubBefore = hub.hubRequests;
    const cdnBefore = hub.cdnRequests;

    for (const url of [
      `/hf/api/models/${MODEL}`,
      `/hf/api/models/${MODEL}/revision/main`,
      `/hf/api/models/${MODEL}/revision/${SHA1}`,
      `/hf/api/models/${MODEL}/revision/main?blobs=true`,
    ]) {
      const res = await fetch(`${base}${url}`, { headers: authHeader(secret) });
      expect(res.status, url).toBe(200);
      const body = (await res.json()) as {
        _id: string;
        id: string;
        sha: string;
        private: boolean;
        gated: boolean;
        disabled: boolean;
        pipeline_tag: string;
        siblings: Array<{
          rfilename: string;
          size: number;
          blobId?: string;
          lfs?: { sha256: string; size: number; pointerSize: number };
        }>;
      };
      expect(body).toMatchObject({
        _id: MODEL,
        id: MODEL,
        sha: SHA1,
        private: false,
        gated: false,
        disabled: false,
        pipeline_tag: "text-generation",
      });
      const byName = new Map(body.siblings.map((s) => [s.rfilename, s]));
      expect(byName.get("config.json")).toEqual({
        rfilename: "config.json",
        size: configBuf.length,
        blobId: gitBlob(configBuf),
      });
      expect(byName.get("model.safetensors")).toEqual({
        rfilename: "model.safetensors",
        size: weightsBuf.length,
        lfs: { sha256: sha256(weightsBuf), size: weightsBuf.length, pointerSize: 134 },
      });
      expect(byName.get("empty.txt")).toEqual({
        rfilename: "empty.txt",
        size: 0,
        blobId: gitBlob(emptyBuf),
      });
    }

    // Wrong revision -> 404.
    const badRev = await fetch(`${base}/hf/api/models/${MODEL}/revision/nonexistent`, {
      headers: authHeader(secret),
    });
    expect(badRev.status).toBe(404);
    expect(badRev.headers.get("x-error-code")).toBe("RevisionNotFound");
    expect(await badRev.json()).toEqual({ error: "Revision not found" });

    // Datasets metadata works for default, main, and SHA.
    for (const url of [
      "/hf/api/datasets/org/corpus",
      "/hf/api/datasets/org/corpus/revision/main",
      `/hf/api/datasets/org/corpus/revision/${SHA1}`,
    ]) {
      const res = await fetch(`${base}${url}`, { headers: authHeader(secret) });
      expect(res.status, url).toBe(200);
      const body = (await res.json()) as { id: string; sha: string; siblings: Array<unknown> };
      expect(body).toMatchObject({ id: "org/corpus", sha: SHA1 });
      expect(body.siblings).toHaveLength(2);
    }

    // Cross-kind lookup never leaks a dataset under /api/models/.
    const wrongKind = await fetch(`${base}/hf/api/models/org/corpus`, {
      headers: authHeader(secret),
    });
    expect(wrongKind.status).toBe(404);
    await wrongKind.text();

    expect(hub.hubRequests).toBe(hubBefore);
    expect(hub.cdnRequests).toBe(cdnBefore);
  });

  it("serves repo trees (non-recursive, recursive, subpath, and 404 for unknown subpath)", async () => {
    await archiveRepo(MODEL);
    await archiveRepo(DATASET);
    const { secret } = await createToken("mirror", true);

    // Non-recursive root: direct files + deduplicated immediate directory "weights".
    const rootRes = await fetch(`${base}/hf/api/models/${MODEL}/tree/main`, {
      headers: authHeader(secret),
    });
    expect(rootRes.status).toBe(200);
    const rootTree = (await rootRes.json()) as Array<{
      type: string;
      path: string;
      oid: string;
      size?: number;
      lfs?: { oid: string; size: number; pointerSize: number };
    }>;
    expect(rootTree).toEqual([
      { type: "file", path: "README.md", size: readmeBuf.length, oid: gitBlob(readmeBuf) },
      { type: "file", path: "config.json", size: configBuf.length, oid: gitBlob(configBuf) },
      { type: "file", path: "empty.txt", size: 0, oid: gitBlob(emptyBuf) },
      {
        type: "file",
        path: "model.safetensors",
        size: weightsBuf.length,
        oid: sha256(weightsBuf),
        lfs: { oid: sha256(weightsBuf), size: weightsBuf.length, pointerSize: 134 },
      },
      { type: "directory", path: "weights", oid: SHA1 },
    ]);

    // Non-recursive subpath "weights".
    const subRes = await fetch(`${base}/hf/api/models/${MODEL}/tree/main/weights`, {
      headers: authHeader(secret),
    });
    expect(subRes.status).toBe(200);
    expect(await subRes.json()).toEqual([
      { type: "directory", path: "weights/nested", oid: SHA1 },
      {
        type: "file",
        path: "weights/shard-001.bin",
        size: shardBuf.length,
        oid: sha256(shardBuf),
        lfs: { oid: sha256(shardBuf), size: shardBuf.length, pointerSize: 134 },
      },
    ]);

    // Recursive root.
    const recRes = await fetch(`${base}/hf/api/models/${MODEL}/tree/${SHA1}?recursive=true`, {
      headers: authHeader(secret),
    });
    expect(recRes.status).toBe(200);
    const recTree = (await recRes.json()) as Array<{ type: string; path: string }>;
    expect(recTree.every((e) => e.type === "file")).toBe(true);
    expect(recTree.map((e) => e.path)).toEqual([
      "README.md",
      "config.json",
      "empty.txt",
      "model.safetensors",
      "weights/nested/meta.json",
      "weights/shard-001.bin",
    ]);

    // Recursive subpath with recursive=1.
    const recSub = await fetch(`${base}/hf/api/models/${MODEL}/tree/main/weights?recursive=1`, {
      headers: authHeader(secret),
    });
    expect(recSub.status).toBe(200);
    expect(((await recSub.json()) as Array<{ path: string }>).map((e) => e.path)).toEqual([
      "weights/nested/meta.json",
      "weights/shard-001.bin",
    ]);

    // Unknown subpath (or a file path used as a directory) -> 404.
    const unknownSub = await fetch(`${base}/hf/api/models/${MODEL}/tree/main/does-not-exist`, {
      headers: authHeader(secret),
    });
    expect(unknownSub.status).toBe(404);
    await unknownSub.text();
    const fileSub = await fetch(`${base}/hf/api/models/${MODEL}/tree/main/config.json`, {
      headers: authHeader(secret),
    });
    expect(fileSub.status).toBe(404);
    await fileSub.text();

    // Dataset tree.
    const dsTree = await fetch(`${base}/hf/api/datasets/org/corpus/tree/main`, {
      headers: authHeader(secret),
    });
    expect(dsTree.status).toBe(200);
    expect(await dsTree.json()).toEqual([
      { type: "file", path: "README.md", size: dsReadmeBuf.length, oid: gitBlob(dsReadmeBuf) },
      { type: "directory", path: "data", oid: SHA1 },
    ]);
  });

  it("serves HEAD and GET file downloads with metadata headers, nested paths, datasets, 0-byte files, and HTTP Range", async () => {
    await archiveRepo(MODEL);
    await archiveRepo(DATASET);
    const { secret } = await createToken("mirror", true);

    // HEAD on LFS weights returns exact metadata headers and empty body.
    const headRes = await fetch(`${base}/hf/${MODEL}/resolve/main/model.safetensors`, {
      method: "HEAD",
      headers: {
        ...authHeader(secret),
        accept: "application/vnd.xet-fileinfo+json",
      },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(headRes.headers.get("content-length")).toBe(String(weightsBuf.length));
    expect(headRes.headers.get("x-repo-commit")).toBe(SHA1);
    expect(headRes.headers.get("etag")).toBe(`"${sha256(weightsBuf)}"`);
    expect(headRes.headers.get("x-linked-etag")).toBe(`"${sha256(weightsBuf)}"`);
    expect(headRes.headers.get("x-linked-size")).toBe(String(weightsBuf.length));
    expect(headRes.headers.get("cache-control")).toBe("private, no-store");
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Full GET on LFS weights by commit SHA.
    const fullRes = await fetch(`${base}/hf/${MODEL}/resolve/${SHA1}/model.safetensors`, {
      headers: authHeader(secret),
    });
    expect(fullRes.status).toBe(200);
    expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(weightsBuf);

    // Nested file path & non-LFS ETag (git blob).
    const nestedRes = await fetch(`${base}/hf/${MODEL}/resolve/main/weights/nested/meta.json`, {
      headers: authHeader(secret),
    });
    expect(nestedRes.status).toBe(200);
    expect(nestedRes.headers.get("etag")).toBe(`"${gitBlob(nestedBuf)}"`);
    expect(Buffer.from(await nestedRes.arrayBuffer())).toEqual(nestedBuf);

    // Dataset file download.
    const dsRes = await fetch(
      `${base}/hf/datasets/org/corpus/resolve/main/data/train-000.parquet`,
      {
        headers: authHeader(secret),
      },
    );
    expect(dsRes.status).toBe(200);
    expect(Buffer.from(await dsRes.arrayBuffer())).toEqual(dsParquetBuf);

    // 0-byte file: HEAD, full GET, and Range -> 416.
    const emptyHead = await fetch(`${base}/hf/${MODEL}/resolve/main/empty.txt`, {
      method: "HEAD",
      headers: authHeader(secret),
    });
    expect(emptyHead.status).toBe(200);
    expect(emptyHead.headers.get("content-length")).toBe("0");
    expect(emptyHead.headers.get("x-linked-size")).toBe("0");
    await emptyHead.arrayBuffer();

    const emptyGet = await fetch(`${base}/hf/${MODEL}/resolve/main/empty.txt`, {
      headers: authHeader(secret),
    });
    expect(emptyGet.status).toBe(200);
    expect(emptyGet.headers.get("content-length")).toBe("0");
    expect((await emptyGet.arrayBuffer()).byteLength).toBe(0);

    const emptyRange = await fetch(`${base}/hf/${MODEL}/resolve/main/empty.txt`, {
      headers: { ...authHeader(secret), range: "bytes=0-0" },
    });
    expect(emptyRange.status).toBe(416);
    expect(emptyRange.headers.get("content-range")).toBe("bytes */0");
    await emptyRange.arrayBuffer();

    // HTTP Range: bytes=0-99.
    const r1 = await fetch(`${base}/hf/${MODEL}/resolve/main/model.safetensors`, {
      headers: { ...authHeader(secret), range: "bytes=0-99" },
    });
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe(`bytes 0-99/${weightsBuf.length}`);
    expect(r1.headers.get("content-length")).toBe("100");
    expect(r1.headers.get("x-linked-size")).toBe(String(weightsBuf.length));
    expect(Buffer.from(await r1.arrayBuffer())).toEqual(weightsBuf.subarray(0, 100));

    // HTTP Range: bytes=100- (open-ended).
    const r2 = await fetch(`${base}/hf/${MODEL}/resolve/main/model.safetensors`, {
      headers: { ...authHeader(secret), range: "bytes=100-" },
    });
    expect(r2.status).toBe(206);
    expect(r2.headers.get("content-range")).toBe(
      `bytes 100-${weightsBuf.length - 1}/${weightsBuf.length}`,
    );
    expect(Buffer.from(await r2.arrayBuffer())).toEqual(weightsBuf.subarray(100));

    // HTTP Range: bytes=-50 (suffix).
    const r3 = await fetch(`${base}/hf/${MODEL}/resolve/main/model.safetensors`, {
      headers: { ...authHeader(secret), range: "bytes=-50" },
    });
    expect(r3.status).toBe(206);
    expect(r3.headers.get("content-range")).toBe(
      `bytes ${weightsBuf.length - 50}-${weightsBuf.length - 1}/${weightsBuf.length}`,
    );
    expect(Buffer.from(await r3.arrayBuffer())).toEqual(
      weightsBuf.subarray(weightsBuf.length - 50),
    );

    // HTTP Range: clamped end.
    const r4 = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
      headers: { ...authHeader(secret), range: "bytes=5-99999" },
    });
    expect(r4.status).toBe(206);
    expect(r4.headers.get("content-range")).toBe(
      `bytes 5-${configBuf.length - 1}/${configBuf.length}`,
    );
    expect(Buffer.from(await r4.arrayBuffer())).toEqual(configBuf.subarray(5));

    // Out-of-range -> 416 with Content-Range: bytes */<size>.
    for (const badRange of ["bytes=9999999-", "bytes=50-10", "bytes=-0"]) {
      const res = await fetch(`${base}/hf/${MODEL}/resolve/main/model.safetensors`, {
        headers: { ...authHeader(secret), range: badRange },
      });
      expect(res.status, badRange).toBe(416);
      expect(res.headers.get("content-range")).toBe(`bytes */${weightsBuf.length}`);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    }

    // Multi-range or unrecognized unit -> ignored, returns full 200.
    for (const ignored of ["bytes=0-10, 20-30", "items=0-5"]) {
      const res = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        headers: { ...authHeader(secret), range: ignored },
      });
      expect(res.status, ignored).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(configBuf);
    }
  });

  it("supports archived legacy single-segment repo ids (models and datasets)", async () => {
    const storePath = h.ctx.config.archiveDir;
    const gpt2Dir = join(storePath, "gpt2");
    const squadDir = join(storePath, "datasets", "squad");
    await mkdir(gpt2Dir, { recursive: true });
    await mkdir(squadDir, { recursive: true });

    const gptCfg = Buffer.from('{"n_layer":12}\n');
    const squadData = Buffer.from("question,answer\n");
    await writeFile(join(gpt2Dir, "config.json"), gptCfg);
    await writeMeta(gpt2Dir, {
      version: 1,
      repoId: "gpt2",
      revision: "main",
      sha: SHA1,
      archivedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      fullSnapshot: true,
      pipelineTag: "text-generation",
      libraryName: "transformers",
      files: [{ path: "config.json", size: gptCfg.length, lfs: false, rhash: gitBlob(gptCfg) }],
      refetch: [],
    });
    await writeFile(join(squadDir, "data.csv"), squadData);
    await writeMeta(squadDir, {
      version: 1,
      repoId: "datasets/squad",
      revision: "main",
      sha: SHA1,
      archivedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      fullSnapshot: true,
      pipelineTag: null,
      libraryName: null,
      files: [{ path: "data.csv", size: squadData.length, lfs: false, rhash: gitBlob(squadData) }],
      refetch: [],
    });

    const stores = (await h.api<{ stores: Array<{ id: string }> }>("GET", "/api/stores")).body
      .stores;
    const imp = await h.api("POST", `/api/stores/${stores[0]!.id}/import`, {});
    expect(imp.status).toBe(200);

    const { secret } = await createToken("legacy", true);

    const mInfo = await fetch(`${base}/hf/api/models/gpt2`, { headers: authHeader(secret) });
    expect(mInfo.status).toBe(200);
    expect(await mInfo.json()).toMatchObject({
      id: "gpt2",
      sha: SHA1,
      library_name: "transformers",
    });

    const mFile = await fetch(`${base}/hf/gpt2/resolve/main/config.json`, {
      headers: authHeader(secret),
    });
    expect(mFile.status).toBe(200);
    expect(Buffer.from(await mFile.arrayBuffer())).toEqual(gptCfg);

    const dInfo = await fetch(`${base}/hf/api/datasets/squad/revision/main`, {
      headers: authHeader(secret),
    });
    expect(dInfo.status).toBe(200);
    expect(await dInfo.json()).toMatchObject({ id: "squad", sha: SHA1 });

    const dFile = await fetch(`${base}/hf/datasets/squad/resolve/main/data.csv`, {
      headers: authHeader(secret),
    });
    expect(dFile.status).toBe(200);
    expect(Buffer.from(await dFile.arrayBuffer())).toEqual(squadData);

    // /api/models/datasets/squad must never cross into datasets/squad.
    const cross = await fetch(`${base}/hf/api/models/datasets/squad`, {
      headers: authHeader(secret),
    });
    expect(cross.status).toBe(404);
    await cross.text();
  });
});

describe("HF mirror security and snapshot integrity", () => {
  it("blocks path traversal, internal .lmsafe files, and malformed percent-encoding", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);
    const headers = { Authorization: `Bearer ${secret}` };

    for (const target of [
      `/hf/${MODEL}/resolve/main/.lmsafe.json`,
      `/hf/${MODEL}/resolve/main/.LMSAFE.json`,
      `/hf/${MODEL}/resolve/main/.lmsafe/update.json`,
      `/hf/${MODEL}/resolve/main/.LMSAFE/staged/config.json`,
      `/hf/${MODEL}/resolve/main/../config.json`,
      `/hf/${MODEL}/resolve/main/%2e%2e/.lmsafe.json`,
      `/hf/${MODEL}/resolve/main/%2e%2e%2f.lmsafe.json`,
      `/hf/${MODEL}/resolve/main/weights/..%2f.lmsafe.json`,
      `/hf/${MODEL}/resolve/main/%ZZ`,
      `/hf/api/models/${MODEL}/revision/%ZZ`,
      `/hf/api/models/${MODEL}/tree/main/.lmsafe`,
      `/hf/api/models/${MODEL}/tree/main/%2e%2e`,
      "/hf/../api/archives",
    ]) {
      const res = await rawRequest("GET", target, headers);
      expect([400, 404], `${target} -> ${res.status} ${res.body}`).toContain(res.status);
      expect(res.body).not.toContain('"repoId"');
      expect(res.body).not.toContain('"archives"');
    }
  });

  it("refuses symlinks escaping the archive directory or pointing to .lmsafe.json", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);
    const dir = join(h.ctx.config.archiveDir, ...MODEL.split("/"));

    // Create a secret file outside the archive directory with the exact size of README.md.
    const outsideFile = join(h.home, "outside-secret.txt");
    const secretContent = Buffer.alloc(readmeBuf.length, 0x58); // "XXX..."
    await writeFile(outsideFile, secretContent);

    // Replace README.md with a symlink pointing outside the archive.
    await unlink(join(dir, "README.md"));
    await symlink(outsideFile, join(dir, "README.md"));

    // Also add a symlink inside the archive pointing to .lmsafe.json with matching size in meta.
    const metaRaw = await readMeta(dir);
    expect(metaRaw).not.toBeNull();
    const metaStatSize = (await import("node:fs/promises")).stat(join(dir, ".lmsafe.json"));
    const lmsafeSize = (await metaStatSize).size;
    await symlink(join(dir, ".lmsafe.json"), join(dir, "sneaky.json"));
    await writeMeta(dir, {
      ...metaRaw!,
      files: [
        ...metaRaw!.files,
        { path: "sneaky.json", size: lmsafeSize, lfs: false, rhash: null },
      ],
    });

    // Neither symlink is advertised in siblings or tree, and both return 404 on resolve.
    const info = (await (
      await fetch(`${base}/hf/api/models/${MODEL}`, { headers: authHeader(secret) })
    ).json()) as { siblings: Array<{ rfilename: string }> };
    const names = info.siblings.map((s) => s.rfilename);
    expect(names).not.toContain("README.md");
    expect(names).not.toContain("sneaky.json");
    expect(names).toContain("config.json");

    const tree = (await (
      await fetch(`${base}/hf/api/models/${MODEL}/tree/main?recursive=true`, {
        headers: authHeader(secret),
      })
    ).json()) as Array<{ path: string }>;
    expect(tree.map((e) => e.path)).not.toContain("README.md");
    expect(tree.map((e) => e.path)).not.toContain("sneaky.json");

    const resOutside = await fetch(`${base}/hf/${MODEL}/resolve/main/README.md`, {
      headers: authHeader(secret),
    });
    expect(resOutside.status).toBe(404);
    await resOutside.text();
    const resSneaky = await fetch(`${base}/hf/${MODEL}/resolve/main/sneaky.json`, {
      headers: authHeader(secret),
    });
    expect(resSneaky.status).toBe(404);
    await resSneaky.text();
  });

  it("omits and refuses files in refetch, missing on disk, wrong size, or untracked", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);
    const dir = join(h.ctx.config.archiveDir, ...MODEL.split("/"));

    // Mark config.json for refetch, delete README.md, truncate weights/shard-001.bin, add untracked file.
    const meta = (await readMeta(dir))!;
    await writeMeta(dir, { ...meta, refetch: ["config.json"] });
    await unlink(join(dir, "README.md"));
    await truncate(join(dir, "weights", "shard-001.bin"), 10);
    await writeFile(join(dir, "untracked.txt"), "not in meta");

    const info = (await (
      await fetch(`${base}/hf/api/models/${MODEL}`, { headers: authHeader(secret) })
    ).json()) as { siblings: Array<{ rfilename: string }> };
    expect(info.siblings.map((s) => s.rfilename).sort()).toEqual([
      "empty.txt",
      "model.safetensors",
      "weights/nested/meta.json",
    ]);

    for (const missing of ["config.json", "README.md", "weights/shard-001.bin", "untracked.txt"]) {
      const res = await fetch(`${base}/hf/${MODEL}/resolve/main/${missing}`, {
        headers: authHeader(secret),
      });
      expect(res.status, missing).toBe(404);
      await res.text();
    }

    // Still-complete files remain served normally.
    const ok = await fetch(`${base}/hf/${MODEL}/resolve/main/weights/nested/meta.json`, {
      headers: authHeader(secret),
    });
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(nestedBuf);
  });

  it("keeps serving the committed snapshot cleanly while a staged update is in progress", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);

    // Publish an upstream update with a larger file and pause/slow the staged download.
    const bigWeightsV2 = bytes(512 * 1024, 99);
    const configV2 = Buffer.from('{"model_type":"v2"}\n');
    hub.setRepo(MODEL, {
      sha: SHA2,
      pipelineTag: "text-generation",
      files: {
        "config.json": configV2,
        "model.safetensors": bigWeightsV2,
        "new-in-v2.txt": Buffer.from("staged only\n"),
      },
    });
    hub.faults = { chunkDelayMs: 15 };
    const sent = hub.cdnBytesSent;
    const up = await h.api<{ job: Job }>("POST", "/api/archives/update", {
      repoId: MODEL,
      mode: "all",
    });
    expect(up.status).toBe(200);
    await h.waitFor(() => hub.cdnBytesSent - sent > 64 * 1024);

    // While staging: mirror still serves SHA1 and original config.json, never SHA2 or .lmsafe/staged/.
    const info = await fetch(`${base}/hf/api/models/${MODEL}`, { headers: authHeader(secret) });
    expect(info.status).toBe(200);
    const body = (await info.json()) as { sha: string; siblings: Array<{ rfilename: string }> };
    expect(body.sha).toBe(SHA1);
    expect(body.siblings.map((s) => s.rfilename)).not.toContain("new-in-v2.txt");
    expect(body.siblings.map((s) => s.rfilename)).toContain("README.md");

    const cfg = await fetch(`${base}/hf/${MODEL}/resolve/${SHA1}/config.json`, {
      headers: authHeader(secret),
    });
    expect(cfg.status).toBe(200);
    expect(Buffer.from(await cfg.arrayBuffer())).toEqual(configBuf);

    const badSha = await fetch(`${base}/hf/api/models/${MODEL}/revision/${SHA2}`, {
      headers: authHeader(secret),
    });
    expect(badSha.status).toBe(404);
    await badSha.text();
    const stagedLeak = await fetch(`${base}/hf/${MODEL}/resolve/main/.lmsafe/staged/config.json`, {
      headers: authHeader(secret),
    });
    expect(stagedLeak.status).toBe(400);
    await stagedLeak.text();

    // Let the staged update commit, then verify the mirror atomically reflects SHA2.
    hub.faults = {};
    await h.waitFor((jobs) => jobs.find((j) => j.id === up.body.job.id)?.status === "done");

    const infoV2 = await fetch(`${base}/hf/api/models/${MODEL}`, { headers: authHeader(secret) });
    expect(infoV2.status).toBe(200);
    const bodyV2 = (await infoV2.json()) as { sha: string; siblings: Array<{ rfilename: string }> };
    expect(bodyV2.sha).toBe(SHA2);
    expect(bodyV2.siblings.map((s) => s.rfilename).sort()).toEqual([
      "config.json",
      "model.safetensors",
      "new-in-v2.txt",
    ]);

    const cfgV2 = await fetch(`${base}/hf/${MODEL}/resolve/${SHA2}/config.json`, {
      headers: authHeader(secret),
    });
    expect(cfgV2.status).toBe(200);
    expect(Buffer.from(await cfgV2.arrayBuffer())).toEqual(configV2);
  });

  it("refuses files that failed verification (badFiles) even when their size matches", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);

    // Corrupt a same-size LFS file on disk and run verify so it lands in DB badFiles.
    const dir = join(h.ctx.stores.default().path, "org", "model");
    const corrupted = Buffer.from(weightsBuf);
    corrupted[0] = (corrupted[0]! + 1) & 0xff;
    await writeFile(join(dir, "model.safetensors"), corrupted);

    const ver = await h.api<{ job: Job }>("POST", "/api/archives/verify", { repoId: MODEL });
    expect(ver.status).toBe(200);
    await h.waitFor((jobs) => jobs.find((j) => j.id === ver.body.job.id)?.status === "error");

    const info = (await (
      await fetch(`${base}/hf/api/models/${MODEL}`, { headers: authHeader(secret) })
    ).json()) as { siblings: Array<{ rfilename: string }> };
    expect(info.siblings.map((s) => s.rfilename)).not.toContain("model.safetensors");

    const tree = (await (
      await fetch(`${base}/hf/api/models/${MODEL}/tree/main?recursive=True`, {
        headers: authHeader(secret),
      })
    ).json()) as Array<{ path: string }>;
    expect(tree.map((e) => e.path)).not.toContain("model.safetensors");
    // Capital-T `recursive=True` (pre-1.0 huggingface_hub) still lists nested files.
    expect(tree.map((e) => e.path)).toContain("weights/nested/meta.json");

    const res = await fetch(`${base}/hf/${MODEL}/resolve/main/model.safetensors`, {
      headers: authHeader(secret),
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-error-code")).toBe("EntryNotFound");
    await res.text();
  });

  it("returns retryable 503 while an update commit is in progress", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);

    const dir = join(h.ctx.stores.default().path, "org", "model");
    const meta = JSON.parse(await readFile(join(dir, ".lmsafe.json"), "utf8"));
    await mkdir(join(dir, ".lmsafe"), { recursive: true });
    await writeFile(
      join(dir, ".lmsafe", "update.json"),
      JSON.stringify({
        version: 1,
        state: "committing",
        createdAt: new Date().toISOString(),
        meta: { ...meta, sha: SHA2 },
        fetch: [],
        remove: [],
        verified: {},
      }),
    );

    for (const [method, path] of [
      ["GET", `/hf/api/models/${MODEL}`],
      ["GET", `/hf/api/models/${MODEL}/tree/main`],
      ["HEAD", `/hf/${MODEL}/resolve/main/config.json`],
      ["GET", `/hf/${MODEL}/resolve/main/config.json`],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers: authHeader(secret) });
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(res.headers.get("retry-after")).toBe("2");
      await res.text();
    }
  });

  it("returns 503 when an update commits or stalls mid-commit between initial check and open/stat", async () => {
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);
    const dir = join(h.ctx.stores.default().path, "org", "model");

    const stageSameSizeUpdate = async (
      nextSha: string,
      overrides: Record<string, Buffer>,
    ): Promise<UpdatePlan> => {
      const current = (await readMeta(dir))!;
      const files = current.files.map((f) => {
        const next = overrides[f.path];
        if (!next) {
          return f;
        }
        return { ...f, size: next.length, rhash: gitBlob(next) };
      });
      for (const [rel, buf] of Object.entries(overrides)) {
        const dest = stagedPath(dir, rel);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, buf);
      }
      const plan: UpdatePlan = {
        version: 1,
        state: "staging",
        createdAt: new Date().toISOString(),
        meta: { ...current, sha: nextSha, files, refetch: [] },
        fetch: Object.keys(overrides),
        remove: [],
        verified: {},
        removed: false,
      };
      await writePlan(dir, plan);
      return plan;
    };

    try {
      // Case 1: Full commit completes between loadArchivedRepo and HEAD's stat (same-size swap).
      const configV2 = Buffer.from('{"model_type":"v002"}\n');
      expect(configV2.length).toBe(configBuf.length);
      const planV2 = await stageSameSizeUpdate(SHA2, { "config.json": configV2 });

      hfMirrorHooks.beforeOpen = async () => {
        hfMirrorHooks.beforeOpen = null;
        await commitPlan(dir, planV2);
      };
      const headRaced = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        method: "HEAD",
        headers: authHeader(secret),
      });
      expect(headRaced.status).toBe(503);
      expect(headRaced.headers.get("retry-after")).toBe("2");
      await headRaced.text();

      // Immediate retry serves the committed SHA2 headers.
      const headRetry = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        method: "HEAD",
        headers: authHeader(secret),
      });
      expect(headRetry.status).toBe(200);
      expect(headRetry.headers.get("x-repo-commit")).toBe(SHA2);
      expect(headRetry.headers.get("etag")).toBe(`"${gitBlob(configV2)}"`);
      await headRetry.arrayBuffer();

      // Case 2: Full commit completes between loadArchivedRepo and GET's open (same-size swap).
      const SHA3 = "3".repeat(40);
      const configV3 = Buffer.from('{"model_type":"v003"}\n');
      expect(configV3.length).toBe(configBuf.length);
      const planV3 = await stageSameSizeUpdate(SHA3, { "config.json": configV3 });

      hfMirrorHooks.beforeOpen = async () => {
        hfMirrorHooks.beforeOpen = null;
        await commitPlan(dir, planV3);
      };
      const getRaced = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        headers: authHeader(secret),
      });
      expect(getRaced.status).toBe(503);
      expect(getRaced.headers.get("retry-after")).toBe("2");
      await getRaced.text();

      // Immediate retry serves SHA3 bytes and headers.
      const getRetry = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        headers: authHeader(secret),
      });
      expect(getRetry.status).toBe(200);
      expect(getRetry.headers.get("x-repo-commit")).toBe(SHA3);
      expect(Buffer.from(await getRetry.arrayBuffer())).toEqual(configV3);

      // Case 3: Commit starts between loadArchivedRepo and GET's open, moves same-size config.json,
      // then fails mid-commit via commitHooks.beforeMove before updating .lmsafe.json.
      const SHA4 = "4".repeat(40);
      const configV4 = Buffer.from('{"model_type":"v004"}\n');
      const readmeV4 = Buffer.from("# Test modv4\n");
      expect(configV4.length).toBe(configBuf.length);
      expect(readmeV4.length).toBe(readmeBuf.length);
      const planV4 = await stageSameSizeUpdate(SHA4, {
        "config.json": configV4,
        "README.md": readmeV4,
      });

      commitHooks.beforeMove = (rel) => {
        if (rel === "README.md") {
          throw new Error("simulated crash mid-commit");
        }
      };
      hfMirrorHooks.beforeOpen = async () => {
        hfMirrorHooks.beforeOpen = null;
        await expect(commitPlan(dir, planV4)).rejects.toThrow("simulated crash mid-commit");
      };
      const midCommitGet = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        headers: authHeader(secret),
      });
      expect(midCommitGet.status).toBe(503);
      expect(midCommitGet.headers.get("retry-after")).toBe("2");
      await midCommitGet.text();

      // Confirm live config.json really was swapped to v4 while .lmsafe.json stayed at SHA3.
      expect(await readFile(join(dir, "config.json"))).toEqual(configV4);
      expect((await readMeta(dir))?.sha).toBe(SHA3);

      // Finish the stalled commit so HEAD mid-commit can also be tested cleanly.
      commitHooks.beforeMove = null;
      await commitPlan(dir, (await readPlan(dir))!);

      // Case 4: Same mid-commit stall racing HEAD's stat.
      const SHA5 = "5".repeat(40);
      const configV5 = Buffer.from('{"model_type":"v005"}\n');
      const readmeV5 = Buffer.from("# Test modv5\n");
      const planV5 = await stageSameSizeUpdate(SHA5, {
        "config.json": configV5,
        "README.md": readmeV5,
      });
      commitHooks.beforeMove = (rel) => {
        if (rel === "README.md") {
          throw new Error("simulated crash mid-commit");
        }
      };
      hfMirrorHooks.beforeOpen = async () => {
        hfMirrorHooks.beforeOpen = null;
        await expect(commitPlan(dir, planV5)).rejects.toThrow("simulated crash mid-commit");
      };
      const midCommitHead = await fetch(`${base}/hf/${MODEL}/resolve/main/config.json`, {
        method: "HEAD",
        headers: authHeader(secret),
      });
      expect(midCommitHead.status).toBe(503);
      expect(midCommitHead.headers.get("retry-after")).toBe("2");
      await midCommitHead.text();
    } finally {
      hfMirrorHooks.beforeOpen = null;
      commitHooks.beforeMove = null;
    }
  });

  it("produces distinct ETags when rhash is null for same-size files, matches case-insensitively, answers main for tagged archives, and handles repos named resolve/tree/revision", async () => {
    // 1. Distinct ETags for same-size files when rhash is null.
    await archiveRepo(MODEL);
    const { secret } = await createToken("mirror", true);
    const dir = join(h.ctx.stores.default().path, "org", "model");
    const metaPath = join(dir, ".lmsafe.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as {
      files: Array<{ path: string; size: number; lfs: boolean; rhash: string | null }>;
    };
    await writeFile(join(dir, "a.txt"), "1234");
    await writeFile(join(dir, "b.txt"), "5678");
    meta.files.push(
      { path: "a.txt", size: 4, lfs: false, rhash: null },
      { path: "b.txt", size: 4, lfs: false, rhash: null },
    );
    await writeFile(metaPath, JSON.stringify(meta, null, 2));

    const headA = await fetch(`${base}/hf/${MODEL}/resolve/main/a.txt`, {
      method: "HEAD",
      headers: authHeader(secret),
    });
    const headB = await fetch(`${base}/hf/${MODEL}/resolve/main/b.txt`, {
      method: "HEAD",
      headers: authHeader(secret),
    });
    expect(headA.status).toBe(200);
    expect(headB.status).toBe(200);
    expect(headA.headers.get("etag")).not.toBe(headB.headers.get("etag"));
    expect(headA.headers.get("x-linked-etag")).toBe(headA.headers.get("etag"));
    expect(headB.headers.get("x-linked-etag")).toBe(headB.headers.get("etag"));

    // 2. Case-insensitive lookup returns canonical repo id; non-main tagged archive answers `main`.
    const mixed = "Qwen/Qwen2.5-7B";
    hub.setRepo(mixed, { sha: SHA1, files: { "config.json": configBuf } });
    const ar = await h.api<{ job: Job }>("POST", "/api/archives", {
      repoId: mixed,
      revision: "v1.0",
    });
    expect(ar.status).toBe(200);
    await h.waitFor(settled(mixed, "verify"));

    const ciInfo = await fetch(`${base}/hf/api/models/qwen/qwen2.5-7b/revision/main`, {
      headers: authHeader(secret),
    });
    expect(ciInfo.status).toBe(200);
    expect(await ciInfo.json()).toMatchObject({ id: mixed, sha: SHA1 });

    const ciTag = await fetch(`${base}/hf/api/models/qwen/qwen2.5-7b/revision/v1.0`, {
      headers: authHeader(secret),
    });
    expect(ciTag.status).toBe(200);
    await ciTag.text();

    const wrongTag = await fetch(`${base}/hf/api/models/qwen/qwen2.5-7b/revision/v2.0`, {
      headers: authHeader(secret),
    });
    expect(wrongTag.status).toBe(404);
    expect(wrongTag.headers.get("x-error-code")).toBe("RevisionNotFound");
    await wrongTag.text();

    const ciResolve = await fetch(`${base}/hf/qwen/qwen2.5-7b/resolve/main/config.json`, {
      headers: authHeader(secret),
    });
    expect(ciResolve.status).toBe(200);
    expect(Buffer.from(await ciResolve.arrayBuffer())).toEqual(configBuf);

    // 3. Two-segment repos named `resolve`, `tree`, and `revision` work across info, tree, and resolve.
    for (const special of ["acme/resolve", "acme/tree", "acme/revision"]) {
      hub.setRepo(special, {
        sha: SHA1,
        files: { "config.json": configBuf, "sub/a.txt": Buffer.from("ok") },
      });
      await archiveRepo(special);

      const sInfo = await fetch(`${base}/hf/api/models/${special}/revision/main`, {
        headers: authHeader(secret),
      });
      expect(sInfo.status, `info ${special}`).toBe(200);
      expect(await sInfo.json()).toMatchObject({ id: special, sha: SHA1 });

      const sTree = await fetch(`${base}/hf/api/models/${special}/tree/main?recursive=True`, {
        headers: authHeader(secret),
      });
      expect(sTree.status, `tree ${special}`).toBe(200);
      const treeEntries = (await sTree.json()) as Array<{ path: string }>;
      expect(treeEntries.map((e) => e.path).sort()).toEqual(["config.json", "sub/a.txt"]);

      const sResolve = await fetch(`${base}/hf/${special}/resolve/main/config.json`, {
        headers: authHeader(secret),
      });
      expect(sResolve.status, `resolve ${special}`).toBe(200);
      expect(Buffer.from(await sResolve.arrayBuffer())).toEqual(configBuf);
    }

    // 4. Datasets named `resolve` and repos with percent-encoded slash revisions + spaces in filenames.
    hub.setRepo("datasets/acme/resolve", {
      sha: SHA1,
      files: { "data.csv": Buffer.from("a,b\n") },
    });
    await archiveRepo("datasets/acme/resolve");
    const dsResolve = await fetch(`${base}/hf/datasets/acme/resolve/resolve/main/data.csv`, {
      headers: authHeader(secret),
    });
    expect(dsResolve.status).toBe(200);
    expect(await dsResolve.text()).toBe("a,b\n");

    const slashRevDir = join(h.ctx.config.archiveDir, "acme", "slash-rev");
    await mkdir(slashRevDir, { recursive: true });
    const spacedBuf = Buffer.from("spaced-bytes");
    await writeFile(join(slashRevDir, "my weights.bin"), spacedBuf);
    await writeMeta(slashRevDir, {
      version: 1,
      repoId: "acme/slash-rev",
      revision: "releases/v1",
      sha: SHA1,
      archivedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      fullSnapshot: true,
      pipelineTag: null,
      libraryName: null,
      files: [
        { path: "my weights.bin", size: spacedBuf.length, lfs: false, rhash: gitBlob(spacedBuf) },
      ],
      refetch: [],
    });
    const stores = (await h.api<{ stores: Array<{ id: string }> }>("GET", "/api/stores")).body
      .stores;
    await h.api("POST", `/api/stores/${stores[0]!.id}/import`, {});

    const revInfo = await fetch(`${base}/hf/api/models/acme/slash-rev/revision/releases%2Fv1`, {
      headers: authHeader(secret),
    });
    expect(revInfo.status).toBe(200);
    expect(await revInfo.json()).toMatchObject({ id: "acme/slash-rev", sha: SHA1 });

    const revFile = await fetch(
      `${base}/hf/acme/slash-rev/resolve/releases%2Fv1/my%20weights.bin`,
      { headers: authHeader(secret) },
    );
    expect(revFile.status).toBe(200);
    expect(Buffer.from(await revFile.arrayBuffer())).toEqual(spacedBuf);

    hub.repos.delete(mixed);
    hub.repos.delete("acme/resolve");
    hub.repos.delete("acme/tree");
    hub.repos.delete("acme/revision");
    hub.repos.delete("datasets/acme/resolve");
  });
});
