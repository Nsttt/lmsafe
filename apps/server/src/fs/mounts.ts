/**
 * What kind of filesystem a path lives on.
 *
 * LMSafe runs on everything from a laptop SSD to an NFS export on a NAS, an SMB
 * share, a FUSE mount (sshfs, rclone, mergerfs) or a Docker Desktop bind mount.
 * SQLite in particular must be configured differently on the shared kinds, so
 * the server reads the mount table instead of guessing: `/proc/self/mountinfo`
 * on Linux (which also sees through Docker bind mounts), `mount` on macOS.
 */
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Filesystem } from "@lmsafe/shared";

/**
 * local    a disk this machine owns (ext4, xfs, btrfs, zfs, apfs, overlay, …)
 * network  a share served by another machine (NFS, SMB, 9p, Ceph, Docker Desktop/VM shares)
 * fuse     a userspace filesystem (sshfs, rclone, mergerfs, s3fs, ntfs-3g, …)
 * unknown  the mount table couldn't be read (Windows, restricted sandboxes)
 */
export type FsKind = "local" | "network" | "fuse" | "unknown";

export interface MountEntry {
  mountPoint: string;
  /** "nfs4", "cifs", "ext4", "fuse.sshfs", "smbfs", … */
  fsType: string;
  /** "nas:/volume1/models", "//nas/share", "/dev/sda1" */
  source: string;
  /** Mount and superblock options together ("rw", "hard", "nolock", …). */
  options: Array<string>;
}

export interface FsInfo {
  kind: FsKind;
  fsType: string | null;
  source: string | null;
  mountPoint: string | null;
  /** A soft NFS mount: on a NAS timeout, I/O fails instead of waiting. */
  softMount: boolean;
  /** File locks never reach the server (NFS nolock/local_lock, SMB nobrl). */
  localLocks: boolean;
}

const NETWORK_TYPES = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb3",
  "smb2",
  "smbfs",
  "afpfs",
  "webdav",
  "davfs",
  "9p",
  "ceph",
  "glusterfs",
  "lustre",
  "gpfs",
  "beegfs",
  "orangefs",
  "afs",
  "coda",
  "ncpfs",
  // VM and Docker Desktop shares: the files live on another kernel.
  "virtiofs",
  "fakeowner",
  "osxfs",
  "vboxsf",
  "vmhgfs",
  "prl_fs",
]);

export function classify(fsType: string): FsKind {
  const t = fsType.toLowerCase();
  if (NETWORK_TYPES.has(t)) {
    return "network";
  }
  if (t === "fuse" || t === "fuseblk" || t.startsWith("fuse.")) {
    return "fuse";
  }
  return "local";
}

const unescapeOctal = (s: string) =>
  s.replaceAll(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));

/** Parse Linux `/proc/self/mountinfo`. Later entries shadow earlier ones on the same point. */
export function parseMountinfo(text: string): Array<MountEntry> {
  const out: Array<MountEntry> = [];
  for (const line of text.split("\n")) {
    const sepAt = line.indexOf(" - ");
    if (sepAt < 0) {
      continue;
    }
    const pre = line.slice(0, sepAt).split(" ");
    const post = line.slice(sepAt + 3).split(" ");
    const mountPoint = pre[4];
    const fsType = post[0];
    if (!mountPoint || !fsType) {
      continue;
    }
    out.push({
      mountPoint: unescapeOctal(mountPoint),
      fsType,
      source: unescapeOctal(post[1] ?? ""),
      options: [...(pre[5] ?? "").split(","), ...(post[2] ?? "").split(",")].filter(Boolean),
    });
  }
  return out;
}

/** Parse macOS/BSD `mount` output: "nas:/vol on /Volumes/x (nfs, nodev, soft)". */
export function parseMountOutput(text: string): Array<MountEntry> {
  const out: Array<MountEntry> = [];
  for (const line of text.split("\n")) {
    const m = /^(.*) on (\/.*) \(([^)]*)\)\s*$/.exec(line);
    if (!m) {
      continue;
    }
    const [fsType = "", ...options] = m[3]!.split(",").map((s) => s.trim());
    out.push({ source: m[1]!, mountPoint: m[2]!, fsType, options });
  }
  return out;
}

const execFileAsync = promisify(execFile);
let tableCache: { at: number; entries: Array<MountEntry> | null } | null = null;

/** The current mount table, cached briefly (store listings ask often). */
async function mountTable(): Promise<Array<MountEntry> | null> {
  if (tableCache && Date.now() - tableCache.at < 30_000) {
    return tableCache.entries;
  }
  let entries: Array<MountEntry> | null = null;
  try {
    if (process.platform === "linux") {
      entries = parseMountinfo(await readFile("/proc/self/mountinfo", "utf8"));
    } else if (process.platform === "darwin" || process.platform.endsWith("bsd")) {
      const { stdout } = await execFileAsync("mount", [], { timeout: 3000 });
      entries = parseMountOutput(stdout);
    }
  } catch {
    entries = null;
  }
  tableCache = { at: Date.now(), entries };
  return entries;
}

/**
 * Absolute path with symlinks resolved, even when it doesn't exist yet: resolve
 * the nearest existing ancestor and re-append the rest.
 */
export async function realPathOf(path: string): Promise<string> {
  let head = resolve(path);
  const tail: Array<string> = [];
  for (;;) {
    try {
      return join(await realpath(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) {
        return resolve(path);
      }
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** The mount entry that holds `path` (longest matching mount point wins). */
export function findMount(entries: Array<MountEntry>, path: string): MountEntry | null {
  let best: MountEntry | null = null;
  for (const e of entries) {
    const mp = e.mountPoint;
    const inside = mp === sep || path === mp || path.startsWith(mp.endsWith(sep) ? mp : mp + sep);
    if (inside && (!best || mp.length >= best.mountPoint.length)) {
      best = e;
    }
  }
  return best;
}

export function describeMount(entry: MountEntry | null): FsInfo {
  if (!entry) {
    return {
      kind: "unknown",
      fsType: null,
      source: null,
      mountPoint: null,
      softMount: false,
      localLocks: false,
    };
  }
  const opts = new Set(entry.options.map((o) => o.toLowerCase()));
  const kind = classify(entry.fsType);
  const nfs = entry.fsType.startsWith("nfs");
  return {
    kind,
    fsType: entry.fsType,
    source: entry.source || null,
    mountPoint: entry.mountPoint,
    softMount: nfs && opts.has("soft"),
    localLocks:
      (nfs && (opts.has("nolock") || opts.has("local_lock=all") || opts.has("local_lock=posix"))) ||
      (entry.fsType === "cifs" && opts.has("nobrl")),
    // Not "read-only": on macOS, firmlinked paths (/tmp, /Users) match the sealed
    // system volume at "/". Whether a store is writable comes from a real write probe.
  };
}

/** What filesystem holds `path` (which may not exist yet). */
export async function describeFs(path: string): Promise<FsInfo> {
  const entries = await mountTable();
  return describeMount(entries ? findMount(entries, await realPathOf(path)) : null);
}

/** True for filesystems where SQLite's WAL shared memory can't be trusted. */
export const isShared = (fs: FsInfo) => fs.kind === "network" || fs.kind === "fuse";

/** "NFS (nas:/volume1/models)", for logs and the UI. */
export function fsLabel(fs: FsInfo): string {
  if (!fs.fsType) {
    return "unknown filesystem";
  }
  return fs.source && fs.kind !== "local" ? `${fs.fsType} (${fs.source})` : fs.fsType;
}

/** The wire form of `fs`, with the caller's warnings about it. */
export function toApiFilesystem(fs: FsInfo, warnings: Array<string>): Filesystem {
  return {
    kind: fs.kind,
    type: fs.fsType,
    source: fs.kind === "local" ? null : fs.source,
    warnings,
  };
}
