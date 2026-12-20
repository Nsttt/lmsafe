import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ArchiveMeta,
  buildMeta,
  objectPath,
  objectsDir,
  packedDir,
  packedPath,
  preferPlainFiles,
} from "../src/fs/archive-dir.ts";
import { walkFiles } from "../src/fs/util.ts";
import {
  BLOCK_BYTES,
  chooseWidth,
  decodeBlock,
  encodeBlock,
  joinPlanes,
  PackCorruptError,
  splitPlanes,
} from "../src/pack/codec.ts";
import { tensorLayout } from "../src/pack/layout.ts";
import {
  hashPacked,
  packCandidates,
  packedInfo,
  packFile,
  planSegments,
  readPacked,
  sweepPacked,
  unpackTo,
} from "../src/pack/store.ts";
import { floats16, floats32, GGML, gguf, noise, safetensors } from "./weights.ts";

const MB = 1024 * 1024;
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("byte planes", () => {
  it("round-trips every width, ragged lengths included", () => {
    for (const width of [1, 2, 3, 4, 8, 34]) {
      for (const length of [0, 1, width - 1, width, width * 7 + 3, 10_001]) {
        const raw = noise(Math.max(0, length), width + length);
        expect(joinPlanes(splitPlanes(raw, width), width).equals(raw)).toBe(true);
      }
    }
    expect([...splitPlanes(Buffer.from([1, 2, 3, 4, 5, 6, 7]), 2)]).toEqual([1, 3, 5, 2, 4, 6, 7]);
  });

  it("compresses floats far better split than unsplit", async () => {
    const raw = floats16(MB, 3);
    const split = await encodeBlock(raw, 2);
    const plain = await encodeBlock(raw, 1);
    expect(split.method).toBe(2);
    expect(split.data.length).toBeLessThan(raw.length * 0.75);
    expect(split.data.length).toBeLessThan(plain.data.length * 0.95);
    expect((await decodeBlock(split.data, split.method, raw.length)).equals(raw)).toBe(true);
  });

  it("finds the element width of unlabelled data", () => {
    expect(chooseWidth(floats16(MB, 1))).toBe(2);
    expect(chooseWidth(floats32(MB / 2, 1))).toBe(4);
    expect(chooseWidth(Buffer.from("the quick brown fox ".repeat(20_000)))).toBe(1);
    expect(chooseWidth(noise(MB, 9))).toBe(1);
  });

  it("stores a block that would not shrink as it is", async () => {
    const raw = noise(200_000, 4);
    const block = await encodeBlock(raw, "auto");
    expect(block.method).toBe(0);
    expect((await decodeBlock(block.data, 0, raw.length)).equals(raw)).toBe(true);
  });

  it("rejects a damaged block instead of returning wrong bytes", async () => {
    const raw = floats16(100_000, 5);
    const { data, method } = await encodeBlock(raw, 2);
    for (const at of [8, Math.floor(data.length / 2), data.length - 2]) {
      const damaged = Buffer.from(data);
      damaged[at] = (damaged[at] as number) ^ 0x55;
      await expect(decodeBlock(damaged, method, raw.length)).rejects.toThrow(PackCorruptError);
    }
    await expect(
      decodeBlock(data.subarray(0, data.length - 9), method, raw.length),
    ).rejects.toThrow(PackCorruptError);
    await expect(decodeBlock(data, method, raw.length + 2)).rejects.toThrow(PackCorruptError);
  });
});

describe("packed files", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lmsafe-pack-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const put = async (rel: string, data: Buffer) => {
    const path = join(dir, ...rel.split("/"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
    return path;
  };
  const layoutOf = async (rel: string) => {
    const fh = await open(join(dir, rel), "r");
    try {
      return await tensorLayout(fh, (await fh.stat()).size, rel);
    } finally {
      await fh.close();
    }
  };
  const restored = async (rel: string) => {
    const parts: Buffer[] = [];
    for await (const chunk of readPacked(dir, packedPath(dir, rel))) parts.push(chunk);
    return Buffer.concat(parts);
  };
  const objectCount = async () => (await walkFiles(objectsDir(dir))).length;

  it("reads the tensor layout of safetensors and GGUF files", async () => {
    const st = safetensors({
      a: { dtype: "F32", data: floats32(1000, 1) },
      b: { dtype: "BF16", data: floats16(3000, 2) },
      c: { dtype: "U8", data: noise(77, 3) },
    });
    await put("m.safetensors", st);
    const tensors = await layoutOf("m.safetensors");
    expect(tensors.map((t) => [t.length, t.width])).toEqual([
      [4000, 4],
      [6000, 2],
      [77, 1],
    ]);
    expect((tensors.at(-1)?.offset ?? 0) + 77).toBe(st.length);

    // A vocabulary larger than the first read window, and a non-default alignment.
    const g = gguf(
      [
        { name: "tok", type: GGML.F16, data: floats16(500, 4) },
        { name: "w", type: GGML.Q4_K, data: noise(1440, 5) },
        { name: "n", type: GGML.F32, data: floats32(10, 6) },
      ],
      { alignment: 64, vocabulary: 400_000 },
    );
    await put("m.gguf", g);
    const q = await layoutOf("m.gguf");
    expect(q.map((t) => t.width)).toEqual([2, 1, 4]);
    expect(q[0]?.length).toBe(1024); // 1000 bytes padded to the alignment
    expect(q[2]?.length).toBe(40); // the last tensor runs to the end of the file
    expect(q.every((t) => t.offset % 64 === 0)).toBe(true);
    expect(g.subarray(q[2]?.offset).equals(floats32(10, 6))).toBe(true);
  });

  it("treats a file it cannot parse as opaque", async () => {
    await put("junk.safetensors", noise(5000, 1));
    await put("junk.gguf", Buffer.concat([Buffer.from("GGUF"), noise(5000, 2)]));
    await put("overlap.safetensors", overlapping());
    for (const rel of ["junk.safetensors", "junk.gguf", "overlap.safetensors"]) {
      expect(await layoutOf(rel)).toEqual([]);
    }
    expect(planSegments([], 100)).toEqual([{ kind: "inline", offset: 0, length: 100 }]);
  });

  it("packs a weights file and restores it byte for byte", async () => {
    const original = safetensors({
      embed: { dtype: "BF16", data: floats16(3 * MB, 1) }, // spans more than one block
      layer: { dtype: "F32", data: floats32(MB / 2, 2) },
      bias: { dtype: "BF16", data: floats16(64, 3) }, // small: stays in the container
    });
    const path = await put("sub/model.safetensors", original);
    expect(original.length).toBeGreaterThan(BLOCK_BYTES);

    const result = await packFile(dir, "sub/model.safetensors", { expectSha256: sha256(original) });
    expect(result.kept).toBe(true);
    expect(result.containerBytes + result.objectBytes).toBeLessThan(original.length * 0.8);
    expect(await objectCount()).toBe(2);
    expect((await stat(path)).size).toBe(original.length); // the original is the caller's to remove

    const info = await packedInfo(packedPath(dir, "sub/model.safetensors"));
    expect(info).toMatchObject({ size: original.length, sha256: sha256(original) });
    expect(info.objects).toHaveLength(2);
    expect((await restored("sub/model.safetensors")).equals(original)).toBe(true);
    expect(await hashPacked(dir, "sub/model.safetensors", "sha256")).toBe(sha256(original));
    const blob = createHash("sha1").update(`blob ${original.length}\0`).update(original);
    expect(await hashPacked(dir, "sub/model.safetensors", "gitblob")).toBe(blob.digest("hex"));

    const out = join(dir, "restored.bin");
    expect(await unpackTo(dir, "sub/model.safetensors", out)).toBe(sha256(original));
    expect((await readFile(out)).equals(original)).toBe(true);
  });

  it("stores a tensor that two files share once", async () => {
    const shared = noise(2 * MB, 7); // quantized weights: nothing to gain except sharing
    const a = gguf([
      { name: "blk.0", type: GGML.Q4_K, data: shared },
      { name: "blk.1", type: GGML.Q6_K, data: floats16(MB, 8) },
    ]);
    const b = gguf([
      { name: "blk.0", type: GGML.Q4_K, data: shared },
      { name: "blk.1", type: GGML.Q8_0, data: floats16(MB, 9) },
    ]);
    await put("a.gguf", a);
    await put("b.gguf", b);

    const first = await packFile(dir, "a.gguf", { mayShare: true });
    const second = await packFile(dir, "b.gguf", { mayShare: true });
    expect(first).toMatchObject({ kept: true, sharedBytes: 0 });
    expect(second).toMatchObject({ kept: true, sharedBytes: shared.length });
    expect(second.objectBytes).toBeLessThan(first.objectBytes - MB);
    expect(await objectCount()).toBe(3);
    expect((await restored("a.gguf")).equals(a)).toBe(true);
    expect((await restored("b.gguf")).equals(b)).toBe(true);

    // Dropping one file keeps what the other still needs.
    const meta = { files: [file("b.gguf", b, await containerSize("b.gguf"))] };
    await sweepPacked(dir, meta);
    expect(await objectCount()).toBe(2);
    await expect(stat(packedPath(dir, "a.gguf"))).rejects.toThrow();
    expect((await restored("b.gguf")).equals(b)).toBe(true);
    await sweepPacked(dir, { files: [] });
    await expect(stat(packedDir(dir))).rejects.toThrow();
    await expect(stat(objectsDir(dir))).rejects.toThrow();
  });

  it("leaves a file alone when packing saves too little", async () => {
    await put("noise.bin", noise(3 * MB, 1));
    await put("noise.gguf", gguf([{ name: "w", type: GGML.Q4_K, data: noise(3 * MB, 2) }]));
    for (const rel of ["noise.bin", "noise.gguf"]) {
      expect(await packFile(dir, rel)).toMatchObject({ kept: false, containerBytes: 0 });
    }
    expect(await walkFiles(join(dir, ".lmsafe"))).toEqual([]);
  });

  it("refuses to pack a file that no longer matches its hash", async () => {
    await put("m.safetensors", safetensors({ w: { dtype: "F16", data: floats16(MB, 1) } }));
    await expect(packFile(dir, "m.safetensors", { expectSha256: "0".repeat(64) })).rejects.toThrow(
      /no longer matches its hash/,
    );
    expect(await walkFiles(join(dir, ".lmsafe"))).toEqual([]);
  });

  it("notices a damaged shared object, and repacking heals it", async () => {
    const tensor = floats16(MB, 4);
    const one = safetensors({ w: { dtype: "F16", data: tensor } });
    const two = safetensors({
      w: { dtype: "F16", data: tensor },
      x: { dtype: "U8", data: noise(9, 1) },
    });
    await put("one.safetensors", one);
    await put("two.safetensors", two);
    await packFile(dir, "one.safetensors");
    const [id] = (await packedInfo(packedPath(dir, "one.safetensors"))).objects;
    const object = objectPath(dir, id as string);

    const damaged = await readFile(object);
    damaged[1000] = (damaged[1000] as number) ^ 0xff;
    await writeFile(object, damaged);
    const failure = await hashPacked(dir, "one.safetensors", "sha256").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PackCorruptError);
    expect((failure as PackCorruptError).objectId).toBe(id);

    await rm(object);
    await expect(restored("one.safetensors")).rejects.toThrow(/missing/);

    // Packing a second file with the same tensor finds the damage and rewrites the object.
    await writeFile(object, damaged);
    expect(await packFile(dir, "two.safetensors")).toMatchObject({ kept: true });
    expect((await restored("one.safetensors")).equals(one)).toBe(true);
    expect((await restored("two.safetensors")).equals(two)).toBe(true);
  });

  it("stops cleanly when aborted", async () => {
    await put("m.safetensors", safetensors({ w: { dtype: "F16", data: floats16(6 * MB, 1) } }));
    const controller = new AbortController();
    const run = packFile(dir, "m.safetensors", {
      signal: controller.signal,
      onBytes: () => controller.abort(new DOMException("stop", "AbortError")),
    });
    await expect(run).rejects.toThrow("stop");
    expect(await walkFiles(join(dir, ".lmsafe"))).toEqual([]);
  });

  it("fails a read on a damaged early block of a long tensor without an unhandled rejection", async () => {
    // Four blocks: the first is decoding while the next ones are still being read.
    const original = safetensors({ w: { dtype: "F16", data: floats16(7 * MB, 2) } });
    await put("long.safetensors", original);
    await packFile(dir, "long.safetensors");
    const [id] = (await packedInfo(packedPath(dir, "long.safetensors"))).objects;
    const object = objectPath(dir, id as string);
    const damaged = await readFile(object);
    damaged[4096] = (damaged[4096] as number) ^ 0xff;
    await writeFile(object, damaged);
    await expect(hashPacked(dir, "long.safetensors", "sha256")).rejects.toThrow(PackCorruptError);
    await expect(unpackTo(dir, "long.safetensors", join(dir, "out.bin"))).rejects.toThrow(
      PackCorruptError,
    );
    await expect(stat(join(dir, "out.bin"))).rejects.toThrow(); // nothing half restored is left
  });

  it("never removes an original while cleaning up", async () => {
    const original = safetensors({ w: { dtype: "F16", data: floats16(MB, 3) } });
    const path = await put("keep.safetensors", original);
    await packFile(dir, "keep.safetensors");
    const packed = await containerSize("keep.safetensors");
    const meta = { files: [file("keep.safetensors", original, packed)] };
    await sweepPacked(dir, meta);
    expect((await readFile(path)).equals(original)).toBe(true);

    // Both copies on disk is what an interruption leaves: the plain file wins,
    // and only then is the container, no longer on record, swept.
    const archive = { ...EMPTY_META, files: meta.files };
    expect(await preferPlainFiles(dir, archive)).toBe(true);
    expect(archive.files[0]?.packed).toBeUndefined();
    expect(await preferPlainFiles(dir, archive)).toBe(false);
    await sweepPacked(dir, archive);
    expect(await walkFiles(join(dir, ".lmsafe"))).toEqual([]);
    expect((await readFile(path)).equals(original)).toBe(true);
  });

  it("keeps a container whose name the filesystem spells differently", async () => {
    // SMB, APFS and exFAT fold case: a repo's `Sub/` can come back as `sub/`.
    const original = safetensors({ w: { dtype: "F16", data: floats16(MB, 6) } });
    await put("Sub/Model.safetensors", original);
    await packFile(dir, "Sub/Model.safetensors");
    const packed = await containerSize("Sub/Model.safetensors");
    await sweepPacked(dir, { files: [file("sub/model.safetensors", original, packed)] });
    expect((await restored("Sub/Model.safetensors")).equals(original)).toBe(true);
  });

  it("never packs files whose paths a case-insensitive store would merge", () => {
    const entry = (path: string) => ({ path, size: 20 * MB, lfs: true, rhash: path });
    const picked = packCandidates([
      entry("Model.safetensors"),
      entry("model.safetensors"),
      entry("other.safetensors"),
      { ...entry("small.safetensors"), size: 1000 },
    ]);
    expect(picked.map((c) => c.file.path)).toEqual(["other.safetensors"]);
  });

  it("keeps a packed file on record until the version replacing it is in", () => {
    const info = (hash: string, size: number) => ({
      id: "org/m",
      sha: "f".repeat(40),
      gated: false,
      pipelineTag: null,
      libraryName: null,
      files: [
        { path: "a.gguf", size, lfs: true, rhash: hash },
        { path: "b.gguf", size: 20, lfs: true, rhash: "b" },
      ],
    });
    const previous = {
      ...EMPTY_META,
      objectBytes: 99,
      files: [
        { path: "a.gguf", size: 10, lfs: true, rhash: "a", packed: 7 },
        { path: "b.gguf", size: 20, lfs: true, rhash: "b", packed: 8, incompressible: true },
      ],
    };
    const same = buildMeta(info("a", 10), "main", null, previous);
    expect(same.files.map((f) => f.packed)).toEqual([7, 8]);
    expect(same.refetch).toEqual([]);
    expect(same.objectBytes).toBe(99);

    // Upstream changed a.gguf: its packed copy is the old version, kept on record
    // (so nothing sweeps it) and queued for refetching (so it is not counted as present).
    const changed = buildMeta(info("a2", 11), "main", null, previous);
    expect(changed.files[0]).toMatchObject({ rhash: "a2", size: 11, packed: 7 });
    expect(changed.refetch).toEqual(["a.gguf"]);
    expect(changed.files[1]).toMatchObject({ packed: 8, incompressible: true });
  });

  async function containerSize(rel: string) {
    return (await stat(packedPath(dir, rel))).size;
  }
});

const EMPTY_META: ArchiveMeta = {
  version: 1,
  repoId: "org/m",
  revision: "main",
  sha: "0".repeat(40),
  archivedAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
  fullSnapshot: true,
  pipelineTag: null,
  libraryName: null,
  files: [],
  refetch: [],
  objectBytes: 0,
};

function file(path: string, data: Buffer, packed: number) {
  return { path, size: data.length, lfs: true, rhash: sha256(data), packed };
}

/** A safetensors header whose tensors overlap. */
function overlapping(): Buffer {
  const json = JSON.stringify({
    a: { dtype: "F32", shape: [2], data_offsets: [0, 8] },
    b: { dtype: "F32", shape: [2], data_offsets: [4, 12] },
  });
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([length, Buffer.from(json), Buffer.alloc(12)]);
}
