/**
 * Lossless block codec for packed files.
 *
 * General-purpose compressors do little for model weights: the mantissa bytes of
 * a float are noise, and they sit between the sign/exponent bytes that do
 * repeat. Splitting a block into byte planes (all first bytes, then all second
 * bytes, …) puts the compressible bytes side by side, so zstd saves about 29%
 * on BF16 and 15% on FP16/FP32 where it saves 22% and 8% on the same bytes
 * unsplit. Width 1 is plain zstd, which is what text, JSON and quantized
 * weights get.
 *
 * Every block is an independent zstd frame with a content checksum, so a
 * damaged block is detected when it is read and blocks can be decoded in
 * parallel or out of order.
 */
import { promisify } from "node:util";
import { constants, zstdCompress, zstdCompressSync, zstdDecompress } from "node:zlib";

/** Raw bytes per block. A multiple of every element width. */
export const BLOCK_BYTES = 4 * 1024 * 1024;

/** Element widths the encoder chooses between. */
export const WIDTHS = [1, 2, 4, 8] as const;
export type Width = (typeof WIDTHS)[number];

/** Largest plane count a reader accepts (the encoder only writes `WIDTHS`). */
export const MAX_PLANES = 4096;

/** How a block is stored: 0 = as is, n = zstd over n byte planes. */
export type Method = number;

export interface EncodedBlock {
  data: Buffer;
  method: Method;
}

/** A packed block or container that does not decode. */
export class PackCorruptError extends Error {
  /** The shared object that is damaged or missing, when that is the cause. */
  objectId: string | null;
  constructor(message: string, objectId: string | null = null) {
    super(message);
    this.name = "PackCorruptError";
    this.objectId = objectId;
  }
}

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

// Level 3: on weights, higher levels cost 5-10x the time for under two points.
const ENCODE = {
  params: { [constants.ZSTD_c_compressionLevel]: 3, [constants.ZSTD_c_checksumFlag]: 1 },
};
const PROBE = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };

/**
 * Rearrange `src` into `width` planes: every width-th byte starting at 0, then
 * at 1, and so on. Bytes past the last whole element follow unchanged.
 */
export function splitPlanes(src: Buffer, width: number): Buffer {
  if (width <= 1) return src;
  const n = Math.floor(src.length / width);
  const whole = n * width;
  const out = Buffer.allocUnsafe(src.length);
  for (let p = 0; p < width; p++) {
    let o = p * n;
    for (let i = p; i < whole; i += width) out[o++] = src[i] as number;
  }
  src.copy(out, whole, whole);
  return out;
}

/** The inverse of `splitPlanes`. */
export function joinPlanes(src: Buffer, width: number): Buffer {
  if (width <= 1) return src;
  const n = Math.floor(src.length / width);
  const whole = n * width;
  const out = Buffer.allocUnsafe(src.length);
  for (let p = 0; p < width; p++) {
    let i = p * n;
    for (let o = p; o < whole; o += width) out[o] = src[i++] as number;
  }
  src.copy(out, whole, whole);
  return out;
}

const SAMPLE_SLICE = 64 * 1024;

/** A few slices of `raw`, each starting on an 8-byte boundary, as one buffer. */
function sample(raw: Buffer): Buffer {
  if (raw.length <= SAMPLE_SLICE * 3) return raw.subarray(0, raw.length - (raw.length % 8));
  const at = (frac: number) => {
    const start = Math.floor((raw.length - SAMPLE_SLICE) * frac);
    return start - (start % 8);
  };
  return Buffer.concat([0, 0.5, 1].map((frac) => raw.subarray(at(frac), at(frac) + SAMPLE_SLICE)));
}

/**
 * Pick the element width that compresses `raw` best, judged on a sample. Used
 * for data whose layout is unknown (pickles, ONNX, Arrow, …). A wider element
 * has to beat a narrower one clearly, so plain data stays at width 1.
 */
export function chooseWidth(raw: Buffer): Width {
  const s = sample(raw);
  if (s.length < 1024) return 1;
  let best: Width = 1;
  let bestSize = Number.POSITIVE_INFINITY;
  for (const width of WIDTHS) {
    const size = zstdCompressSync(splitPlanes(s, width), PROBE).length;
    if (size < bestSize * 0.98) {
      best = width;
      bestSize = size;
    }
  }
  return best;
}

/** Compress one block. A block that would not shrink is kept as is (method 0). */
export async function encodeBlock(raw: Buffer, width: Width | "auto"): Promise<EncodedBlock> {
  const w = width === "auto" ? chooseWidth(raw) : width;
  const data = await compress(splitPlanes(raw, w), ENCODE);
  return data.length < raw.length ? { data, method: w } : { data: raw, method: 0 };
}

/** Restore one block to its `rawLength` original bytes. */
export async function decodeBlock(
  data: Buffer,
  method: Method,
  rawLength: number,
): Promise<Buffer> {
  if (method === 0) {
    if (data.length !== rawLength) throw new PackCorruptError("stored block has the wrong size");
    return data;
  }
  if (!Number.isInteger(method) || method < 1 || method > MAX_PLANES) {
    throw new PackCorruptError(`unknown block method ${method}`);
  }
  let planes: Buffer;
  try {
    planes = await decompress(data, { maxOutputLength: rawLength });
  } catch (err) {
    throw new PackCorruptError(`block does not decompress: ${(err as Error).message}`);
  }
  if (planes.length !== rawLength) throw new PackCorruptError("block decodes to the wrong size");
  return joinPlanes(planes, method);
}
