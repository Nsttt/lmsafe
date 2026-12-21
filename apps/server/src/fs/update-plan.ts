/**
 * Updates that move an archive to a newer commit all at once.
 *
 * `.lmsafe/update.json` (the plan) holds the target `.lmsafe.json`, the files to
 * fetch and the files to drop. It goes through two states:
 *
 *   staging     Fetched files download into `.lmsafe/parts` and land, complete, in
 *               `.lmsafe/staged`. The live files and `.lmsafe.json` stay at the old
 *               commit, so the archive stays usable and consistent. Cancelling drops
 *               the staging (`discardPlan`); the archive never moved.
 *   committing  Written (fsynced) before the first rename. From then on the commit
 *               only goes forward: staged files are renamed over the live ones,
 *               removed files are deleted, the new `.lmsafe.json` is written and the
 *               plan deleted. Each step is idempotent, so running `commitPlan` again
 *               finishes a commit cut short by a crash or an I/O error. Going back is
 *               not possible once a rename has replaced an old file.
 *
 * Renames stay inside the model dir, so they never cross filesystems.
 */
import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  ArchiveMeta,
  filePath,
  INTERNAL_DIR,
  isFilePresent,
  partPath,
  readMeta,
  writeMeta,
} from "./archive-dir.ts";
import {
  atomicWrite,
  exists,
  pruneEmptyDirs,
  removeEmptyDirs,
  removeEmptyTree,
  syncDir,
  walkFiles,
} from "./util.ts";

export const UpdatePlan = z.object({
  version: z.literal(1),
  state: z.enum(["staging", "committing"]),
  createdAt: z.string(),
  /** The `.lmsafe.json` the archive gets at commit. */
  meta: ArchiveMeta,
  /** Files of `meta` to download into staging (new, changed or missing). */
  fetch: z.array(z.string()),
  /** Live files that are not part of `meta` and go at commit. */
  remove: z.array(z.string()),
  /** Staged files whose content matched the Hub's hash: path to digest. */
  verified: z.record(z.string(), z.string()).default({}),
  /** Committing: obsolete files are already deleted (never delete twice). */
  removed: z.boolean().default(false),
});
export type UpdatePlan = z.infer<typeof UpdatePlan>;

type MetaFile = ArchiveMeta["files"][number];

export const planPath = (dir: string) => join(dir, INTERNAL_DIR, "update.json");
const stagedRoot = (dir: string) => join(dir, INTERNAL_DIR, "staged");

/** Where a fetched file waits for the commit. Refuses unsafe paths like `filePath`. */
export function stagedPath(dir: string, rel: string): string {
  filePath(dir, rel);
  return join(stagedRoot(dir), ...rel.split("/"));
}

export async function readPlan(dir: string): Promise<UpdatePlan | null> {
  let text: string;
  try {
    text = await readFile(planPath(dir), "utf8");
  } catch (error) {
    // Only a missing plan means "no update". EIO or ESTALE on a share must not
    // let a half-finished commit look like none.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  // A plan that exists but can't be parsed is an error, not "no update": treating
  // it as absent could strand a half-finished commit.
  try {
    return UpdatePlan.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(`${planPath(dir)} is unreadable (${(error as Error).message})`, {
      cause: error,
    });
  }
}

export async function writePlan(dir: string, plan: UpdatePlan): Promise<void> {
  await atomicWrite(planPath(dir), `${JSON.stringify(plan, null, 2)}\n`);
}

/**
 * Serialize plan changes per archive dir within this process: the download
 * runner, the API and startup recovery can all reach the same plan.
 */
const locks = new Map<string, Promise<unknown>>();

export function withPlanLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(dir) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(dir, tail);
  void tail.then(() => {
    if (locks.get(dir) === tail) {
      locks.delete(dir);
    }
  });
  return run;
}

export const fetchFiles = (plan: UpdatePlan): Array<MetaFile> => {
  const byPath = new Map(plan.meta.files.map((f) => [f.path, f]));
  return plan.fetch.flatMap((p) => byPath.get(p) ?? []);
};

/** Fetched files whose complete copy is in staging. */
export async function stagedFiles(dir: string, plan: UpdatePlan): Promise<Set<string>> {
  const out = new Set<string>();
  for (const f of fetchFiles(plan)) {
    try {
      const s = await stat(stagedPath(dir, f.path));
      if (s.isFile() && s.size === f.size) {
        out.add(f.path);
      }
    } catch {
      // not staged yet
    }
  }
  return out;
}

export interface PlanProgress {
  nFiles: number;
  totalBytes: number;
  stagedBytes: number;
}

const PartSidecar = z.object({
  size: z.number(),
  ranges: z.array(z.tuple([z.number(), z.number()])),
});

/** Bytes a partial download has recorded as written (0 when unknown). */
async function partialBytes(dir: string, f: MetaFile): Promise<number> {
  try {
    const sc = PartSidecar.parse(
      JSON.parse(await readFile(`${partPath(dir, f.path)}.json`, "utf8")),
    );
    if (sc.size !== f.size) {
      return 0;
    }
    const covered = sc.ranges.reduce((n, [s, e]) => n + Math.max(0, e - s), 0);
    return Math.min(covered, f.size);
  } catch {
    return 0;
  }
}

/** Download progress of a plan: complete staged files plus partial ones. */
export async function planProgress(dir: string, plan: UpdatePlan): Promise<PlanProgress> {
  const staged = await stagedFiles(dir, plan);
  const files = fetchFiles(plan);
  let stagedBytes = 0;
  for (const f of files) {
    stagedBytes += staged.has(f.path) ? f.size : await partialBytes(dir, f);
  }
  return {
    nFiles: files.length,
    totalBytes: files.reduce((n, f) => n + f.size, 0),
    stagedBytes,
  };
}

/**
 * Plan a move from `current` to `target`. A file is fetched when it is new,
 * changed, waiting for a refetch, or missing on disk; everything else stays as
 * it is. Staged work from `previous` (an earlier plan nobody finished) carries
 * over for files whose content is the same. Nothing is written.
 */
export async function buildPlan(
  dir: string,
  current: ArchiveMeta,
  target: ArchiveMeta,
  previous: UpdatePlan | null,
): Promise<{ plan: UpdatePlan; stale: Array<string> }> {
  const before = new Map(current.files.map((f) => [f.path, f]));
  const fetch: Array<string> = [];
  for (const f of target.files) {
    const old = before.get(f.path);
    const same = old && old.rhash === f.rhash && old.size === f.size;
    if (!same || current.refetch.includes(f.path) || !(await isFilePresent(dir, f.path, f.size))) {
      fetch.push(f.path);
    }
  }
  const wanted = new Set(target.files.map((f) => f.path));
  const remove = current.files.filter((f) => !wanted.has(f.path)).map((f) => f.path);

  // Earlier staging is reusable only for the same content.
  const reusable = new Set<string>();
  const verified: Record<string, string> = {};
  if (previous) {
    const prior = new Map(fetchFiles(previous).map((f) => [f.path, f]));
    const now = new Map(target.files.map((f) => [f.path, f]));
    for (const p of fetch) {
      const a = prior.get(p);
      const b = now.get(p);
      // Without a hash, only the same commit proves the same content.
      const sameContent =
        a?.rhash != null ? a.rhash === b?.rhash : previous.meta.sha === target.sha;
      if (a && b && sameContent && a.size === b.size) {
        reusable.add(p);
        const digest = previous.verified[p];
        if (digest) {
          verified[p] = digest;
        }
      }
    }
  }
  const stale = previous ? previous.fetch.filter((p) => !reusable.has(p)) : [];
  return {
    plan: {
      version: 1,
      state: "staging",
      createdAt: new Date().toISOString(),
      meta: { ...target, refetch: [] },
      fetch,
      remove,
      verified,
      removed: false,
    },
    stale,
  };
}

/** Delete the staged copy and partial download of each path. */
export async function dropStaged(dir: string, paths: Iterable<string>): Promise<void> {
  for (const rel of paths) {
    const staged = stagedPath(dir, rel);
    await rm(staged, { force: true });
    await pruneEmptyDirs(staged, stagedRoot(dir));
    // Sidecar first: a range map that outlives its part would vouch for bytes
    // that are gone when the download resumes.
    await rm(`${partPath(dir, rel)}.json`, { force: true });
    await syncDir(dirname(partPath(dir, rel)));
    await rm(partPath(dir, rel), { force: true });
  }
}

/** Abandon a plan that hasn't started committing. The live archive is untouched. */
export async function discardPlan(dir: string, plan: UpdatePlan): Promise<void> {
  if (plan.state === "committing") {
    throw new Error("a commit in progress can't be discarded");
  }
  // Staging first, plan last: a crash in between leaves a plan with gaps (they
  // are fetched again), never staged files that no plan vouches for.
  await dropStaged(dir, plan.fetch);
  await clearStaged(dir);
  await rm(planPath(dir), { force: true });
  await syncDir(dirname(planPath(dir)));
  await removeEmptyStaging(dir);
}

/**
 * Make the staged copies of `paths` durable where they are: every directory
 * from theirs up to the archive root is flushed. Needed before anything that
 * vouches for them (a verified digest, the commit journal) is written.
 */
export async function syncStaged(dir: string, paths: Array<string>): Promise<void> {
  const dirs = new Set<string>();
  for (const rel of paths) {
    for (let d = dirname(stagedPath(dir, rel)); d.startsWith(dir) && d !== dir; d = dirname(d)) {
      dirs.add(d);
    }
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    await syncDir(d);
  }
}

/** Delete everything in `.lmsafe/staged`. */
export async function clearStaged(dir: string): Promise<void> {
  await rm(stagedRoot(dir), { recursive: true, force: true });
}

export interface CommitHooks {
  beforeMove: ((rel: string) => void) | null;
}

/** Test seam: runs before each rename of a commit (to simulate a crash part-way). */
export const commitHooks: CommitHooks = { beforeMove: null };

/** lstat, or null when the path doesn't exist. Other errors (EIO, ESTALE) propagate. */
async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

export class CommitConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommitConflictError";
  }
}

/**
 * Refuse, before anything changes, an update that can't be swapped in: a path
 * the guard rejects (an archive may track a name older versions allowed), a new
 * file whose path is a directory holding files the update keeps, or whose
 * parent is a file the update keeps (both left by hand in the archive).
 */
/**
 * The files a commit actually deletes: only ones the committed snapshot tracks
 * (the plan may come from an imported store), and never a case variant of a
 * kept file (on a case-insensitive store "Weights.bin" can be the very entry
 * of "weights.bin"). Preflight and commit both use this, so they agree.
 */
function removals(plan: UpdatePlan, live: ArchiveMeta | null): Array<string> {
  const tracked = new Set(live?.files.map((f) => f.path) ?? []);
  const kept = new Set(plan.meta.files.map((f) => f.path.toLowerCase()));
  return plan.remove.filter((p) => tracked.has(p) && !kept.has(p.toLowerCase()));
}

async function assertCommittable(dir: string, plan: UpdatePlan): Promise<void> {
  // Every path the commit will touch must pass the path guard now, not after the
  // journal is written and some files are already gone.
  for (const rel of plan.remove) {
    filePath(dir, rel);
  }
  const removing = new Set(removals(plan, await readMeta(dir)));
  for (const f of fetchFiles(plan)) {
    const st = await lstatOrNull(filePath(dir, f.path));
    if (st?.isDirectory()) {
      const kept = (await walkFiles(filePath(dir, f.path)))
        .map((x) => `${f.path}/${x.rel}`)
        .find((rel) => !removing.has(rel));
      if (kept) {
        throw new CommitConflictError(
          `can't place ${f.path}: it is a directory that still holds ${kept}; move that out of the archive and retry`,
        );
      }
    }
    const segments = f.path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      const ps = await lstatOrNull(filePath(dir, parent));
      if (ps && !ps.isDirectory() && !removing.has(parent)) {
        throw new CommitConflictError(
          `can't place ${f.path}: ${parent} is a file; move it out of the archive and retry`,
        );
      }
    }
  }
}

export interface CommitResult {
  /** The `.lmsafe.json` written. */
  meta: ArchiveMeta;
  /**
   * Files found live without a staged copy: moved by an earlier attempt, most
   * likely, but nothing proves their content, so they must be hashed again.
   */
  unconfirmed: Array<string>;
}

/**
 * Swap a fully staged plan in. Safe to call again after it failed or the
 * process died part-way: it always finishes the same way. Files that were
 * neither staged nor live (only possible if something deleted them mid-commit)
 * are marked for refetch, so the archive shows as incomplete instead of
 * claiming files it lacks.
 */
export async function commitPlan(dir: string, plan: UpdatePlan): Promise<CommitResult> {
  // A plan only ever applies to the archive it sits in (it may come from an
  // imported store).
  const current = await readMeta(dir);
  if (current && current.repoId !== plan.meta.repoId) {
    throw new CommitConflictError(
      `${planPath(dir)} targets ${plan.meta.repoId}, not ${current.repoId}; remove it to continue`,
    );
  }
  if (plan.state !== "committing") {
    await assertCommittable(dir, plan);
    // The journal must never outlive the staged files it points at.
    await syncStaged(
      dir,
      fetchFiles(plan).map((f) => f.path),
    );
    plan = { ...plan, state: "committing", removed: false };
    await writePlan(dir, plan); // the journal: from here on, recovery rolls forward
  }
  // .lmsafe itself may be new: its entry in the archive root must be durable
  // before any live file goes (on a replay too: the first run may have died first).
  if (!plan.removed) {
    await syncDir(dir);
  }
  // Removed files go first: a new file can take the place of a removed
  // directory, or a new directory the place of a removed file. The phase is
  // journaled, so a replay never deletes again: on a case-insensitive store,
  // "Config.json" (removed) and "config.json" (installed) are the same entry.
  if (!plan.removed) {
    for (const rel of removals(plan, await readMeta(dir))) {
      const abs = filePath(dir, rel);
      const st = await lstatOrNull(abs);
      if (st && !st.isDirectory()) {
        await rm(abs, { force: true });
      }
      // Flushed even when already absent: an interrupted run may have unlinked
      // it without the flush, and "removed: true" must only follow durable unlinks.
      await syncDir(dirname(abs));
      await pruneEmptyDirs(abs, dir);
    }
    plan = { ...plan, removed: true };
    await writePlan(dir, plan);
  }
  const missing: Array<string> = [];
  const unconfirmed: Array<string> = [];
  const touched = new Set<string>();
  for (const f of fetchFiles(plan)) {
    const from = stagedPath(dir, f.path);
    const to = filePath(dir, f.path);
    for (let d = dirname(to); d.startsWith(dir) && d !== dir; d = dirname(d)) {
      touched.add(d);
    }
    commitHooks.beforeMove?.(f.path);
    const st = await lstatOrNull(to);
    if (st?.isDirectory() && (await exists(from))) {
      // An emptied directory in the way of a file. Anything in it now arrived
      // after the preflight (perhaps while the server was down): never delete it.
      try {
        await removeEmptyTree(to);
      } catch {
        throw new CommitConflictError(
          `can't place ${f.path}: it is a directory that isn't empty; move its contents out of the archive and retry`,
        );
      }
    }
    try {
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      // Already moved by an earlier attempt, unless it is gone altogether.
      if (await isFilePresent(dir, f.path, f.size)) {
        unconfirmed.push(f.path);
      } else {
        missing.push(f.path);
      }
    }
  }
  // Every directory entry the swap created or changed is durable before the
  // journal goes, including ones an interrupted attempt never flushed.
  for (const d of [...touched].sort((a, b) => b.length - a.length)) {
    await syncDir(d);
  }
  await syncDir(dir);
  const meta: ArchiveMeta = { ...plan.meta, refetch: missing, updatedAt: new Date().toISOString() };
  await writeMeta(dir, meta);
  await rm(planPath(dir), { force: true });
  await syncDir(dirname(planPath(dir)));
  await clearStaged(dir);
  await removeEmptyStaging(dir);
  return { meta, unconfirmed };
}

/** Drop `.lmsafe/parts` and `.lmsafe` once nothing is left in them. */
export async function removeEmptyStaging(dir: string): Promise<void> {
  await removeEmptyDirs([join(dir, INTERNAL_DIR, "parts"), join(dir, INTERNAL_DIR)]);
}
