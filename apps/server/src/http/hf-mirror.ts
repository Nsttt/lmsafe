/**
 * Read-only Hugging Face Hub-compatible mirror mounted at `/hf`.
 *
 * Serves ONLY already-archived repositories straight from LMSafe's local
 * stores: never proxies to huggingface.co, never reads or leaks LMSafe's
 * upstream HF token, and never exposes `.lmsafe.json`, `.lmsafe/*`,
 * unverified/refetch files, or files outside an archive's real directory.
 *
 * Authentication (Settings API tokens only, never cookies or MCP OAuth grants)
 * and method checks (GET/HEAD/OPTIONS only) are enforced in `app.ts` for `/hf`
 * and `/hf/*`.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import { bareRepoId, isValidRepoId, type RepoType, repoType, toRepoId } from "@lmsafe/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../context.ts";
import { type ArchiveMeta, filePath, readMeta } from "../fs/archive-dir.ts";
import { readPlan } from "../fs/update-plan.ts";
import { findArchiveCaseInsensitive } from "../services/archive-rows.ts";

export const HF_PREFIX = "/hf";

const LFS_POINTER_SIZE = 134;
const STAT_CONCURRENCY = 16;
const SAFE_HEADER_TOKEN = /^[A-Za-z0-9._-]+$/;

type MetaFile = ArchiveMeta["files"][number];

interface ArchivedRepo {
  dir: string;
  rootReal: string;
  meta: ArchiveMeta;
  /** Files queued for refetch or flagged damaged by verification: never served. */
  excluded: ReadonlySet<string>;
}

type LoadRepoResult =
  { kind: "ok"; repo: ArchivedRepo } | { kind: "not_found" } | { kind: "committing" };

/** True when a matched route or raw request path targets `/hf` or `/hf/*`. */
export function isHfMirrorPath(route: string | undefined, rawPath: string): boolean {
  return (
    route === HF_PREFIX ||
    (route?.startsWith(`${HF_PREFIX}/`) ?? false) ||
    rawPath === HF_PREFIX ||
    rawPath.startsWith(`${HF_PREFIX}/`)
  );
}

/**
 * Turn validated single-segment route params into an LMSafe repo id
 * (`owner/name`, `name`, `datasets/owner/name`, or `datasets/name`), refusing
 * encoded slashes or reserved roots that could cross repo kinds.
 */
function parseRepoId(type: RepoType, owner: string | undefined, name: string): string | null {
  if (!name || name.includes("/")) return null;
  if (owner !== undefined && (!owner || owner.includes("/"))) return null;
  if (owner === "datasets" || name === "datasets") return null;
  if (type === "model" && !owner && name === "api") return null;
  const bare = owner ? `${owner}/${name}` : name;
  const repoId = toRepoId(type, bare);
  if (repoType(repoId) !== type || !isValidRepoId(repoId)) return null;
  return repoId;
}

async function loadArchivedRepo(ctx: AppContext, repoId: string): Promise<LoadRepoResult> {
  const rec = findArchiveCaseInsensitive(ctx.db, repoId);
  if (!rec) return { kind: "not_found" };
  // Read `.lmsafe.json` first, then check `.lmsafe/update.json`: `commitPlan` writes
  // `state: "committing"` before touching any live file and removes the plan only after
  // writing the new `.lmsafe.json`, so this ordering cannot pair old metadata with new bytes.
  const meta = await readMeta(rec.path);
  let planState: "staging" | "committing" | null = null;
  try {
    planState = (await readPlan(rec.path))?.state ?? null;
  } catch {
    // An unreadable plan cannot be assumed absent (see update-plan.ts): ask clients to retry.
    return { kind: "committing" };
  }
  if (planState === "committing" || rec.pendingUpdate?.state === "committing") {
    return { kind: "committing" };
  }
  if (!meta || meta.repoId.toLowerCase() !== repoId.toLowerCase()) return { kind: "not_found" };
  let rootReal: string;
  try {
    rootReal = await realpath(rec.path);
  } catch {
    return { kind: "not_found" };
  }
  return {
    kind: "ok",
    repo: {
      dir: rec.path,
      rootReal,
      meta,
      excluded: new Set([...meta.refetch, ...rec.badFiles]),
    },
  };
}

function revisionMatches(meta: ArchiveMeta, revision: string | undefined): boolean {
  // LMSafe holds one snapshot per repo: plain `hf download` asks for `main`, so
  // answer `main` even when the archive was pinned to a tag or commit SHA.
  if (revision === undefined || revision === "main") return true;
  return revision === meta.revision || revision === meta.sha;
}

/**
 * Resolve one tracked file on disk only when it is complete (not queued for
 * refetch, not flagged damaged in `badFiles`, regular file matching `file.size`),
 * passes `filePath`, and its realpath stays confined inside the archive root
 * without targeting `.lmsafe*`.
 */
async function resolveReadyFile(
  repo: ArchivedRepo,
  file: MetaFile,
): Promise<{ abs: string; size: number } | null> {
  if (repo.excluded.has(file.path)) return null;
  let abs: string;
  try {
    abs = filePath(repo.dir, file.path);
  } catch {
    return null;
  }
  try {
    const fileReal = await realpath(abs);
    const rootPrefix = repo.rootReal.endsWith(sep) ? repo.rootReal : repo.rootReal + sep;
    if (!fileReal.startsWith(rootPrefix)) return null;
    // Refuse symlinks pointing to `.lmsafe.json` or `.lmsafe/*` inside the same archive dir.
    const relReal = fileReal.slice(rootPrefix.length).split(sep).join("/");
    filePath(repo.rootReal, relReal);
    const st = await stat(fileReal);
    if (!st.isFile() || st.size !== file.size) return null;
    return { abs: fileReal, size: st.size };
  } catch {
    return null;
  }
}

async function readyFilesFor(
  repo: ArchivedRepo,
  candidates: readonly MetaFile[] = repo.meta.files,
): Promise<MetaFile[]> {
  if (candidates.length === 0) return [];
  const flags = new Array<boolean>(candidates.length).fill(false);
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const i = next++;
      flags[i] = (await resolveReadyFile(repo, candidates[i]!)) !== null;
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, candidates.length) }, worker));
  return candidates.filter((_, i) => flags[i]);
}

function comparePath(a: { path: string }, b: { path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function toTreeFile(f: MetaFile, commitSha: string) {
  return {
    type: "file" as const,
    oid: f.rhash ?? commitSha,
    size: f.size,
    path: f.path,
    ...(f.lfs && f.rhash
      ? { lfs: { oid: f.rhash, size: f.size, pointerSize: LFS_POINTER_SIZE } }
      : {}),
  };
}

export type ByteRangeResult =
  { kind: "none" } | { kind: "unsatisfiable" } | { kind: "range"; start: number; end: number };

/**
 * Parse a single HTTP byte-range header per RFC 9110 §14.1.2.
 * Unrecognized units, multi-ranges, or syntactically invalid values return
 * `"none"` so the caller serves the full 200 representation.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRangeResult {
  if (!header) return { kind: "none" };
  const unit = /^bytes=(.+)$/i.exec(header.trim());
  if (!unit) return { kind: "none" };
  const spec = unit[1]!.trim();
  if (spec.includes(",")) return { kind: "none" };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) return { kind: "none" };
  if (size <= 0) return { kind: "unsatisfiable" };

  const [, startStr, endStr] = match;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= size) return { kind: "unsatisfiable" };
  if (!endStr) return { kind: "range", start, end: size - 1 };
  const reqEnd = Number(endStr);
  if (Number.isNaN(reqEnd) || reqEnd < start) return { kind: "unsatisfiable" };
  return { kind: "range", start, end: Math.min(reqEnd, size - 1) };
}

function hubNotFound(
  reply: FastifyReply,
  code: "RepoNotFound" | "RevisionNotFound" | "EntryNotFound",
  error: string,
) {
  return reply.header("X-Error-Code", code).code(404).send({ error });
}

function hubCommitting(reply: FastifyReply) {
  return reply
    .header("Retry-After", "2")
    .code(503)
    .send({ error: "Archive update is committing; retry shortly" });
}

interface RepoParams {
  owner?: string;
  name: string;
  revision?: string;
  "*"?: string;
}

function decodeRawTail(rawUrl: string, prefix: string): string[] | "malformed" {
  const rawPath = rawUrl.split("?", 1)[0] ?? "";
  if (!rawPath.startsWith(prefix)) return [];
  let tail = rawPath.slice(prefix.length);
  if (tail.endsWith("/")) tail = tail.slice(0, -1);
  if (!tail) return [];
  const rawSegs = tail.split("/");
  const out: string[] = [];
  for (const s of rawSegs) {
    try {
      out.push(decodeURIComponent(s));
    } catch {
      return "malformed";
    }
  }
  return out;
}

export function registerHfMirror(app: FastifyInstance, ctx: AppContext): void {
  // ------------------------------------------------------------------ whoami

  app.get(`${HF_PREFIX}/api/whoami-v2`, async (req, reply) => {
    const token = req.apiToken;
    if (!token) {
      reply.header("WWW-Authenticate", "Bearer");
      return reply.code(401).send({ error: "Unauthorized" });
    }
    return {
      type: "user",
      name: token.name,
      auth: {
        type: "access_token",
        accessToken: {
          displayName: token.name,
          role: "read",
        },
      },
    };
  });

  // ----------------------------------------------- repo metadata & repo tree

  async function sendRepoInfo(
    reply: FastifyReply,
    type: RepoType,
    owner: string | undefined,
    name: string,
    revision: string | undefined,
  ) {
    const repoId = parseRepoId(type, owner, name);
    if (!repoId) return hubNotFound(reply, "RepoNotFound", "Repository not found");

    const loaded = await loadArchivedRepo(ctx, repoId);
    if (loaded.kind === "committing") return hubCommitting(reply);
    if (loaded.kind === "not_found") {
      return hubNotFound(reply, "RepoNotFound", "Repository not found");
    }
    const { repo } = loaded;
    if (!revisionMatches(repo.meta, revision)) {
      return hubNotFound(reply, "RevisionNotFound", "Revision not found");
    }

    const ready = await readyFilesFor(repo);
    const bareId = bareRepoId(repo.meta.repoId);
    return {
      _id: bareId,
      id: bareId,
      sha: repo.meta.sha,
      private: false,
      gated: false,
      disabled: false,
      ...(repo.meta.pipelineTag ? { pipeline_tag: repo.meta.pipelineTag } : {}),
      ...(repo.meta.libraryName ? { library_name: repo.meta.libraryName } : {}),
      lastModified: repo.meta.updatedAt,
      tags: [],
      siblings: ready.map((f) => ({
        rfilename: f.path,
        size: f.size,
        ...(!f.lfs && f.rhash ? { blobId: f.rhash } : {}),
        ...(f.lfs && f.rhash
          ? { lfs: { sha256: f.rhash, size: f.size, pointerSize: LFS_POINTER_SIZE } }
          : {}),
      })),
    };
  }

  async function sendTree(
    reply: FastifyReply,
    loaded: LoadRepoResult,
    revision: string,
    subSegs: string[],
    recursiveQuery: string | undefined,
  ) {
    if (loaded.kind === "committing") return hubCommitting(reply);
    if (loaded.kind === "not_found") {
      return hubNotFound(reply, "RepoNotFound", "Repository not found");
    }
    const { repo } = loaded;
    if (!revisionMatches(repo.meta, revision)) {
      return hubNotFound(reply, "RevisionNotFound", "Revision not found");
    }

    const subpath = subSegs.join("/");
    if (subpath) {
      // Throws UnsafePathError (400) for traversal or `.lmsafe*` subpaths.
      filePath(repo.dir, subpath);
    }

    const prefix = subpath ? `${subpath}/` : "";
    const candidates = prefix
      ? repo.meta.files.filter((f) => f.path.startsWith(prefix))
      : repo.meta.files;
    const ready = await readyFilesFor(repo, candidates);
    if (subpath && ready.length === 0) {
      return hubNotFound(reply, "EntryNotFound", "Path not found");
    }

    // Pre-1.0 huggingface_hub (requests-based) sends `recursive=True` with a capital T.
    const recursive = /^(true|1)$/i.test(recursiveQuery ?? "");
    if (recursive) {
      return ready.map((f) => toTreeFile(f, repo.meta.sha)).sort(comparePath);
    }

    const dirs = new Set<string>();
    const entries: Array<
      ReturnType<typeof toTreeFile> | { type: "directory"; oid: string; path: string }
    > = [];
    for (const f of ready) {
      const rest = f.path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        entries.push(toTreeFile(f, repo.meta.sha));
      } else {
        dirs.add(`${prefix}${rest.slice(0, slash)}`);
      }
    }
    for (const dirRel of dirs) {
      entries.push({ type: "directory", oid: repo.meta.sha, path: dirRel });
    }
    entries.sort(comparePath);
    return entries;
  }

  /**
   * Dispatch `/hf/api/models/*` and `/hf/api/datasets/*` by segment shape rather
   * than competing static/param routes, so two-segment repos named `revision`,
   * `tree`, or `resolve` work alongside legacy single-segment repo ids.
   */
  for (const [segment, type] of [
    ["models", "model"],
    ["datasets", "dataset"],
  ] as const) {
    const prefix = `${HF_PREFIX}/api/${segment}/`;
    app.get(`${prefix}*`, async (req, reply) => {
      const segs = decodeRawTail(req.url, prefix);
      if (segs === "malformed") return reply.code(400).send({ error: "Bad request" });
      if (segs.length === 0) return reply.code(404).send({ error: "Not found" });

      const q = (req.query ?? {}) as { recursive?: string };

      if (segs.length === 1) return sendRepoInfo(reply, type, undefined, segs[0]!, undefined);
      if (segs.length === 2) return sendRepoInfo(reply, type, segs[0], segs[1]!, undefined);
      if (segs.length === 3 && segs[1] === "revision") {
        return sendRepoInfo(reply, type, undefined, segs[0]!, segs[2]);
      }
      if (segs.length === 4 && segs[2] === "revision") {
        return sendRepoInfo(reply, type, segs[0], segs[1]!, segs[3]);
      }

      // Tree routes: `[owner, name, "tree", rev, ...sub]` or `[name, "tree", rev, ...sub]`.
      if (segs.length >= 4 && segs[1] === "tree" && segs[2] === "tree") {
        // Ambiguous `<owner>/tree/tree/<rev>` vs legacy `<name>/tree/tree/<sub...>`.
        const singleId = parseRepoId(type, undefined, segs[0]!);
        const single = singleId
          ? await loadArchivedRepo(ctx, singleId)
          : ({ kind: "not_found" } as const);
        if (single.kind !== "not_found") {
          return sendTree(reply, single, segs[2]!, segs.slice(3), q.recursive);
        }
        const twoId = parseRepoId(type, segs[0], "tree");
        const two = twoId ? await loadArchivedRepo(ctx, twoId) : ({ kind: "not_found" } as const);
        return sendTree(reply, two, segs[3]!, segs.slice(4), q.recursive);
      }
      if (segs.length >= 4 && segs[2] === "tree") {
        const twoId = parseRepoId(type, segs[0], segs[1]!);
        const two = twoId ? await loadArchivedRepo(ctx, twoId) : ({ kind: "not_found" } as const);
        return sendTree(reply, two, segs[3]!, segs.slice(4), q.recursive);
      }
      if (segs.length >= 3 && segs[1] === "tree") {
        const singleId = parseRepoId(type, undefined, segs[0]!);
        const single = singleId
          ? await loadArchivedRepo(ctx, singleId)
          : ({ kind: "not_found" } as const);
        return sendTree(reply, single, segs[2]!, segs.slice(3), q.recursive);
      }

      return reply.code(404).send({ error: "Not found" });
    });
  }

  // ----------------------------------------------------------- file resolve

  const handleResolve = (type: RepoType) => async (req: FastifyRequest, reply: FastifyReply) => {
    const p = req.params as RepoParams;
    let revision = p.revision;
    let rel = p["*"] ?? "";
    const repoId = parseRepoId(type, p.owner, p.name);
    let loaded: LoadRepoResult = repoId
      ? await loadArchivedRepo(ctx, repoId)
      : { kind: "not_found" };

    // find-my-way prefers static segments, so `/<owner>/resolve/resolve/<rev>/<path>`
    // matches `/:name/resolve/:revision/*` with `revision === "resolve"`. Fall back to `<owner>/resolve`.
    if (loaded.kind === "not_found" && !p.owner && revision === "resolve" && rel) {
      const slash = rel.indexOf("/");
      if (slash > 0 && slash < rel.length - 1) {
        const altRev = rel.slice(0, slash);
        const altRel = rel.slice(slash + 1);
        const altId = parseRepoId(type, p.name, "resolve");
        if (altId) {
          const alt = await loadArchivedRepo(ctx, altId);
          if (alt.kind !== "not_found") {
            loaded = alt;
            revision = altRev;
            rel = altRel;
          }
        }
      }
    }

    if (loaded.kind === "committing") return hubCommitting(reply);
    if (loaded.kind === "not_found") {
      return hubNotFound(reply, "RepoNotFound", "Repository not found");
    }
    const { repo } = loaded;
    if (!revisionMatches(repo.meta, revision)) {
      return hubNotFound(reply, "RevisionNotFound", "Revision not found");
    }

    if (!rel) return hubNotFound(reply, "EntryNotFound", "File not found");
    // Throws UnsafePathError (400) for traversal, `.lmsafe.json`, `.lmsafe/*`, etc.
    filePath(repo.dir, rel);

    const metaFile = repo.meta.files.find((f) => f.path === rel);
    if (!metaFile) return hubNotFound(reply, "EntryNotFound", "File not found");

    const ready = await resolveReadyFile(repo, metaFile);
    if (!ready) return hubNotFound(reply, "EntryNotFound", "File not found");

    // Per-file unique ETag fallback when rhash is null, so same-size files in one
    // commit never collide in huggingface_hub's ETag-keyed blob cache.
    const rawTag =
      metaFile.rhash && SAFE_HEADER_TOKEN.test(metaFile.rhash)
        ? metaFile.rhash
        : createHash("sha256")
            .update(`${repo.meta.sha}\0${metaFile.path}\0${ready.size}`)
            .digest("hex");
    const etag = `"${rawTag}"`;

    reply
      .header("Accept-Ranges", "bytes")
      .header("X-Repo-Commit", repo.meta.sha)
      .header("ETag", etag)
      .header("X-Linked-Etag", etag)
      .header("X-Linked-Size", String(ready.size))
      .header("Cache-Control", "private, no-store");

    if (req.method === "HEAD") {
      reply
        .header("Content-Type", "application/octet-stream")
        .header("Content-Length", String(ready.size));
      return reply.code(200).send();
    }

    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const parsed = parseByteRange(rangeHeader, ready.size);
    if (parsed.kind === "unsatisfiable") {
      reply.header("Content-Range", `bytes */${ready.size}`);
      return reply.code(416).send();
    }

    reply.header("Content-Type", "application/octet-stream");

    if (parsed.kind === "none" && ready.size === 0) {
      reply.header("Content-Length", "0");
      return reply.code(200).send(Buffer.alloc(0));
    }

    const start = parsed.kind === "range" ? parsed.start : 0;
    const end = parsed.kind === "range" ? parsed.end : ready.size - 1;
    const length = end - start + 1;
    if (parsed.kind === "range") {
      reply.header("Content-Range", `bytes ${start}-${end}/${ready.size}`);
    }
    reply.header("Content-Length", String(length));
    // Always pass an explicit `end` so Node's ReadStream emits EOF with the final
    // bytes instead of issuing an extra read() syscall after Content-Length is sent.
    const stream = createReadStream(ready.abs, { start, end });
    reply.raw.once("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    return reply.code(parsed.kind === "range" ? 206 : 200).send(stream);
  };

  for (const [url, type] of [
    [`${HF_PREFIX}/:owner/:name/resolve/:revision/*`, "model"],
    [`${HF_PREFIX}/:name/resolve/:revision/*`, "model"],
    [`${HF_PREFIX}/datasets/:owner/:name/resolve/:revision/*`, "dataset"],
    [`${HF_PREFIX}/datasets/:name/resolve/:revision/*`, "dataset"],
  ] as const) {
    app.route({
      method: ["GET", "HEAD"],
      url,
      handler: handleResolve(type),
    });
  }
}
