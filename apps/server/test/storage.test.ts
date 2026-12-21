/**
 * Storage on the filesystems people actually use: local disks, NFS and SMB
 * shares from a NAS, FUSE mounts, Docker Desktop bind mounts.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Settings, Store } from "@lmsafe/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chooseJournal,
  DatabaseLockedError,
  openDatabase,
  storageWarnings,
} from "../src/db/index.ts";
import { findArchiveDirs, findUntrackedDirs } from "../src/fs/archive-dir.ts";
import { describeError } from "../src/fs/errors.ts";
import {
  classify,
  describeMount,
  type FsInfo,
  findMount,
  parseMountinfo,
  parseMountOutput,
} from "../src/fs/mounts.ts";
import { TIMED_OUT, walkFiles, withTimeout } from "../src/fs/util.ts";
import { shared } from "../src/services/stores.ts";
import { createHarness } from "./harness.ts";

const MOUNTINFO = [
  "22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw",
  "40 22 0:45 / /mnt/nas rw,relatime shared:20 - nfs4 nas.lan:/volume1/models rw,vers=4.1,hard,proto=tcp,local_lock=none,addr=192.0.2.5",
  "41 22 0:46 / /mnt/old rw,relatime - nfs nas.lan:/volume2 rw,vers=3,soft,nolock,proto=tcp",
  "42 22 0:47 / /mnt/smb rw,relatime - cifs //nas/share rw,vers=3.1.1,nobrl,uid=1000",
  String.raw`43 22 0:48 / /mnt/My\040Drive rw,nosuid - fuse.rclone gdrive: rw,user_id=1000`,
  "44 40 0:49 / /mnt/nas/ro rw - ext4 /dev/sdb1 ro",
].join("\n");

const fsError = (code: string, syscall = "open") =>
  Object.assign(new Error(`${code}: boom`), { code, syscall, path: "/models/a.bin" });

const signInMarker = (db: DatabaseSync) =>
  db.prepare("select value from settings where key = 'sign_in_configured'").get();

const local = describeMount({ mountPoint: "/", fsType: "ext4", source: "/dev/sda1", options: [] });
const nfs = (options: Array<string> = ["hard"]): FsInfo =>
  describeMount({ mountPoint: "/mnt/nas", fsType: "nfs4", source: "nas:/v", options });

describe("mount detection", () => {
  const entries = parseMountinfo(MOUNTINFO);

  it("reads Linux mountinfo, including escaped spaces and FUSE types", () => {
    expect(entries).toHaveLength(6);
    expect(entries[4]).toMatchObject({ mountPoint: "/mnt/My Drive", fsType: "fuse.rclone" });
  });

  it("finds the most specific mount for a path", () => {
    expect(findMount(entries, "/mnt/nas/Qwen/Qwen3-8B")?.fsType).toBe("nfs4");
    expect(findMount(entries, "/mnt/nas/ro/x")?.fsType).toBe("ext4");
    expect(findMount(entries, "/mnt/nasty")?.mountPoint).toBe("/"); // not a prefix match
    expect(findMount(entries, "/home/me")?.mountPoint).toBe("/");
  });

  it("classifies filesystems and reads risky mount options", () => {
    expect(classify("ext4")).toBe("local");
    expect(classify("zfs")).toBe("local");
    expect(classify("overlay")).toBe("local");
    expect(classify("nfs4")).toBe("network");
    expect(classify("cifs")).toBe("network");
    expect(classify("virtiofs")).toBe("network"); // Docker Desktop on macOS
    expect(classify("fuse.mergerfs")).toBe("fuse");
    expect(classify("fuseblk")).toBe("fuse");

    const hard = describeMount(findMount(entries, "/mnt/nas/x"));
    expect(hard).toMatchObject({ kind: "network", softMount: false, localLocks: false });
    const old = describeMount(findMount(entries, "/mnt/old/x"));
    expect(old).toMatchObject({ kind: "network", softMount: true, localLocks: true });
    const smb = describeMount(findMount(entries, "/mnt/smb/x"));
    expect(smb).toMatchObject({ kind: "network", localLocks: true });
    expect(describeMount(null).kind).toBe("unknown");
  });

  it("reads macOS mount output", () => {
    const mac = parseMountOutput(
      [
        "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
        "//me@nas._smb._tcp.local/models on /Volumes/models (smbfs, nodev, nosuid, mounted by me)",
        "nas:/volume1/models on /Volumes/nfs (nfs, nodev, nosuid, soft)",
      ].join("\n"),
    );
    expect(describeMount(findMount(mac, "/Volumes/models/a")).kind).toBe("network");
    expect(describeMount(findMount(mac, "/Volumes/nfs/a")).softMount).toBe(true);
    expect(describeMount(findMount(mac, "/Users/me")).kind).toBe("local");
  });
});

describe("database on shared filesystems", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lmsafe-db-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses WAL on local disks and an exclusive rollback journal on shares", () => {
    expect(chooseJournal(local)).toEqual({ journal: "wal", exclusive: false });
    expect(chooseJournal(nfs())).toEqual({ journal: "delete", exclusive: true });
    const fuse = describeMount({
      mountPoint: "/m",
      fsType: "fuse.sshfs",
      source: "h:",
      options: [],
    });
    expect(chooseJournal(fuse)).toEqual({ journal: "delete", exclusive: true });
    // Forcing WAL onto a share still keeps the WAL index out of shared memory.
    expect(chooseJournal(nfs(), "wal")).toEqual({ journal: "wal", exclusive: true });
    expect(chooseJournal(local, "delete")).toEqual({ journal: "delete", exclusive: true });
  });

  it("warns about soft mounts and locks that never reach the NAS", () => {
    expect(storageWarnings(nfs(), "delete")).toEqual([]);
    const warnings = storageWarnings(nfs(["soft", "nolock"]), "delete");
    expect(warnings.join(" ")).toMatch(/soft NFS mount/);
    expect(warnings.join(" ")).toMatch(/two machines/);
    expect(storageWarnings(nfs(), "wal").join(" ")).toMatch(/only safe for a single process/);
  });

  it("holds an exclusive lock so a second instance can't open the database", async () => {
    const path = join(dir, "lmsafe.db");
    const first = await openDatabase(path, { journal: "delete", busyTimeoutMs: 50 });
    const mode = first.db.prepare("pragma journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode).toBe("delete");
    expect(first.storage).toMatchObject({ journal: "delete", exclusive: true });

    await expect(openDatabase(path, { journal: "delete", busyTimeoutMs: 50 })).rejects.toThrow(
      DatabaseLockedError,
    );
    first.db.close();
    const again = await openDatabase(path, { journal: "delete", busyTimeoutMs: 50 });
    again.db.close();
  });

  it("converts an existing WAL database when it moves onto a share", async () => {
    const path = join(dir, "lmsafe.db");
    const wal = await openDatabase(path, { journal: "wal" });
    wal.db.exec("insert into settings (key, value) values ('k', 'v')");
    wal.db.close();
    const moved = await openDatabase(path, { journal: "delete", busyTimeoutMs: 50 });
    const row = moved.db.prepare("select value from settings where key = 'k'").get() as {
      value: string;
    };
    expect(row.value).toBe("v");
    moved.db.close();
  });
});

describe("store filesystems", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lmsafe-store-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("explains filesystem errors in operator terms", () => {
    expect(describeError(fsError("EACCES"))).toMatch(/runs as uid \d+, gid \d+/);
    expect(describeError(fsError("EFBIG"))).toMatch(/FAT32/);
    expect(describeError(fsError("EINVAL"))).toMatch(/SMB and exFAT/);
    expect(describeError(fsError("ESTALE"))).toMatch(/Stale NFS file handle/);
    expect(describeError(fsError("EINVAL", "read"))).toBe("EINVAL: boom");
    // Not a filesystem error: left alone.
    expect(describeError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toBe(
      "socket hang up",
    );
  });

  it("gives up on probes that never answer", async () => {
    expect(await withTimeout(new Promise(() => {}), 10)).toBe(TIMED_OUT);
    expect(await withTimeout(Promise.resolve(1), 1000)).toBe(1);
  });

  it("never stacks probes on a share that stopped answering", async () => {
    let started = 0;
    let release: ((v: string) => void) | undefined;
    const hang = () => {
      started++;
      return new Promise<string>((r) => {
        release = r;
      });
    };
    // Two store listings while the NAS is gone: one stuck call, not two.
    expect(await withTimeout(shared("space:/mnt/nas", hang), 10)).toBe(TIMED_OUT);
    expect(await withTimeout(shared("space:/mnt/nas", hang), 10)).toBe(TIMED_OUT);
    expect(started).toBe(1);
    release?.("back");
    expect(await shared("space:/mnt/nas", hang)).toBe("back");
    // Once it settles, the next listing probes afresh.
    const next = shared("space:/mnt/nas", async () => "fresh");
    expect(await next).toBe("fresh");
  });

  it("finds archives without walking their files or the NAS's own folders", async () => {
    const touch = async (rel: string) => {
      await mkdir(join(dir, rel, ".."), { recursive: true });
      await writeFile(join(dir, rel), "{}");
    };
    await touch("Qwen/Qwen3-8B/.lmsafe.json");
    await touch("Qwen/Qwen3-8B/sub/nested/.lmsafe.json"); // inside an archive: not a second one
    await touch("datasets/acme/corpus/.lmsafe.json");
    await touch("gpt2/.lmsafe.json"); // legacy single-segment id
    await touch("#recycle/Qwen/Old/.lmsafe.json");
    await touch("@eaDir/Qwen/.lmsafe.json");
    await touch(".snapshot/daily/Qwen/Qwen3-8B/.lmsafe.json");
    await touch("Qwen/Qwen3-8B/.nfs000000001234");

    const found = (await findArchiveDirs(dir)).map((d) => d.slice(dir.length + 1)).sort();
    expect(found).toEqual(["Qwen/Qwen3-8B", "datasets/acme/corpus", "gpt2"]);

    const files = (await walkFiles(join(dir, "Qwen", "Qwen3-8B"))).map((f) => f.rel).sort();
    expect(files).toEqual([".lmsafe.json", "sub/nested/.lmsafe.json"]); // .nfs silly-rename skipped
  });

  it("discovers untracked model and dataset folders while skipping archives, noise and empty dirs", async () => {
    const put = async (rel: string, data: string | Buffer = "x") => {
      await mkdir(join(dir, rel, ".."), { recursive: true });
      await writeFile(join(dir, rel), data);
    };

    // Valid untracked model (nested files + ignored hidden/noise entries inside it)
    await put("org/model-a/config.json", "1234");
    await put("org/model-a/sub/weights.bin", "123456");
    await put("org/model-a/.git/config", "ignored-git");
    await put("org/model-a/.cache/blob", "ignored-cache");
    await put("org/model-a/.DS_Store", "ignored-ds");
    await put("org/model-a/@eaDir/thumb.jpg", "ignored-noise");

    // Valid untracked dataset
    await put("datasets/acme/corpus/data/train.parquet", "0123456789");

    // Existing archives (must not appear, nor their nested folders)
    await put("Qwen/Qwen3-8B/.lmsafe.json", "{}");
    await put("Qwen/Qwen3-8B/sub/file.bin", "archived");
    await put("datasets/acme/archived/.lmsafe.json", "{}");
    await put("datasets/acme/archived/data.parquet", "archived");
    await put("gpt2/.lmsafe.json", "{}"); // legacy single-segment archive
    await put("gpt2/onnx/model.onnx", "inside-legacy-archive");

    // Empty dirs and dirs with only hidden/noise files
    await mkdir(join(dir, "org/empty-model"), { recursive: true });
    await put("org/only-hidden/.git/HEAD", "ref");
    await put("org/only-hidden/.DS_Store", "ds");
    await put("org/only-noise/@eaDir/meta", "noise");
    await mkdir(join(dir, "datasets/acme/empty-ds"), { recursive: true });

    // Hidden / NAS noise trees and invalid folder names
    await put(".cache/org/cached/file.bin", "x");
    await put(".snapshot/daily/org/snap/file.bin", "x");
    await put("@eaDir/org/ea/file.bin", "x");
    await put("#recycle/org/deleted/file.bin", "x");
    await put("bad owner/name/file.bin", "x");
    await put("stray-root-file.txt", "x");

    // Untracked legacy single-segment repo holding files directly + a subfolder:
    // must NOT falsely offer bert-base-uncased/onnx as an untracked <owner>/<name>.
    await put("bert-base-uncased/config.json", "{}");
    await put("bert-base-uncased/onnx/model.onnx", "weights");

    const untracked = await findUntrackedDirs(dir);
    expect(untracked).toEqual([
      { repoId: "datasets/acme/corpus", fileCount: 1, sizeBytes: 10, truncated: false },
      { repoId: "org/model-a", fileCount: 2, sizeBytes: 10, truncated: false },
    ]);

    // Per-folder entry cap marks truncated: true without walking the whole tree.
    const capped = await findUntrackedDirs(dir, { maxFilesPerDir: 1 });
    expect(capped).toEqual([
      { repoId: "datasets/acme/corpus", fileCount: 1, sizeBytes: 10, truncated: false },
      { repoId: "org/model-a", fileCount: 1, sizeBytes: expect.any(Number), truncated: true },
    ]);

    // Pre-aborted signal returns immediately without walking.
    const ac = new AbortController();
    ac.abort();
    expect(await findUntrackedDirs(dir, { signal: ac.signal })).toEqual([]);
  });

  it("reports where the database and each store live", async () => {
    const h = await createHarness({});
    try {
      await h.login();
      const settings = (await h.api<Settings>("GET", "/api/settings")).body;
      const shared = ["network", "fuse"].includes(settings.database.filesystem.kind);
      expect(settings.database).toMatchObject({
        journal: shared ? "delete" : "wal",
        exclusive: shared,
      });
      const stores = (await h.api<{ stores: Array<Store> }>("GET", "/api/stores")).body.stores;
      expect(stores[0]).toMatchObject({ reachable: true, writable: true });
      expect(stores[0]?.filesystem.kind).toBeTypeOf("string");
    } finally {
      await h.close();
    }
  });
});

describe("migrations", () => {
  it("marks 0.1 installs as configured but leaves brand-new databases fresh", async () => {
    const dir = join(import.meta.dirname, "..", "reylo", "migrations");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    const mark = files.find((f) => f.includes("mark_upgraded_installs"));
    expect(mark).toBeDefined();
    const run = async (db: DatabaseSync, upTo: (f: string) => boolean) => {
      for (const f of files.filter(upTo)) {
        db.exec(await readFile(join(dir, f), "utf8"));
      }
    };

    // An install from 0.1: migrated up to before the marker, with its default store.
    const upgraded = new DatabaseSync(":memory:");
    await run(upgraded, (f) => f < mark!);
    upgraded
      .prepare("insert into stores (id, name, path, is_default, created_at) values (?, ?, ?, 1, ?)")
      .run("s1", "default", "/data/archives", new Date().toISOString());
    await run(upgraded, (f) => f >= mark!);
    expect(signInMarker(upgraded)).toEqual({ value: "upgraded" });

    // A brand-new database: every migration runs before any store exists.
    const fresh = new DatabaseSync(":memory:");
    await run(fresh, () => true);
    expect(signInMarker(fresh)).toBeUndefined();
  });
});
