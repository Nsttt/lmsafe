/**
 * Packed storage for an archive's large files.
 *
 * A packed file is a container under `.lmsafe/packed/` that describes the file
 * as a list of segments. Small or opaque stretches are stored in the container
 * itself; each large tensor is a separate object under `.lmsafe/objects/`,
 * named by the sha256 of its bytes, so a tensor that occurs in several files of
 * the archive is stored once. Both are a run of compressed blocks (see
 * codec.ts) followed by a JSON footer:
 *
 *   block … block | footer JSON | u32 footer length | "LMPACK1\n"
 *
 *   container footer  { v, kind: "file", size, sha256, block, segs }
 *     segs            ["i", length, [[storedLength, method], …]]   blocks held here, in order
 *                     ["o", length, objectId]                      a shared object
 *   object footer     { v, kind: "object", size, block, blocks }
 *
 * `block` is the raw size of every block but the last of a run. The format is
 * documented for people in docs/packed-format.md.
 *
 * Nothing here trusts the encoder. `packFile` decodes what it wrote and compares
 * the sha256 with the original's before reporting success, and the caller only
 * then removes the original.
 */
import { createHash, type Hash, randomUUID } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  filePath,
  type MetaFile,
  objectPath,
  objectsDir,
  PACKED_SUFFIX,
  packedDir,
  packedPath,
} from "../fs/archive-dir.ts";
import { pruneEmptyDirs, syncUpTo, walkFiles } from "../fs/util.ts";
import {
  BLOCK_BYTES,
  decodeBlock,
  type EncodedBlock,
  encodeBlock,
  MAX_PLANES,
  PackCorruptError,
  type Width,
} from "./codec.ts";
import { readExact, type TensorExtent, tensorLayout } from "./layout.ts";

const MAGIC = Buffer.from("LMPACK1\n", "latin1");
const TRAILER_BYTES = 4 + MAGIC.length;
const MAX_FOOTER_BYTES = 256 * 1024 * 1024;
/** Largest block size a reader accepts: a footer must not be able to ask for unbounded memory. */
const MAX_BLOCK_BYTES = 64 * 1024 * 1024;
const BlockSize = z.number().int().positive().max(MAX_BLOCK_BYTES);

/** Files below this size stay as they are: configs and tokenizers are worth reading in place. */
export const MIN_PACK_BYTES = 8 * 1024 * 1024;

const hasTensors = (path: string) => /\.(gguf|safetensors)$/i.test(path);

/** A path as a case-insensitive, normalizing filesystem would compare it. */
export const foldPath = (path: string) => path.normalize("NFC").toLowerCase();

export interface PackCandidate {
  file: MetaFile;
  /** Keep the packed copy even if this file alone saves nothing (see below). */
  mayShare: boolean;
}

/**
 * The files of an archive worth packing now.
 *
 * A weights file that saves little by itself is still packed when the archive
 * holds another one: tensors are only shared between packed files, and the
 * first quantization of a GGUF repo gains almost nothing until its siblings
 * are packed beside it. Everything else is kept only if it gets smaller, and
 * a file that did not is remembered (`incompressible`) so it is not tried again.
 *
 * A file whose path differs from another's only by case or Unicode form is
 * never packed: on a case-insensitive store (SMB, APFS, exFAT) the two share
 * one name, and a container or a plain file found there could be either's.
 */
export function packCandidates(files: MetaFile[]): PackCandidate[] {
  const spellings = new Map<string, number>();
  for (const f of files)
    spellings.set(foldPath(f.path), (spellings.get(foldPath(f.path)) ?? 0) + 1);
  const large = files.filter(
    (f) => f.size >= MIN_PACK_BYTES && spellings.get(foldPath(f.path)) === 1,
  );
  const mayShare = large.filter((f) => hasTensors(f.path)).length >= 2;
  return large
    .filter((f) => f.packed == null)
    .map((file) => ({ file, mayShare: mayShare && hasTensors(file.path) }))
    .filter((c) => c.mayShare || !c.file.incompressible);
}

/** A packed file that can be restored (one waiting to be re-downloaded is replaced instead). */
export const isUnpackable = (meta: { refetch: string[] }, f: MetaFile) =>
  f.packed != null && !meta.refetch.includes(f.path);

/**
 * Tensors at least this large become shared objects; smaller ones (biases,
 * norms) stay in the container. Low enough that the weight matrices of even a
 * 100M-parameter model can be shared between its quantizations.
 */
export const OBJECT_MIN_BYTES = 64 * 1024;
/** A packed copy has to be at least this much smaller than the file to be kept. */
export const MIN_SAVING = 0.01;
/** Blocks compressed or decompressed at once (zlib runs on the libuv pool, shared with file I/O). */
const CONCURRENCY = 2;
/** Tensors up to this size are held in memory between hashing and compressing them. */
const HOLD_BYTES = 64 * 1024 * 1024;

const Blocks = z.array(
  z.tuple([z.number().int().positive(), z.number().int().min(0).max(MAX_PLANES)]),
);
type Blocks = z.infer<typeof Blocks>;

const Segment = z.union([
  z.tuple([z.literal("i"), z.number().int().positive(), Blocks]),
  z.tuple([z.literal("o"), z.number().int().positive(), z.string().regex(/^[0-9a-f]{64}$/)]),
]);

const FileFooter = z.object({
  v: z.literal(1),
  kind: z.literal("file"),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  block: BlockSize,
  segs: z.array(Segment),
});
type FileFooter = z.infer<typeof FileFooter>;

const ObjectFooter = z.object({
  v: z.literal(1),
  kind: z.literal("object"),
  size: z.number().int().positive(),
  block: BlockSize,
  blocks: Blocks,
});
type ObjectFooter = z.infer<typeof ObjectFooter>;

interface Progress {
  signal?: AbortSignal;
  /**
   * Original bytes handled so far. Packing reports each byte twice at half
   * weight (once compressed, once read back), so a file still adds up to its size.
   */
  onBytes?: (n: number) => void;
}

// --------------------------------------------------------------------- footer

/** Write all of `data` at `position`: a single write may stop short, above all on a share. */
async function writeAll(fh: FileHandle, data: Buffer, position: number): Promise<void> {
  for (let done = 0; done < data.length; ) {
    const { bytesWritten } = await fh.write(data, done, data.length - done, position + done);
    if (bytesWritten <= 0) throw new Error("write made no progress");
    done += bytesWritten;
  }
}

async function writeFooter(fh: FileHandle, position: number, footer: unknown): Promise<number> {
  const json = Buffer.from(JSON.stringify(footer), "utf8");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(json.length);
  const tail = Buffer.concat([json, length, MAGIC]);
  await writeAll(fh, tail, position);
  return position + tail.length;
}

/** Read and check a footer; `dataEnd` is where the blocks stop. */
async function readFooter<T>(
  fh: FileHandle,
  schema: z.ZodType<T>,
): Promise<{ footer: T; dataEnd: number }> {
  const { size } = await fh.stat();
  if (size < TRAILER_BYTES) throw new PackCorruptError("packed file is truncated");
  const trailer = await readExact(fh, size - TRAILER_BYTES, TRAILER_BYTES);
  if (!trailer.subarray(4).equals(MAGIC)) throw new PackCorruptError("not a packed file");
  const length = trailer.readUInt32LE(0);
  const dataEnd = size - TRAILER_BYTES - length;
  if (length > MAX_FOOTER_BYTES || dataEnd < 0) throw new PackCorruptError("bad footer length");
  // An I/O error here is the share's trouble, not damage: let it through as it is.
  const json = (await readExact(fh, dataEnd, length)).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PackCorruptError("footer is not readable");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new PackCorruptError("footer has an unknown shape");
  return { footer: result.data, dataEnd };
}

// --------------------------------------------------------------------- blocks

interface Sink {
  fh: FileHandle;
  position: number;
}

/** The raw blocks of `length` bytes of `src` from `offset`. */
async function* rawBlocks(
  src: FileHandle,
  offset: number,
  length: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  for (let done = 0; done < length; ) {
    signal?.throwIfAborted();
    const n = Math.min(BLOCK_BYTES, length - done);
    yield await readExact(src, offset + done, n);
    done += n;
  }
}

/** Compress raw blocks into `sink`, a few at a time, keeping their order. */
async function encodeBlocks(
  raw: AsyncIterable<Buffer> | Iterable<Buffer>,
  width: Width | "auto",
  sink: Sink,
): Promise<Blocks> {
  const blocks: Blocks = [];
  const pending: Promise<EncodedBlock>[] = [];
  const drain = async () => {
    const { data, method } = await (pending.shift() as Promise<EncodedBlock>);
    await writeAll(sink.fh, data, sink.position);
    sink.position += data.length;
    blocks.push([data.length, method]);
  };
  try {
    for await (const block of raw) {
      pending.push(handled(encodeBlock(block, width)));
      if (pending.length >= CONCURRENCY) await drain();
    }
    while (pending.length > 0) await drain();
  } catch (err) {
    await Promise.allSettled(pending);
    throw err;
  }
  return blocks;
}

/** Yield the raw bytes of a run of blocks stored in `fh` from `position`. */
async function* decodeRun(
  fh: FileHandle,
  position: number,
  length: number,
  blocks: Blocks,
  blockBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  if (blocks.length !== Math.ceil(length / blockBytes)) {
    throw new PackCorruptError("block count does not match the length");
  }
  const pending: Promise<Buffer>[] = [];
  try {
    let at = position;
    for (let i = 0; i < blocks.length; i++) {
      signal?.throwIfAborted();
      const [storedLength, method] = blocks[i] as Blocks[number];
      const rawLength = Math.min(blockBytes, length - i * blockBytes);
      // The encoder never stores a block larger than its raw bytes.
      if (storedLength > rawLength) throw new PackCorruptError("block is larger than its data");
      let data: Buffer;
      try {
        data = await readExact(fh, at, storedLength);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code) throw err; // a real I/O error, not damage
        throw new PackCorruptError("packed data is truncated");
      }
      at += storedLength;
      pending.push(handled(decodeBlock(data, method, rawLength)));
      if (pending.length >= CONCURRENCY) yield await (pending.shift() as Promise<Buffer>);
    }
    while (pending.length > 0) yield await (pending.shift() as Promise<Buffer>);
  } finally {
    await Promise.allSettled(pending);
  }
}

const storedBytes = (blocks: Blocks) => blocks.reduce((n, b) => n + b[0], 0);

/**
 * Mark a promise as handled without consuming it. Blocks are started ahead of
 * being awaited; one that fails while the next is still being read would
 * otherwise count as an unhandled rejection and take the server down.
 */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/** Pass blocks through, showing each to `see` first. */
async function* tap(blocks: AsyncIterable<Buffer>, see: (b: Buffer) => void) {
  for await (const block of blocks) {
    see(block);
    yield block;
  }
}

// ------------------------------------------------------------------- reading

export interface PackedInfo {
  /** Size of the original file. */
  size: number;
  /** sha256 of the original file, recorded when it was packed. */
  sha256: string;
  /** Shared objects the file is made of. */
  objects: string[];
}

export async function packedInfo(container: string): Promise<PackedInfo> {
  const fh = await open(container, "r");
  try {
    const { footer } = await readFooter(fh, FileFooter);
    const objects = footer.segs.flatMap((s) => (s[0] === "o" ? [s[2]] : []));
    return { size: footer.size, sha256: footer.sha256, objects: [...new Set(objects)] };
  } finally {
    await fh.close();
  }
}

/** The original bytes of a packed file, in order. `dir` is the archive directory. */
export async function* readPacked(
  dir: string,
  container: string,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const fh = await open(container, "r");
  try {
    const { footer, dataEnd } = await readFooter(fh, FileFooter);
    let position = 0;
    let total = 0;
    for (const seg of footer.segs) {
      total += seg[1];
      if (seg[0] === "i") {
        yield* decodeRun(fh, position, seg[1], seg[2], footer.block, signal);
        position += storedBytes(seg[2]);
      } else {
        yield* readObject(dir, seg[2], seg[1], signal);
      }
    }
    if (position !== dataEnd || total !== footer.size) {
      throw new PackCorruptError("container does not add up to its recorded size");
    }
  } finally {
    await fh.close();
  }
}

async function* readObject(
  dir: string,
  id: string,
  length: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  let fh: FileHandle;
  try {
    fh = await open(objectPath(dir, id), "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new PackCorruptError(`shared object ${id.slice(0, 12)} is missing`, id);
  }
  try {
    const { footer } = await readFooter(fh, ObjectFooter);
    if (footer.size !== length) throw new PackCorruptError("shared object has the wrong size");
    yield* decodeRun(fh, 0, footer.size, footer.blocks, footer.block, signal);
  } catch (err) {
    if (err instanceof PackCorruptError) err.objectId ??= id;
    throw err;
  } finally {
    await fh.close();
  }
}

/** sha256 of a packed file's original bytes. */
async function hashOf(
  dir: string,
  container: string,
  hash: Hash,
  progress: Progress,
  weight: number,
): Promise<string> {
  for await (const chunk of readPacked(dir, container, progress.signal)) {
    hash.update(chunk);
    progress.onBytes?.(chunk.length * weight);
  }
  return hash.digest("hex");
}

/**
 * Hash a packed file's original bytes: "sha256" matches the Hub's LFS oid,
 * "gitblob" a regular file's git blob id (see `hashFile`).
 */
export async function hashPacked(
  dir: string,
  rel: string,
  algo: "sha256" | "gitblob",
  progress: Progress = {},
): Promise<string> {
  const container = packedPath(dir, rel);
  const hash = createHash(algo === "sha256" ? "sha256" : "sha1");
  if (algo === "gitblob") hash.update(`blob ${(await packedInfo(container)).size}\0`);
  return hashOf(dir, container, hash, progress, 1);
}

/**
 * Restore a packed file to `dest` (a staging path) and return its sha256, after
 * checking it against the one recorded when the file was packed.
 */
export async function unpackTo(
  dir: string,
  rel: string,
  dest: string,
  progress: Progress = {},
): Promise<string> {
  const container = packedPath(dir, rel);
  const info = await packedInfo(container);
  await mkdir(dirname(dest), { recursive: true });
  const out = await open(dest, "w");
  const hash = createHash("sha256");
  try {
    let position = 0;
    for await (const chunk of readPacked(dir, container, progress.signal)) {
      hash.update(chunk);
      await writeAll(out, chunk, position);
      position += chunk.length;
      progress.onBytes?.(chunk.length);
    }
    await out.datasync();
    if ((await out.stat()).size !== info.size) {
      throw new PackCorruptError(`${rel} was restored with the wrong size`);
    }
  } catch (err) {
    await out.close();
    await rm(dest, { force: true });
    throw err;
  }
  await out.close();
  const digest = hash.digest("hex");
  if (digest !== info.sha256) {
    await rm(dest, { force: true });
    throw new PackCorruptError(`${rel} does not unpack to the file that was packed`);
  }
  return digest;
}

// ------------------------------------------------------------------- packing

type Plan =
  | { kind: "inline"; offset: number; length: number }
  | { kind: "object"; offset: number; length: number; width: Width };

/** Cover the file with segments: large tensors as objects, everything else inline. */
export function planSegments(tensors: TensorExtent[], size: number): Plan[] {
  const plan: Plan[] = [];
  let at = 0;
  const inlineUpTo = (end: number) => {
    if (end <= at) return;
    const last = plan.at(-1);
    if (last?.kind === "inline") last.length += end - at;
    else plan.push({ kind: "inline", offset: at, length: end - at });
    at = end;
  };
  for (const t of tensors) {
    if (t.length < OBJECT_MIN_BYTES) continue;
    inlineUpTo(t.offset);
    plan.push({ kind: "object", offset: t.offset, length: t.length, width: t.width });
    at = t.offset + t.length;
  }
  inlineUpTo(size);
  return plan;
}

export interface PackResult {
  /** False when packing saved too little: nothing was written and the file is untouched. */
  kept: boolean;
  /** Size of the container (0 when not kept). */
  containerBytes: number;
  /** Bytes of shared objects this file added. */
  objectBytes: number;
  /** Raw bytes that were already held by shared objects of other files. */
  sharedBytes: number;
}

const NOT_KEPT: PackResult = { kept: false, containerBytes: 0, objectBytes: 0, sharedBytes: 0 };

const PROBE_MIN_BYTES = 256 * 1024 * 1024;
const PROBE_BLOCKS = 12;

/** Compress a few blocks spread over an opaque file to see whether a full pass is worth it. */
async function worthPacking(src: FileHandle, size: number, signal?: AbortSignal): Promise<boolean> {
  const blocks = Math.floor(size / BLOCK_BYTES);
  let raw = 0;
  let stored = 0;
  for (let i = 0; i < PROBE_BLOCKS; i++) {
    signal?.throwIfAborted();
    const block = Math.floor((i * (blocks - 1)) / (PROBE_BLOCKS - 1));
    const data = await readExact(src, block * BLOCK_BYTES, BLOCK_BYTES);
    raw += data.length;
    stored += (await encodeBlock(data, "auto")).data.length;
  }
  return stored <= raw * (1 - MIN_SAVING);
}

/**
 * Pack `rel` of the archive in `dir`. On success the container is in place and
 * verified; the original is left for the caller to remove once it has recorded
 * the file as packed. `expectSha256` is the hash the original must have (the
 * Hub's LFS oid): a file that is already damaged is refused, not packed.
 */
export interface PackOptions extends Progress {
  expectSha256?: string | null;
  /** Keep the packed copy of a weights file whatever it saves (see `packCandidates`). */
  mayShare?: boolean;
}

export async function packFile(
  dir: string,
  rel: string,
  opts: PackOptions = {},
): Promise<PackResult> {
  try {
    return await packOnce(dir, rel, opts, null);
  } catch (err) {
    // An object this file shares with another turned out to be damaged. Pack
    // again, rewriting it from this file's copy, which also heals the other. The
    // damaged object stays where it is until its replacement has been checked.
    if (!(err instanceof PackCorruptError) || !err.objectId) throw err;
    return packOnce(dir, rel, opts, err.objectId);
  }
}

/** Whether a staged object decodes to exactly the bytes its name promises. */
async function objectMatches(path: string, id: string, length: number): Promise<boolean> {
  const fh = await open(path, "r");
  try {
    const { footer } = await readFooter(fh, ObjectFooter);
    if (footer.size !== length) return false;
    const hash = createHash("sha256");
    for await (const chunk of decodeRun(fh, 0, footer.size, footer.blocks, footer.block)) {
      hash.update(chunk);
    }
    return hash.digest("hex") === id;
  } finally {
    await fh.close();
  }
}

async function packOnce(
  dir: string,
  rel: string,
  opts: PackOptions,
  replace: string | null,
): Promise<PackResult> {
  const { signal } = opts;
  const final = packedPath(dir, rel);
  const staged = `${final}.tmp`;
  const created: string[] = [];
  const stagedObjects = new Set<string>();
  const touched = new Set<string>();
  const src = await open(filePath(dir, rel), "r");
  let out: FileHandle | null = null;
  try {
    const { size } = await src.stat();
    const tensors = await tensorLayout(src, size, rel);
    if (
      tensors.length === 0 &&
      size >= PROBE_MIN_BYTES &&
      !(await worthPacking(src, size, signal))
    ) {
      return NOT_KEPT;
    }

    await mkdir(dirname(staged), { recursive: true });
    out = await open(staged, "w");
    const sink: Sink = { fh: out, position: 0 };
    const whole = createHash("sha256");
    const segs: FileFooter["segs"] = [];
    let objectBytes = 0;
    let sharedBytes = 0;

    const seen = (raw: Buffer) => {
      whole.update(raw);
      opts.onBytes?.(raw.length / 2);
    };
    const madeDirs = new Set<string>();
    const ensureDir = async (path: string) => {
      if (madeDirs.has(path)) return;
      await mkdir(path, { recursive: true });
      madeDirs.add(path);
    };

    for (const seg of planSegments(tensors, size)) {
      if (seg.kind === "inline") {
        const source = tap(rawBlocks(src, seg.offset, seg.length, signal), seen);
        segs.push(["i", seg.length, await encodeBlocks(source, "auto", sink)]);
        continue;
      }
      // Hash the tensor first: one that is already stored costs a read and nothing else.
      const hash = createHash("sha256");
      const held: Buffer[] | null = seg.length <= HOLD_BYTES ? [] : null;
      for await (const raw of rawBlocks(src, seg.offset, seg.length, signal)) {
        seen(raw);
        hash.update(raw);
        held?.push(raw);
      }
      const id = hash.digest("hex");
      segs.push(["o", seg.length, id]);
      const target = objectPath(dir, id);
      const replacing = id === replace;
      if (!replacing && (await isFile(target))) {
        // Synced below like a new one: an earlier run may have stopped between
        // renaming it into place and syncing its directory.
        touched.add(dirname(target));
        sharedBytes += seg.length;
        continue;
      }
      await ensureDir(objectsDir(dir));
      const stagedObject = join(objectsDir(dir), `.tmp-${randomUUID()}`);
      stagedObjects.add(stagedObject);
      const object = await open(stagedObject, "w");
      try {
        const objectSink: Sink = { fh: object, position: 0 };
        // A tensor too large to hold is read again; the read-back check below
        // catches a file that changed in between.
        const source = held ?? rawBlocks(src, seg.offset, seg.length, signal);
        const footer: ObjectFooter = {
          v: 1,
          kind: "object",
          size: seg.length,
          block: BLOCK_BYTES,
          blocks: await encodeBlocks(source, seg.width, objectSink),
        };
        objectBytes += await writeFooter(object, objectSink.position, footer);
        await object.datasync();
      } finally {
        await object.close();
      }
      if (replacing && !(await objectMatches(stagedObject, id, seg.length))) {
        throw new PackCorruptError(`could not rewrite the damaged object ${id.slice(0, 12)}`);
      }
      await ensureDir(dirname(target));
      await rename(stagedObject, target);
      stagedObjects.delete(stagedObject);
      // A replacement is other files' data too: it stays even if this pack is abandoned.
      if (!replacing) created.push(id);
      touched.add(dirname(target));
    }

    const sha256 = whole.digest("hex");
    if (opts.expectSha256 && opts.expectSha256 !== sha256) {
      throw new Error(`${rel} no longer matches its hash on the Hub; verify and repair it first`);
    }
    const footer: FileFooter = { v: 1, kind: "file", size, sha256, block: BLOCK_BYTES, segs };
    const containerBytes = await writeFooter(out, sink.position, footer);
    await out.datasync();
    await out.close();
    out = null;

    const sharing = opts.mayShare === true && tensors.length > 0;
    if (!sharing && containerBytes + objectBytes > size * (1 - MIN_SAVING)) {
      await discard(dir, staged, stagedObjects, created);
      return NOT_KEPT;
    }

    // Read it back: only a container that decodes to the original may replace it.
    const decoded = await hashOf(dir, staged, createHash("sha256"), opts, 0.5);
    if (decoded !== sha256) throw new PackCorruptError(`${rel} did not survive packing`);

    const synced = new Set<string>();
    for (const d of touched) await syncUpTo(d, dir, synced);
    await rename(staged, final);
    synced.delete(dirname(final));
    await syncUpTo(dirname(final), dir, synced);
    return { kept: true, containerBytes, objectBytes, sharedBytes };
  } catch (err) {
    await out?.close().catch(() => {});
    await discard(dir, staged, stagedObjects, created);
    throw err;
  } finally {
    await src.close();
  }
}

/** Undo a pack that is not kept: the staged container and the objects it added. */
async function discard(
  dir: string,
  staged: string,
  stagedObjects: Iterable<string>,
  created: string[],
): Promise<void> {
  await rm(staged, { force: true });
  for (const path of stagedObjects) await rm(path, { force: true });
  for (const id of created) await rm(objectPath(dir, id), { force: true });
}

/**
 * Whether `path` is a file. Only "no such file" counts as absent: a share that
 * fails to answer must not make a stored object look missing and get rewritten.
 */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

// ------------------------------------------------------------------ cleaning

/**
 * Remove what no packed file needs any more: containers of files that are no
 * longer recorded as packed, shared objects nothing refers to, and staging
 * leftovers. Returns the bytes the remaining objects hold.
 *
 * It never touches an original file. If a container that should be read cannot
 * be, no object is deleted: an object's only record of who needs it is in the
 * containers.
 */
export async function sweepPacked(dir: string, meta: { files: MetaFile[] }): Promise<number> {
  // A case-insensitive or normalizing filesystem (SMB, APFS, exFAT) can hand a
  // name back in another spelling than the repo's. A container is live if its
  // folded name matches, or if it is the very file a live path opens; both
  // checks can only ever keep a container too many.
  const fold = foldPath;
  const live = new Set<string>();
  const liveFiles = new Set<string>();
  const needed = new Set<string>();
  let readable = true;
  for (const f of meta.files) {
    if (f.packed == null) continue;
    const container = packedPath(dir, f.path);
    live.add(fold(container));
    const id = await fileIdentity(container);
    if (id) liveFiles.add(id);
    try {
      for (const id of (await packedInfo(container)).objects) needed.add(id);
    } catch {
      readable = false;
    }
  }

  for (const f of await walkFiles(packedDir(dir))) {
    const abs = join(packedDir(dir), ...f.rel.split("/"));
    if (live.has(fold(abs))) continue;
    if (!abs.endsWith(PACKED_SUFFIX) && !abs.endsWith(`${PACKED_SUFFIX}.tmp`)) continue;
    const id = await fileIdentity(abs);
    if (id === null || liveFiles.has(id)) continue; // unreadable, or a live container by another name
    await rm(abs, { force: true });
    await pruneEmptyDirs(abs, packedDir(dir));
  }

  let objectBytes = 0;
  for (const f of await walkFiles(objectsDir(dir))) {
    const abs = join(objectsDir(dir), ...f.rel.split("/"));
    const name = f.rel.split("/").at(-1) ?? "";
    // Ids are lowercase hex; a share may list the files in another case.
    if (needed.has(name.toLowerCase()) || (!readable && !name.startsWith(".tmp-"))) {
      objectBytes += f.size;
      continue;
    }
    await rm(abs, { force: true });
    await pruneEmptyDirs(abs, objectsDir(dir));
  }
  for (const d of [packedDir(dir), objectsDir(dir)]) await removeIfEmpty(d);
  return objectBytes;
}

/** What the filesystem says a path is (device and inode), or null when it cannot be read. */
async function fileIdentity(path: string): Promise<string | null> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

async function removeIfEmpty(dir: string): Promise<void> {
  try {
    if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true });
  } catch {
    // not there
  }
}
