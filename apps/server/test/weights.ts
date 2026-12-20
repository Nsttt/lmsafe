/**
 * Synthetic weight files for tests: data shaped like real model weights (noisy
 * low bytes, repetitive sign/exponent bytes) inside minimal but valid
 * safetensors and GGUF containers.
 */

/**
 * Incompressible pseudo-random bytes (xorshift32). The fake Hub's `bytes()`
 * repeats after a short cycle, which is fine for transfers but compresses to
 * nothing, so it cannot stand in for weights.
 */
export function noise(n: number, seed = 1): Buffer {
  const out = Buffer.alloc(n);
  let x = (Math.imul(seed, 2654435761) | 1) >>> 0;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x >>> 11;
  }
  return out;
}

const EXPONENTS = [0x3c, 0x3c, 0x3c, 0x3d, 0x3d, 0xbc, 0xbc, 0xbd, 0x3b, 0xbb, 0x3e, 0xbe];

/** `count` 16-bit floats: a random mantissa byte, then an exponent byte from a small set. */
export function floats16(count: number, seed = 1): Buffer {
  const out = noise(count * 2, seed);
  for (let i = 1; i < out.length; i += 2) {
    out[i] = EXPONENTS[(out[i] as number) % EXPONENTS.length] as number;
  }
  return out;
}

/** `count` 32-bit floats: three random mantissa bytes, then an exponent byte. */
export function floats32(count: number, seed = 1): Buffer {
  const out = noise(count * 4, seed);
  for (let i = 3; i < out.length; i += 4) {
    out[i] = EXPONENTS[(out[i] as number) % EXPONENTS.length] as number;
  }
  return out;
}

const WIDTH: Record<string, number> = { F32: 4, F16: 2, BF16: 2, U8: 1 };

export function safetensors(tensors: Record<string, { dtype: string; data: Buffer }>): Buffer {
  const header: Record<string, unknown> = { __metadata__: { format: "pt" } };
  let offset = 0;
  for (const [name, t] of Object.entries(tensors)) {
    header[name] = {
      dtype: t.dtype,
      shape: [t.data.length / (WIDTH[t.dtype] ?? 1)],
      data_offsets: [offset, offset + t.data.length],
    };
    offset += t.data.length;
  }
  let json = JSON.stringify(header);
  json += " ".repeat((8 - (json.length % 8)) % 8);
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([length, Buffer.from(json), ...Object.values(tensors).map((t) => t.data)]);
}

/** GGML tensor types used by the fixtures. */
export const GGML = { F32: 0, F16: 1, Q4_K: 12, Q6_K: 14, Q8_0: 8 } as const;

const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};
const u64 = (v: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b;
};
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);

export function gguf(
  tensors: { name: string; type: number; data: Buffer }[],
  opts: { alignment?: number; vocabulary?: number } = {},
): Buffer {
  const alignment = opts.alignment ?? 32;
  const pad = (n: number) => (alignment - (n % alignment)) % alignment;
  const vocabulary = Array.from({ length: opts.vocabulary ?? 3 }, (_, i) => `token-${i}`);
  const metadata = [
    Buffer.concat([str("general.architecture"), u32(8), str("test")]),
    Buffer.concat([
      str("tokenizer.ggml.tokens"),
      u32(9),
      u32(8),
      u64(vocabulary.length),
      ...vocabulary.map(str),
    ]),
    Buffer.concat([str("tokenizer.ggml.scores"), u32(9), u32(6), u64(3), Buffer.alloc(12)]),
    ...(opts.alignment ? [Buffer.concat([str("general.alignment"), u32(4), u32(alignment)])] : []),
  ];
  let offset = 0;
  const infos = tensors.map((t) => {
    const info = Buffer.concat([str(t.name), u32(1), u64(t.data.length), u32(t.type), u64(offset)]);
    offset += t.data.length + pad(t.data.length);
    return info;
  });
  const head = Buffer.concat([
    Buffer.from("GGUF"),
    u32(3),
    u64(tensors.length),
    u64(metadata.length),
    ...metadata,
    ...infos,
  ]);
  return Buffer.concat([
    head,
    Buffer.alloc(pad(head.length)),
    ...tensors.flatMap((t, i) =>
      i === tensors.length - 1 ? [t.data] : [t.data, Buffer.alloc(pad(t.data.length))],
    ),
  ]);
}
