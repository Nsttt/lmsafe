/**
 * Memory (VRAM) estimates for running a model, shared by the server (which
 * attaches them to model details), the web app and the MCP tools so every
 * surface shows the same figures.
 *
 * These are estimates, never measurements. Each figure says what it is built
 * from, and anything the Hub does not tell us stays null ("unknown") rather
 * than being guessed:
 *
 * - weights: parameter count × bytes per weight for each dtype the Hub
 *   reports in safetensors metadata; failing that, the summed size of the
 *   weight files. For GGUF, the file size (all shards of a split file).
 * - KV cache: 2 (K and V) × layers × KV heads × head dim × context × 2 bytes
 *   (fp16), from the model's config.json, at a stated context length. Assumes
 *   full attention on every layer, so sliding-window and hybrid models need
 *   less. Unknown when there is no usable config.
 * - overhead: a flat share of the weights for activations and runtime buffers.
 */
import { z } from "zod";
import { isJsonObject, type JsonObject } from "./json.ts";

/** Context length the KV cache is sized for (or the model's maximum, if smaller). */
export const DEFAULT_CONTEXT_TOKENS = 8192;
/** Activations and runtime buffers, as a share of the weights. */
export const OVERHEAD_RATIO = 0.1;
/** KV cache element size: fp16, the default in llama.cpp, vLLM and transformers. */
export const KV_BYTES_PER_ELEMENT = 2;

/** Bytes per element for each safetensors dtype the Hub reports. */
const DTYPE_BYTES = new Map([
  ["F64", 8],
  ["I64", 8],
  ["U64", 8],
  ["F32", 4],
  ["I32", 4],
  ["U32", 4],
  ["F16", 2],
  ["BF16", 2],
  ["I16", 2],
  ["U16", 2],
  ["F8_E4M3", 1],
  ["F8_E5M2", 1],
  ["F8_E8M0", 1],
  ["I8", 1],
  ["U8", 1],
  ["BOOL", 1],
  ["F4", 0.5],
  ["F6_E2M3", 0.75],
  ["F6_E3M2", 0.75],
]);

/** Bytes one element of a safetensors dtype takes, or null for one we don't know. */
export function bytesPerDtype(dtype: string): number | null {
  return DTYPE_BYTES.get(dtype.toUpperCase()) ?? null;
}

// ---------------------------------------------------------------- schemas

export const MemoryFigure = z.object({
  weightsBytes: z.number(),
  /** Activations and runtime buffers: OVERHEAD_RATIO of the weights. */
  overheadBytes: z.number(),
  /** At `contextTokens`; null when the architecture is unknown. */
  kvCacheBytes: z.number().nullable(),
  /** weights + overhead + KV cache; null when the KV cache is unknown. */
  totalBytes: z.number().nullable(),
});
export type MemoryFigure = z.infer<typeof MemoryFigure>;

export const WEIGHTS_SOURCES = ["safetensors", "files"] as const;

export const GgufVariant = z.object({
  /** Path of the file, or of a split file's set with the -0000N-of-0000M part removed. */
  key: z.string(),
  /** Quant label parsed from the name ("Q4_K_M", "IQ3_XXS", "BF16"), or null. */
  quant: z.string().nullable(),
  /** Every file in the set, in part order. */
  paths: z.array(z.string()),
  bytes: z.number(),
  /** Parts a split file declares (the M in -of-0000M); null for a single file. */
  parts: z.number().nullable(),
  /** False when a split file is missing parts, so `bytes` undercounts. */
  complete: z.boolean(),
  /** A multimodal projector (mmproj), loaded next to a model rather than on its own. */
  projector: z.boolean(),
  /** Null for projectors and incomplete split files. */
  estimate: MemoryFigure.nullable(),
});
export type GgufVariant = z.infer<typeof GgufVariant>;

export const MemoryEstimate = z.object({
  /** Context length the KV cache figures are for. */
  contextTokens: z.number(),
  /** Where the layer/head counts came from; null when no usable config was found. */
  architecture: z
    .object({
      source: z.enum(["repo", "base-model"]),
      /** The repo whose config.json was read. */
      repoId: z.string(),
      maxContextTokens: z.number().nullable(),
    })
    .nullable(),
  /** The model as published in safetensors/PyTorch weights; null when unknown or GGUF-only. */
  model: MemoryFigure.extend({
    source: z.enum(WEIGHTS_SOURCES),
    /** Dtypes the weights are stored in, largest share first (safetensors source only). */
    dtypes: z.array(z.string()),
  }).nullable(),
  /** One entry per .gguf file or split set, smallest first. */
  gguf: z.array(GgufVariant),
});
export type MemoryEstimate = z.infer<typeof MemoryEstimate>;

// ---------------------------------------------------------------- architecture

/** What the KV cache size depends on, read from a config.json. */
export interface Architecture {
  layers: number;
  /** Values stored per token per layer (K and V together). */
  kvElementsPerTokenLayer: number;
  maxContextTokens: number | null;
}

const posInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;

function pick(obj: JsonObject, ...keys: Array<string>): number | null {
  for (const k of keys) {
    const v = posInt(obj[k]);
    if (v != null) {
      return v;
    }
  }
  return null;
}

/**
 * Whether the config declares a decoder-only language model: a causal-LM head
 * (`…ForCausalLM`, `…LMHeadModel`), or a multimodal `…ForConditionalGeneration`
 * wrapping a nested language model. Encoder-only models (BERT, XLM-R) have no
 * autoregressive cache, and custom or missing `architectures` prove nothing.
 */
function isDecoderOnly(root: JsonObject, nested: boolean): boolean {
  const names = Array.isArray(root.architectures) ? root.architectures : [];
  return names.some(
    (n) =>
      typeof n === "string" &&
      (/(ForCausalLM|LMHeadModel)$/.test(n) || (nested && /ForConditionalGeneration$/.test(n))),
  );
}

/**
 * Layer and head counts from a transformers config.json. Multimodal configs
 * nest the language model under `text_config` (or `llm_config`). Returns null,
 * so the KV cache reads "unknown", unless the config shows a decoder-only model
 * with everything the formula needs, and for layouts one formula can't size
 * honestly:
 * - encoder-decoder models (T5 and kin) cache decoder self-attention and
 *   cross-attention, with head widths from `d_kv`;
 * - multi-head latent attention (DeepSeek V2/V3, Kimi), whose cache depends on
 *   the runtime (llama.cpp and vLLM keep the compressed vector, transformers
 *   expands it to per-head K and V, ~70× larger).
 */
export function parseArchitecture(config: unknown): Architecture | null {
  if (!isJsonObject(config)) {
    return null;
  }
  const root = config;
  const nested = [root.text_config, root.llm_config].find(isJsonObject);
  const c = nested ?? root;
  if (!isDecoderOnly(root, Boolean(nested))) {
    return null;
  }
  const maxContextTokens =
    pick(c, "max_position_embeddings", "n_positions", "max_sequence_length", "seq_length") ??
    pick(root, "max_position_embeddings", "n_positions", "max_sequence_length", "seq_length");
  const layers = pick(c, "num_hidden_layers", "n_layer", "num_layers", "n_layers");
  if (layers == null) {
    return null;
  }

  if (c.is_encoder_decoder === true || root.is_encoder_decoder === true) {
    return null;
  }
  if (pick(c, "d_kv", "kv_lora_rank") != null) {
    return null;
  }

  const heads = pick(c, "num_attention_heads", "n_head", "num_heads");
  if (heads == null) {
    return null;
  }
  const explicitKv = pick(c, "num_key_value_heads", "num_kv_heads", "n_head_kv");
  let kvHeads: number;
  if (c.new_decoder_architecture === true) {
    // Falcon's grouped layout: only an explicit count says how many.
    if (explicitKv == null) {
      return null;
    }
    kvHeads = explicitKv;
  } else if (c.multi_query === true) {
    // Multi-query attention (StarCoder, Falcon-7B) shares one K/V head, whatever
    // count a legacy config also serializes.
    kvHeads = 1;
  } else if (c.multi_query_attention === true) {
    // ChatGLM's grouped layout declares its group count separately.
    const groups = pick(c, "multi_query_group_num");
    if (groups == null) {
      return null;
    }
    kvHeads = groups;
  } else {
    kvHeads = explicitKv ?? heads;
  }
  const hidden = pick(c, "hidden_size", "n_embd", "d_model");
  const headDim = pick(c, "head_dim") ?? (hidden != null ? hidden / heads : null);
  if (headDim == null || !Number.isFinite(headDim) || headDim <= 0) {
    return null;
  }
  return { layers, kvElementsPerTokenLayer: 2 * kvHeads * headDim, maxContextTokens };
}

/** KV cache bytes for one sequence of `contextTokens`. */
export function kvCacheBytes(arch: Architecture, contextTokens: number): number {
  return arch.layers * arch.kvElementsPerTokenLayer * contextTokens * KV_BYTES_PER_ELEMENT;
}

// ---------------------------------------------------------------- GGUF names

const GGUF_EXT = /\.gguf$/i;
const SPLIT = /-(\d{1,5})-of-(\d{1,5})(?=\.gguf$)/i;
/**
 * Quant labels as llama.cpp and the usual quantizers name them: Q4_K_M,
 * IQ2_XXS, Q4_0_4_4, TQ1_0, UD-Q4_K_XL, F16, BF16, MXFP4… bounded by -, _ or .
 */
const QUANT =
  /(?<=^|[-_.])((?:UD-)?(?:I?Q[1-8](?:_[0-9A-Z]{1,4}){0,3}|TQ[12]_[0-9]|MXFP4(?:_MOE)?|BF16|F16|F32|FP16|FP32|FP8|F8))(?=$|[-_.])/gi;

export interface GgufName {
  /** The path with any -0000N-of-0000M part suffix removed. */
  key: string;
  quant: string | null;
  part: { index: number; of: number } | null;
  projector: boolean;
}

export const isGgufPath = (path: string) => GGUF_EXT.test(path);

/** Read the quant label and split-part numbering out of a .gguf path. */
export function parseGgufName(path: string): GgufName {
  const split = SPLIT.exec(path);
  const key = split ? path.replace(SPLIT, "") : path;
  const base = (key.split("/").pop() ?? key).replace(GGUF_EXT, "");
  // The label usually comes last ("Model-7B-Q4_K_M"); take the last match.
  const matches = [...base.matchAll(QUANT)];
  const quant = matches.length > 0 ? matches.at(-1)![1]!.toUpperCase() : null;
  const index = split ? Number(split[1]) : 0;
  const of = split ? Number(split[2]) : 0;
  return {
    key,
    quant,
    part: split && index >= 1 && of >= 1 && index <= of ? { index, of } : null,
    projector: /mmproj/i.test(base),
  };
}

/** Group a repo's .gguf files into variants, joining the parts of split files. */
export function groupGgufFiles(
  files: ReadonlyArray<{ path: string; size: number }>,
): Array<Omit<GgufVariant, "estimate">> {
  const groups = new Map<
    string,
    { name: GgufName; files: Array<{ path: string; size: number; index: number }> }
  >();
  for (const f of files) {
    if (!isGgufPath(f.path)) {
      continue;
    }
    const name = parseGgufName(f.path);
    // A malformed part number keeps the file on its own rather than joining a set.
    const key = name.part ? name.key : f.path;
    const g = groups.get(key) ?? { name: { ...name, key }, files: [] };
    g.files.push({ ...f, index: name.part?.index ?? 0 });
    groups.set(key, g);
  }
  return [...groups.values()].map(({ name, files: parts }) => {
    parts.sort((a, b) => a.index - b.index);
    const of = name.part?.of ?? null;
    const distinct = new Set(parts.map((p) => p.index)).size;
    return {
      key: name.key,
      quant: name.quant,
      paths: parts.map((p) => p.path),
      bytes: parts.reduce((n, p) => n + p.size, 0),
      parts: of,
      complete: of == null || distinct === of,
      projector: name.projector,
    };
  });
}

// ---------------------------------------------------------------- weight files

const TORCH_EXT = /\.(bin|pt|pth)$/i;
const NOT_WEIGHTS = /^(training_args|optimizer|scheduler|rng_state|scaler)/i;
const baseName = (path: string) => path.split("/").pop() ?? path;

/**
 * Bytes of the weight files, used when the Hub has no safetensors metadata.
 * Safetensors win when present, so a repo shipping both formats counts once.
 */
export function weightFileBytes(
  files: ReadonlyArray<{ path: string; size: number }>,
): number | null {
  const safetensors = files.filter((f) => /\.safetensors$/i.test(f.path));
  const chosen =
    safetensors.length > 0
      ? safetensors
      : files.filter((f) => TORCH_EXT.test(f.path) && !NOT_WEIGHTS.test(baseName(f.path)));
  if (chosen.length === 0) {
    return null;
  }
  return chosen.reduce((n, f) => n + f.size, 0);
}

// ---------------------------------------------------------------- estimate

export interface MemoryInput {
  /** Hub `safetensors.parameters`: element count per dtype. */
  parametersByDtype: Record<string, number> | null;
  files: ReadonlyArray<{ path: string; size: number }>;
  /** From config.json, with where it came from. */
  architecture: (Architecture & { source: "repo" | "base-model"; repoId: string }) | null;
  /** Context length the GGUF metadata declares (Hub `gguf.context_length`). */
  ggufContextTokens?: number | null;
  contextTokens?: number;
}

function figure(weightsBytes: number, kv: number | null): MemoryFigure {
  const overheadBytes = Math.round(weightsBytes * OVERHEAD_RATIO);
  return {
    weightsBytes,
    overheadBytes,
    kvCacheBytes: kv,
    totalBytes: kv == null ? null : weightsBytes + overheadBytes + kv,
  };
}

function safetensorsWeights(
  params: Record<string, number> | null,
): { bytes: number; dtypes: Array<string> } | null {
  if (!params) {
    return null;
  }
  const entries = Object.entries(params).filter(([, n]) => n > 0);
  if (entries.length === 0) {
    return null;
  }
  let bytes = 0;
  for (const [dtype, n] of entries) {
    const per = bytesPerDtype(dtype);
    if (per == null) {
      return null;
    } // an unknown dtype would make the sum a guess
    bytes += n * per;
  }
  entries.sort((a, b) => b[1] * (bytesPerDtype(b[0]) ?? 0) - a[1] * (bytesPerDtype(a[0]) ?? 0));
  return { bytes: Math.round(bytes), dtypes: entries.map(([d]) => d.toUpperCase()) };
}

export function estimateMemory(input: MemoryInput): MemoryEstimate {
  const arch = input.architecture;
  const maxContext = arch?.maxContextTokens ?? posInt(input.ggufContextTokens) ?? null;
  const wanted = input.contextTokens ?? DEFAULT_CONTEXT_TOKENS;
  const contextTokens = maxContext != null ? Math.min(wanted, maxContext) : wanted;
  const kv = arch ? kvCacheBytes(arch, contextTokens) : null;

  const st = safetensorsWeights(input.parametersByDtype);
  const fileBytes = st ? null : weightFileBytes(input.files);
  const model = st
    ? { ...figure(st.bytes, kv), source: "safetensors" as const, dtypes: st.dtypes }
    : fileBytes != null
      ? { ...figure(fileBytes, kv), source: "files" as const, dtypes: [] }
      : null;

  const gguf = groupGgufFiles(input.files)
    .map((g) => ({
      ...g,
      estimate: g.projector || !g.complete ? null : figure(g.bytes, kv),
    }))
    .sort((a, b) => Number(a.projector) - Number(b.projector) || a.bytes - b.bytes);

  return {
    contextTokens,
    architecture: arch
      ? { source: arch.source, repoId: arch.repoId, maxContextTokens: maxContext }
      : null,
    model,
    gguf,
  };
}

// ---------------------------------------------------------------- fit

export type MemoryFit = "fits" | "exceeds" | "uncertain";

/**
 * Whether a figure fits in `vramBytes`. "uncertain" when the weights fit but
 * the KV cache is unknown, so the full answer can't be given.
 */
export function memoryFit(f: MemoryFigure, vramBytes: number): MemoryFit {
  if (f.weightsBytes + f.overheadBytes > vramBytes) {
    return "exceeds";
  }
  if (f.totalBytes == null) {
    return "uncertain";
  }
  return f.totalBytes <= vramBytes ? "fits" : "exceeds";
}

/** The variant a .gguf path belongs to, for tagging file rows. */
export function ggufVariantsByPath(memory: MemoryEstimate | null | undefined) {
  const map = new Map<string, GgufVariant>();
  for (const v of memory?.gguf ?? []) {
    for (const p of v.paths) {
      map.set(p, v);
    }
  }
  return map;
}

/** "8K", "32K", "512": a token count for labels. */
export function formatTokens(n: number): string {
  return n >= 1024 && n % 1024 === 0 ? `${n / 1024}K` : String(n);
}
