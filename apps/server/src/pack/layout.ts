/**
 * Where the tensors sit inside a weights file.
 *
 * Packing uses this twice: a tensor's element width picks its byte-plane split,
 * and tensor boundaries are what lets identical tensors in different files be
 * stored once (the K-quant variants of one GGUF repo share most of theirs).
 *
 * Only the two self-describing formats are parsed, safetensors and GGUF. A file
 * that is neither, or that does not parse cleanly, yields no tensors and is
 * packed as opaque data instead; nothing here can make packing lossy, since
 * every packed file is decoded and hashed before its original is removed.
 */
import type { FileHandle } from "node:fs/promises";
import type { Width } from "./codec.ts";

export interface TensorExtent {
  /** Absolute byte offset in the file. */
  offset: number;
  length: number;
  /** Bytes per element. */
  width: Width;
}

export async function readExact(fh: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, position + got);
    if (bytesRead === 0) throw new Error("unexpected end of file");
    got += bytesRead;
  }
  return buf;
}

/** Tensors of `name`, sorted and non-overlapping; empty when the layout is unknown. */
export async function tensorLayout(
  fh: FileHandle,
  size: number,
  name: string,
): Promise<TensorExtent[]> {
  const lower = name.toLowerCase();
  try {
    let found: TensorExtent[] = [];
    if (lower.endsWith(".safetensors")) found = await safetensors(fh, size);
    else if (lower.endsWith(".gguf")) found = await gguf(fh, size);
    return validated(found, size);
  } catch {
    return [];
  }
}

/** Reject a layout that overlaps or leaves the file: better opaque than wrong. */
function validated(tensors: TensorExtent[], size: number): TensorExtent[] {
  const sorted = tensors.filter((t) => t.length > 0).sort((a, b) => a.offset - b.offset);
  let end = 0;
  for (const t of sorted) {
    if (!Number.isSafeInteger(t.offset) || !Number.isSafeInteger(t.length)) return [];
    if (t.offset < end || t.offset + t.length > size) return [];
    end = t.offset + t.length;
  }
  return sorted;
}

// ---------------------------------------------------------------- safetensors

const SAFETENSORS_WIDTH: Record<string, Width> = {
  F64: 8,
  I64: 8,
  U64: 8,
  F32: 4,
  I32: 4,
  U32: 4,
  F16: 2,
  BF16: 2,
  I16: 2,
  U16: 2,
};

const MAX_SAFETENSORS_HEADER = 256 * 1024 * 1024;

/** `u64 header length | JSON header | tensor data`, offsets relative to the data. */
async function safetensors(fh: FileHandle, size: number): Promise<TensorExtent[]> {
  if (size < 8) return [];
  const headerLength = Number((await readExact(fh, 0, 8)).readBigUInt64LE(0));
  if (headerLength < 2 || headerLength > MAX_SAFETENSORS_HEADER || 8 + headerLength > size) {
    return [];
  }
  const header: unknown = JSON.parse((await readExact(fh, 8, headerLength)).toString("utf8"));
  if (header === null || typeof header !== "object") return [];
  const base = 8 + headerLength;
  const out: TensorExtent[] = [];
  for (const [key, value] of Object.entries(header)) {
    if (key === "__metadata__") continue;
    const t = value as { dtype?: unknown; data_offsets?: unknown };
    const offsets = t.data_offsets;
    if (typeof t.dtype !== "string" || !Array.isArray(offsets) || offsets.length !== 2) return [];
    const [begin, end] = offsets as [unknown, unknown];
    if (typeof begin !== "number" || typeof end !== "number" || end < begin) return [];
    out.push({
      offset: base + begin,
      length: end - begin,
      width: SAFETENSORS_WIDTH[t.dtype] ?? 1,
    });
  }
  return out;
}

// ----------------------------------------------------------------------- GGUF

/** Fixed sizes of GGUF metadata value types; strings (8) and arrays (9) are variable. */
const GGUF_VALUE_BYTES: Record<number, number> = {
  0: 1,
  1: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  7: 1,
  10: 8,
  11: 8,
  12: 8,
};
const GGUF_STRING = 8;
const GGUF_ARRAY = 9;
const GGUF_UINT32 = 4;

/** Element widths of the unquantized GGML tensor types; quantized blocks are width 1. */
const GGML_WIDTH: Record<number, Width> = {
  0: 4, // F32
  1: 2, // F16
  25: 2, // I16
  26: 4, // I32
  27: 8, // I64
  28: 8, // F64
  30: 2, // BF16
};

class Cursor {
  readonly buf: Buffer;
  pos = 0;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  skip(n: number): void {
    if (n < 0 || this.pos + n > this.buf.length) throw new RangeError("past the window");
    this.pos += n;
  }
  u32(): number {
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64(): number {
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("value out of range");
    return Number(v);
  }
  string(): string {
    const n = this.u64();
    const start = this.pos;
    this.skip(n);
    return this.buf.toString("utf8", start, start + n);
  }
  value(type: number): void {
    if (type === GGUF_STRING) {
      this.skip(this.u64());
    } else if (type === GGUF_ARRAY) {
      const elementType = this.u32();
      const count = this.u64();
      const fixed = GGUF_VALUE_BYTES[elementType];
      if (fixed !== undefined) this.skip(fixed * count);
      else for (let i = 0; i < count; i++) this.value(elementType);
    } else {
      const fixed = GGUF_VALUE_BYTES[type];
      if (fixed === undefined) throw new Error(`unknown GGUF value type ${type}`);
      this.skip(fixed);
    }
  }
}

const GGUF_WINDOW = 4 * 1024 * 1024;
/** Real headers run to tens of MB at most; past this the file is packed as opaque data. */
const GGUF_MAX_HEADER = 64 * 1024 * 1024;
/** The largest models have a few thousand tensors. */
const GGUF_MAX_ENTRIES = 100_000;

/**
 * `magic | version | counts | metadata | tensor infos | padding | tensor data`.
 * The header's size is not recorded (a vocabulary can run to tens of MB), so
 * it is parsed from a window that grows until the parse fits.
 */
async function gguf(fh: FileHandle, size: number): Promise<TensorExtent[]> {
  for (let window = GGUF_WINDOW; ; window *= 4) {
    const buf = await readExact(fh, 0, Math.min(window, size));
    try {
      return parseGguf(buf, size);
    } catch (err) {
      const ranOut = err instanceof RangeError;
      // Never read more than the cap, however the header is (mis)written.
      if (!ranOut || buf.length >= size || window * 4 > GGUF_MAX_HEADER) return [];
    }
  }
}

function parseGguf(buf: Buffer, size: number): TensorExtent[] {
  const c = new Cursor(buf);
  if (buf.toString("latin1", 0, 4) !== "GGUF") return [];
  c.skip(4);
  const version = c.u32();
  if (version !== 2 && version !== 3) return []; // v1 lengths differ; big-endian reads as huge
  const tensorCount = c.u64();
  const metadataCount = c.u64();
  if (tensorCount > GGUF_MAX_ENTRIES || metadataCount > GGUF_MAX_ENTRIES) return [];
  let alignment = 32;
  for (let i = 0; i < metadataCount; i++) {
    const key = c.string();
    const type = c.u32();
    if (key === "general.alignment" && type === GGUF_UINT32) alignment = c.u32();
    else c.value(type);
  }
  if (alignment <= 0) return [];
  const infos: { type: number; offset: number }[] = [];
  for (let i = 0; i < tensorCount; i++) {
    c.string();
    const dimensions = c.u32();
    c.skip(8 * dimensions);
    const type = c.u32();
    infos.push({ type, offset: c.u64() });
  }
  const data = Math.ceil(c.pos / alignment) * alignment;
  infos.sort((a, b) => a.offset - b.offset);
  // A tensor runs to the next one, alignment padding included: the padding is
  // the same wherever the same tensor appears, so identical tensors still match.
  return infos.map((info, i) => {
    const next = infos[i + 1];
    const end = next ? data + next.offset : size;
    return {
      offset: data + info.offset,
      length: end - (data + info.offset),
      width: GGML_WIDTH[info.type] ?? 1,
    };
  });
}
