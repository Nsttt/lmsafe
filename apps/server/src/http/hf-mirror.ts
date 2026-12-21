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
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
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

/** Test seam: runs after `loadArchivedRepo` and before `open`/`stat` in `/resolve/`. */
export interface HfMirrorHooks {
  beforeOpen: ((rel: string) => Promise<void> | void) | null;
}

export const hfMirrorHooks: HfMirrorHooks = { beforeOpen: null };

type MetaFile = ArchiveMeta["files"][number];

interface ArchivedRepo {
  dir: string;
  rootReal: string;
  meta: ArchiveMeta;
  /** Files queued for refetch or flagged damaged by verification: never served. */
  excluded: ReadonlySet<string>;
}

type LoadRepoResult =
  | { kind: "ok"; repo: ArchivedRepo }
  | { kind: "not_found" }
  | { kind: "committing" };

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
  if (!name || name.includes("/")) {
    return null;
  }
  if (owner !== undefined && (!owner || owner.includes("/"))) {
    return null;
  }
  if (owner === "datasets" || name === "datasets") {
    return null;
  }
  if (type === "model" && !owner && name === "api") {
    return null;
  }
  const bare = owner ? `${owner}/${name}` : name;
  const repoId = toRepoId(type, bare);
  if (repoType(repoId) !== type || !isValidRepoId(repoId)) {
    return null;
  }
  return repoId;
}

async function loadArchivedRepo(ctx: AppContext, repoId: string): Promise<LoadRepoResult> {
  const rec = findArchiveCaseInsensitive(ctx.db, repoId);
  if (!rec) {
    return { kind: "not_found" };
  }
  // Fast pre-check before touching live files. A commit can still start between
  // here and `open`/`stat`, so handlers call `isSnapshotUnchanged` again afterward.
  let planState: "staging" | "committing" | null;
  try {
    planState = (await readPlan(rec.path))?.state ?? null;
  } catch {
    // An unreadable plan cannot be assumed absent (see update-plan.ts): ask clients to retry.
    return { kind: "committing" };
  }
  if (planState === "committing" || rec.pendingUpdate?.state === "committing") {
    return { kind: "committing" };
  }
  const meta = await readMeta(rec.path);
  if (!meta || meta.repoId.toLowerCase() !== repoId.toLowerCase()) {
    return { kind: "not_found" };
  }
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

/**
 * Re-check `.lmsafe/update.json` and `.lmsafe.json` after opening or statting
 * live files. `commitPlan` writes `state: "committing"` before any rename and
 * deletes `update.json` only after atomically replacing `.lmsafe.json`. Reading
 * the plan first and `.lmsafe.json` second means any commit that replaced a
 * live file before `open`/`stat` is seen either as `committing` or as a changed
 * `sha`/`updatedAt`.
 */
async function isSnapshotUnchanged(repo: ArchivedRepo): Promise<boolean> {
  try {
    if ((await readPlan(repo.dir))?.state === "committing") {
      return false;
    }
  } catch {
    return false;
  }
  const meta = await readMeta(repo.dir);
  return meta !== null && meta.sha === repo.meta.sha && meta.updatedAt === repo.meta.updatedAt;
}

function revisionMatches(meta: ArchiveMeta, revision: string | undefined): boolean {
  // LMSafe holds one snapshot per repo: plain `hf download` asks for `main`, so
  // answer `main` even when the archive was pinned to a tag or commit SHA.
  if (revision === undefined || revision === "main") {
    return true;
  }
  return revision === meta.revision || revision === meta.sha;
}

/**
 * Resolve one tracked file path only when it is not excluded, passes `filePath`,
 * and its realpath stays confined inside the archive root without targeting `.lmsafe*`.
 */
async function resolveConfinedPath(repo: ArchivedRepo, file: MetaFile): Promise<string | null> {
  if (repo.excluded.has(file.path)) {
    return null;
  }
  let abs: string;
  try {
    abs = filePath(repo.dir, file.path);
  } catch {
    return null;
  }
  try {
    const fileReal = await realpath(abs);
    const rootPrefix = repo.rootReal.endsWith(sep) ? repo.rootReal : repo.rootReal + sep;
    if (!fileReal.startsWith(rootPrefix)) {
      return null;
    }
    // Refuse symlinks pointing to `.lmsafe.json` or `.lmsafe/*` inside the same archive dir.
    const relReal = fileReal.slice(rootPrefix.length).split(sep).join("/");
    filePath(repo.rootReal, relReal);
    return fileReal;
  } catch {
    return null;
  }
}

/** Stat one confined tracked file, requiring a regular file matching `file.size`. */
async function resolveReadyFile(
  repo: ArchivedRepo,
  file: MetaFile,
): Promise<{ abs: string; size: number } | null> {
  const fileReal = await resolveConfinedPath(repo, file);
  if (!fileReal) {
    return null;
  }
  try {
    const st = await stat(fileReal);
    if (!st.isFile() || st.size !== file.size) {
      return null;
    }
    return { abs: fileReal, size: st.size };
  } catch {
    return null;
  }
}

/**
 * Open one confined tracked file and verify its size via `fstat` on the open handle
 * so any later rename cannot swap the bytes read from `fh`.
 */
async function openReadyFile(
  repo: ArchivedRepo,
  file: MetaFile,
): Promise<{ fh: FileHandle; size: number } | null> {
  const fileReal = await resolveConfinedPath(repo, file);
  if (!fileReal) {
    return null;
  }
  let fh: FileHandle | null = null;
  try {
    fh = await open(fileReal, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size !== file.size) {
      await fh.close();
      return null;
    }
    return { fh, size: st.size };
  } catch {
    await fh?.close().catch(() => {});
    return null;
  }
}

async function readyFilesFor(
  repo: ArchivedRepo,
  candidates: ReadonlyArray<MetaFile> = repo.meta.files,
): Promise<Array<MetaFile>> {
  if (candidates.length === 0) {
    return [];
  }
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
      : null),
  };
}

export type ByteRangeResult =
  | { kind: "none" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

/**
 * Parse a single HTTP byte-range header per RFC 9110 §14.1.2.
 * Unrecognized units, multi-ranges, or syntactically invalid values return
 * `"none"` so the caller serves the full 200 representation.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRangeResult {
  if (!header) {
    return { kind: "none" };
  }
  const unit = /^bytes=(.+)$/i.exec(header.trim());
  if (!unit) {
    return { kind: "none" };
  }
  const spec = unit[1]!.trim();
  if (spec.includes(",")) {
    return { kind: "none" };
  }
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) {
    return { kind: "none" };
  }
  if (size <= 0) {
    return { kind: "unsatisfiable" };
  }

  const [, startStr, endStr] = match;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "unsatisfiable" };
    }
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= size) {
    return { kind: "unsatisfiable" };
  }
  if (!endStr) {
    return { kind: "range", start, end: size - 1 };
  }
  const reqEnd = Number(endStr);
  if (Number.isNaN(reqEnd) || reqEnd < start) {
    return { kind: "unsatisfiable" };
  }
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

function decodeRawTail(
  rawUrl: string,
  prefix: string,
  stripTrailingSlash = true,
): Array<string> | "malformed" {
  const rawPath = rawUrl.split("?", 1)[0] ?? "";
  if (!rawPath.startsWith(prefix)) {
    return [];
  }
  let tail = rawPath.slice(prefix.length);
  if (stripTrailingSlash && tail.endsWith("/")) {
    tail = tail.slice(0, -1);
  }
  if (!tail) {
    return [];
  }
  const rawSegs = tail.split("/");
  const out: Array<string> = [];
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
    if (!repoId) {
      return hubNotFound(reply, "RepoNotFound", "Repository not found");
    }

    const loaded = await loadArchivedRepo(ctx, repoId);
    if (loaded.kind === "committing") {
      return hubCommitting(reply);
    }
    if (loaded.kind === "not_found") {
      return hubNotFound(reply, "RepoNotFound", "Repository not found");
    }
    const { repo } = loaded;
    if (!revisionMatches(repo.meta, revision)) {
      return hubNotFound(reply, "RevisionNotFound", "Revision not found");
    }

    const ready = await readyFilesFor(repo);
    if (!(await isSnapshotUnchanged(repo))) {
      return hubCommitting(reply);
    }
    const bareId = bareRepoId(repo.meta.repoId);
    return {
      _id: bareId,
      id: bareId,
      sha: repo.meta.sha,
      private: false,
      gated: false,
      disabled: false,
      ...(repo.meta.pipelineTag ? { pipeline_tag: repo.meta.pipelineTag } : null),
      ...(repo.meta.libraryName ? { library_name: repo.meta.libraryName } : null),
      lastModified: repo.meta.updatedAt,
      tags: [],
      siblings: ready.map((f) => ({
        rfilename: f.path,
        size: f.size,
        ...(!f.lfs && f.rhash ? { blobId: f.rhash } : null),
        ...(f.lfs && f.rhash
          ? { lfs: { sha256: f.rhash, size: f.size, pointerSize: LFS_POINTER_SIZE } }
          : null),
      })),
    };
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
      if (segs === "malformed") {
        return reply.code(400).send({ error: "Bad request" });
      }
      if (segs.length === 0) {
        return reply.code(404).send({ error: "Not found" });
      }

      const q = (req.query ?? {}) as { recursive?: string };

      if (segs.length === 1) {
        return sendRepoInfo(reply, type, undefined, segs[0]!, undefined);
      }
      if (segs.length === 2) {
        return sendRepoInfo(reply, type, segs[0], segs[1]!, undefined);
      }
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

  /**
   * Dispatch `/hf/<repo>/resolve/<revision>/<path>` and
   * `/hf/datasets/<repo>/resolve/<revision>/<path>` by decoded segment shape,
   * matching the `/hf/api/*` dispatcher so repos named `resolve`, legacy
   * single-segment ids, and percent-encoded revisions all resolve consistently.
   */
  app.route({
    method: ["GET", "HEAD"],
    url: `${HF_PREFIX}/*`,
    handler: async (req, reply) => {
      const segs = decodeRawTail(req.url, `${HF_PREFIX}/`, false);
      if (segs === "malformed") {
        return reply.code(400).send({ error: "Bad request" });
      }
      if (segs.length < 4 || segs[0] === "api") {
        return reply.code(404).send({ error: "Not found" });
      }

      const isDataset = segs[0] === "datasets";
      const type: RepoType = isDataset ? "dataset" : "model";
      const rest = isDataset ? segs.slice(1) : segs;

      let loaded: LoadRepoResult;
      let revision: string;
      let fileSegs: Array<string>;

      if (rest.length >= 5 && rest[1] === "resolve" && rest[2] === "resolve") {
        // Ambiguous `<owner>/resolve/resolve/<rev>/<file>` vs legacy `<name>/resolve/resolve/<file>`.
        const singleId = parseRepoId(type, undefined, rest[0]!);
        const single = singleId
          ? await loadArchivedRepo(ctx, singleId)
          : ({ kind: "not_found" } as const);
        if (single.kind !== "not_found") {
          loaded = single;
          revision = rest[2]!;
          fileSegs = rest.slice(3);
        } else {
          const twoId = parseRepoId(type, rest[0], "resolve");
          loaded = twoId ? await loadArchivedRepo(ctx, twoId) : { kind: "not_found" };
          revision = rest[3]!;
          fileSegs = rest.slice(4);
        }
      } else if (rest.length >= 5 && rest[2] === "resolve") {
        const twoId = parseRepoId(type, rest[0], rest[1]!);
        loaded = twoId ? await loadArchivedRepo(ctx, twoId) : { kind: "not_found" };
        revision = rest[3]!;
        fileSegs = rest.slice(4);
      } else if (rest.length >= 4 && rest[1] === "resolve") {
        const singleId = parseRepoId(type, undefined, rest[0]!);
        loaded = singleId ? await loadArchivedRepo(ctx, singleId) : { kind: "not_found" };
        revision = rest[2]!;
        fileSegs = rest.slice(3);
      } else {
        return reply.code(404).send({ error: "Not found" });
      }

      return sendResolveFile(req, reply, loaded, revision, fileSegs.join("/"));
    },
  });
}

async function sendTree(
  reply: FastifyReply,
  loaded: LoadRepoResult,
  revision: string,
  subSegs: Array<string>,
  recursiveQuery: string | undefined,
) {
  if (loaded.kind === "committing") {
    return hubCommitting(reply);
  }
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
  if (!(await isSnapshotUnchanged(repo))) {
    return hubCommitting(reply);
  }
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

async function sendResolveFile(
  req: FastifyRequest,
  reply: FastifyReply,
  loaded: LoadRepoResult,
  revision: string,
  rel: string,
) {
  if (loaded.kind === "committing") {
    return hubCommitting(reply);
  }
  if (loaded.kind === "not_found") {
    return hubNotFound(reply, "RepoNotFound", "Repository not found");
  }
  const { repo } = loaded;
  if (!revisionMatches(repo.meta, revision)) {
    return hubNotFound(reply, "RevisionNotFound", "Revision not found");
  }

  if (!rel) {
    return hubNotFound(reply, "EntryNotFound", "File not found");
  }
  // Throws UnsafePathError (400) for traversal, `.lmsafe.json`, `.lmsafe/*`, etc.
  filePath(repo.dir, rel);

  const metaFile = repo.meta.files.find((f) => f.path === rel);
  if (!metaFile) {
    return hubNotFound(reply, "EntryNotFound", "File not found");
  }

  await hfMirrorHooks.beforeOpen?.(metaFile.path);

  const setFileHeaders = (size: number) => {
    // Per-file unique ETag fallback when rhash is null, so same-size files in one
    // commit never collide in huggingface_hub's ETag-keyed blob cache.
    const rawTag =
      metaFile.rhash && SAFE_HEADER_TOKEN.test(metaFile.rhash)
        ? metaFile.rhash
        : createHash("sha256").update(`${repo.meta.sha}\0${metaFile.path}\0${size}`).digest("hex");
    const etag = `"${rawTag}"`;

    reply
      .header("Accept-Ranges", "bytes")
      .header("X-Repo-Commit", repo.meta.sha)
      .header("ETag", etag)
      .header("X-Linked-Etag", etag)
      .header("X-Linked-Size", String(size))
      .header("Cache-Control", "private, no-store");
  };

  if (req.method === "HEAD") {
    const ready = await resolveReadyFile(repo, metaFile);
    if (!(await isSnapshotUnchanged(repo))) {
      return hubCommitting(reply);
    }
    if (!ready) {
      return hubNotFound(reply, "EntryNotFound", "File not found");
    }

    setFileHeaders(ready.size);
    reply
      .header("Content-Type", "application/octet-stream")
      .header("Content-Length", String(ready.size));
    return reply.code(200).send();
  }

  const opened = await openReadyFile(repo, metaFile);
  if (!(await isSnapshotUnchanged(repo))) {
    await opened?.fh.close().catch(() => {});
    return hubCommitting(reply);
  }
  if (!opened) {
    return hubNotFound(reply, "EntryNotFound", "File not found");
  }

  const closeOpened = () => opened.fh.close().catch(() => {});
  let parsed: ByteRangeResult;
  try {
    setFileHeaders(opened.size);
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    parsed = parseByteRange(rangeHeader, opened.size);
  } catch (error) {
    await closeOpened();
    throw error;
  }
  if (parsed.kind === "unsatisfiable") {
    await closeOpened();
    reply.header("Content-Range", `bytes */${opened.size}`);
    return reply.code(416).send();
  }

  reply.header("Content-Type", "application/octet-stream");

  if (parsed.kind === "none" && opened.size === 0) {
    await closeOpened();
    reply.header("Content-Length", "0");
    return reply.code(200).send(Buffer.alloc(0));
  }

  const start = parsed.kind === "range" ? parsed.start : 0;
  const end = parsed.kind === "range" ? parsed.end : opened.size - 1;
  const length = end - start + 1;
  if (parsed.kind === "range") {
    reply.header("Content-Range", `bytes ${start}-${end}/${opened.size}`);
  }
  reply.header("Content-Length", String(length));
  // Stream from the already-opened handle so any concurrent rename cannot swap
  // the bytes under the validated snapshot headers. Always pass an explicit `end`
  // so Node's ReadStream emits EOF with the final bytes without an extra read().
  let stream: ReturnType<typeof opened.fh.createReadStream>;
  try {
    stream = opened.fh.createReadStream({ start, end, autoClose: true });
  } catch (error) {
    await closeOpened();
    throw error;
  }
  // The stream owns the handle from here and closes it when it ends or is destroyed.
  reply.raw.once("close", () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  return reply.code(parsed.kind === "range" ? 206 : 200).send(stream);
}
