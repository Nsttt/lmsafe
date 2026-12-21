/**
 * A fake Hugging Face Hub for tests: the Hub API plus a separate CDN origin,
 * mirroring how real `/resolve/` URLs redirect LFS/Xet files to a CDN.
 *
 * The CDN supports Range and can inject faults (errors, stalls, ignored Range)
 * and records whether an Authorization header ever reached it.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A repo, keyed by our repo id: "owner/name" for models, "datasets/owner/name"
 * for datasets (the Hub answers with the bare id under /api/datasets).
 */
export interface FakeRepo {
  sha: string;
  files: Record<string, Buffer>;
  /** Override the canonical repo id returned by the Hub (simulates renames or casing changes). */
  canonicalId?: string;
  gated?: boolean;
  pipelineTag?: string;
  /** Hub tags, e.g. "task_categories:question-answering" on datasets. */
  tags?: Array<string>;
  /** Hub `safetensors` metadata for models: element count per dtype. */
  safetensors?: Record<string, number>;
}

const DATASET = "datasets/";
const isDataset = (id: string) => id.startsWith(DATASET);
const bare = (id: string) => (isDataset(id) ? id.slice(DATASET.length) : id);

export interface CdnFaults {
  /** Fail this many upcoming CDN requests with HTTP 500. */
  failNext?: number;
  /** Stall (stop sending, keep the socket open) after this many bytes, for the next N requests. */
  stallAfterBytes?: number;
  stallNext?: number;
  /** Ignore Range headers and always send the full file with 200. */
  ignoreRange?: boolean;
  /** Throttle: delay between 64 KiB writes (ms). */
  chunkDelayMs?: number;
}

/** Files of at least this size are served like LFS/Xet (via the CDN redirect). */
const LFS_THRESHOLD = 1024;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const gitBlob = (b: Buffer) =>
  createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");

export class FakeHub {
  repos = new Map<string, FakeRepo>();
  faults: CdnFaults = {};
  token = "hf_test_token";
  /** Bytes the CDN actually sent (to assert resume fetched only gaps). */
  cdnBytesSent = 0;
  cdnRequests = 0;
  hubRequests = 0;
  authLeakedToCdn = false;
  hub!: Server;
  cdn!: Server;
  hubUrl = "";
  cdnUrl = "";

  async start(): Promise<this> {
    this.hub = createServer((req, res) => this.#hub(req, res));
    this.cdn = createServer((req, res) => this.#cdn(req, res));
    await Promise.all([listen(this.hub), listen(this.cdn)]);
    this.hubUrl = `http://127.0.0.1:${(this.hub.address() as AddressInfo).port}`;
    this.cdnUrl = `http://127.0.0.1:${(this.cdn.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.hub.closeAllConnections();
    this.cdn.closeAllConnections();
    await Promise.all([close(this.hub), close(this.cdn)]);
  }

  setRepo(id: string, repo: FakeRepo) {
    this.repos.set(id, repo);
  }

  #authorized(req: IncomingMessage) {
    return req.headers.authorization === `Bearer ${this.token}`;
  }

  #hub(req: IncomingMessage, res: ServerResponse) {
    this.hubRequests++;
    const url = new URL(req.url ?? "/", this.hubUrl);
    const path = decodeURIComponent(url.pathname);

    if (path === "/api/models") {
      const q = (url.searchParams.get("search") ?? "").toLowerCase();
      const items = [...this.repos.entries()].flatMap(([id, r]) =>
        !isDataset(id) && id.toLowerCase().includes(q)
          ? [
              {
                id,
                downloads: 10,
                likes: 1,
                lastModified: "2026-01-01T00:00:00.000Z",
                pipeline_tag: r.pipelineTag,
                gated: r.gated ? "manual" : false,
                private: false,
              },
            ]
          : [],
      );
      return json(res, 200, items);
    }

    if (path === "/api/datasets") {
      const q = (url.searchParams.get("search") ?? "").toLowerCase();
      const filters = url.searchParams.getAll("filter");
      const items = [...this.repos.entries()].flatMap(([id, r]) =>
        isDataset(id) &&
        bare(id).toLowerCase().includes(q) &&
        filters.every((f) => (r.tags ?? []).includes(f))
          ? [
              {
                id: bare(id),
                downloads: 20,
                likes: 2,
                lastModified: "2026-01-01T00:00:00.000Z",
                gated: r.gated ? "manual" : false,
                private: false,
                tags: r.tags ?? [],
                mainSize: Object.values(r.files).reduce((n, b) => n + b.length, 0),
              },
            ]
          : [],
      );
      return json(res, 200, items);
    }

    const avatar = /^\/api\/(organizations|users)\/([^/]+)\/avatar$/.exec(path);
    if (avatar) {
      const owner = avatar[2]!;
      const known = [...this.repos.keys()].some((id) => bare(id).split("/")[0] === owner);
      if (avatar[1] === "organizations" && known) {
        return json(res, 200, { avatarUrl: `https://cdn-avatars.example/${owner}.png` });
      }
      return json(res, 404, { error: "not found" });
    }

    if (path === "/api/whoami-v2") {
      return this.#authorized(req) ? json(res, 200, { name: "tester" }) : json(res, 401, {});
    }

    const info = /^\/api\/(models|datasets)\/(.+)\/revision\/([^/]+)$/.exec(path);
    if (info) {
      const repo = this.repos.get(info[1] === "datasets" ? `${DATASET}${info[2]}` : info[2]!);
      if (!repo) {
        return json(res, 401, { error: "Repository not found" });
      }
      const siblings = Object.entries(repo.files).map(([rfilename, data]) =>
        data.length >= LFS_THRESHOLD
          ? {
              rfilename,
              size: data.length,
              blobId: gitBlob(Buffer.from(`pointer-${rfilename}`)),
              lfs: { sha256: sha256(data), size: data.length, pointerSize: 134 },
            }
          : { rfilename, size: data.length, blobId: gitBlob(data) },
      );
      return json(res, 200, {
        id: repo.canonicalId ? bare(repo.canonicalId) : info[2],
        sha: repo.sha,
        pipeline_tag: repo.pipelineTag,
        gated: repo.gated ? "manual" : false,
        siblings,
      });
    }

    const detail = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(path);
    if (detail) {
      const repo = this.repos.get(detail[1]!);
      if (!repo) {
        return json(res, 401, { error: "Repository not found" });
      }
      return json(res, 200, {
        id: detail[1],
        author: detail[1]!.split("/")[0],
        sha: repo.sha,
        downloads: 10,
        likes: 1,
        pipeline_tag: repo.pipelineTag,
        gated: repo.gated ? "manual" : false,
        tags: ["safetensors", "region:us", "license:mit", ...(repo.tags ?? [])],
        cardData: { license: "mit" },
        ...(repo.safetensors
          ? {
              safetensors: {
                parameters: repo.safetensors,
                total: Object.values(repo.safetensors).reduce((n, c) => n + c, 0),
              },
            }
          : null),
      });
    }

    const dsDetail = /^\/api\/datasets\/([^/]+\/[^/]+)$/.exec(path);
    if (dsDetail) {
      const repo = this.repos.get(`${DATASET}${dsDetail[1]}`);
      if (!repo) {
        return json(res, 401, { error: "Repository not found" });
      }
      return json(res, 200, {
        id: dsDetail[1],
        author: dsDetail[1]!.split("/")[0],
        sha: repo.sha,
        downloads: 20,
        likes: 2,
        gated: repo.gated ? "manual" : false,
        tags: [...(repo.tags ?? []), "region:us", "license:cc-by-4.0"],
        cardData: { license: "cc-by-4.0", pretty_name: "Test Corpus" },
      });
    }

    let resolve = /^\/(.+?)\/resolve\/([^/]+)\/(.+)$/.exec(path);
    if (resolve && !this.repos.has(resolve[1]!)) {
      const greedy = /^\/(.+)\/resolve\/([^/]+)\/(.+)$/.exec(path);
      if (greedy && this.repos.has(greedy[1]!)) {
        resolve = greedy;
      }
    }
    if (resolve) {
      const repo = this.repos.get(resolve[1]!);
      const file = repo?.files[resolve[3]!];
      const revision = resolve[2] === "main" ? repo?.sha : resolve[2];
      if (!repo || !file || revision !== repo.sha) {
        return json(res, 404, { error: "not found" });
      }
      if (repo.gated && !this.#authorized(req)) {
        return json(res, 401, { error: "gated" });
      }
      if (file.length >= LFS_THRESHOLD) {
        res.writeHead(302, {
          Location: `${this.cdnUrl}/cdn/${encodeURIComponent(resolve[1]!)}/${encodeURIComponent(resolve[3]!)}`,
        });
        return res.end();
      }
      return sendRange(req, res, file, this.faults, () => {});
    }

    json(res, 404, { error: "not found" });
  }

  #cdn(req: IncomingMessage, res: ServerResponse) {
    this.cdnRequests++;
    if (req.headers.authorization) {
      this.authLeakedToCdn = true;
    }
    const m = /^\/cdn\/([^/]+)\/([^/]+)$/.exec(new URL(req.url ?? "/", this.cdnUrl).pathname);
    const repo = m ? this.repos.get(decodeURIComponent(m[1]!)) : undefined;
    const file = m && repo ? repo.files[decodeURIComponent(m[2]!)] : undefined;
    if (!file) {
      return json(res, 404, { error: "not found" });
    }
    if (this.faults.failNext && this.faults.failNext > 0) {
      this.faults.failNext--;
      return json(res, 500, { error: "injected failure" });
    }
    sendRange(req, res, file, this.faults, (n) => {
      this.cdnBytesSent += n;
    });
  }
}

function sendRange(
  req: IncomingMessage,
  res: ServerResponse,
  file: Buffer,
  faults: CdnFaults,
  onSent: (n: number) => void,
) {
  let start = 0;
  let end = file.length - 1;
  let status = 200;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && !faults.ignoreRange) {
    start = Number(range[1]);
    end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
    if (start >= file.length) {
      res.writeHead(416, { "Content-Range": `bytes */${file.length}` });
      return res.end();
    }
    status = 206;
  }
  const body = file.subarray(start, end + 1);
  res.writeHead(status, {
    "Content-Length": body.length,
    "Accept-Ranges": "bytes",
    "Content-Type": "application/octet-stream",
    ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${file.length}` } : null),
  });

  let stallAt = Number.POSITIVE_INFINITY;
  if (faults.stallNext && faults.stallNext > 0 && faults.stallAfterBytes !== undefined) {
    faults.stallNext--;
    stallAt = faults.stallAfterBytes;
  }
  let offset = 0;
  const step = 64 * 1024;
  const pump = () => {
    if (res.destroyed) {
      return;
    }
    while (offset < body.length) {
      if (offset >= stallAt) {
        return;
      } // hang: never finish this response
      const n = Math.min(step, body.length - offset, stallAt - offset);
      const ok = res.write(body.subarray(offset, offset + n));
      onSent(n);
      offset += n;
      if (faults.chunkDelayMs) {
        setTimeout(pump, faults.chunkDelayMs);
        return;
      }
      if (!ok) {
        res.once("drain", pump);
        return;
      }
    }
    res.end();
  };
  pump();
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const listen = (s: Server) => new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

/** Deterministic pseudo-random bytes. */
export function bytes(n: number, seed = 1): Buffer {
  const b = Buffer.alloc(n);
  let x = seed * 2_654_435_761;
  for (let i = 0; i < n; i++) {
    x = (x * 1_103_515_245 + 12_345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
}
