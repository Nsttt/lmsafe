/**
 * Which format a repo file holds its weights in, and which files only repeat
 * weights that another file in the repo already has.
 *
 * Many repos ship one model several times over: `model.safetensors` beside
 * `pytorch_model.bin`, `tf_model.h5` and `flax_model.msgpack`. Those are ports
 * of the same tensors to other frameworks, and they are often most of a repo's
 * size, so skipping them is the cheapest way to make an archive smaller.
 */

export const WEIGHT_FORMATS = [
  { id: "safetensors", label: "Safetensors" },
  { id: "gguf", label: "GGUF" },
  { id: "pytorch", label: "PyTorch" },
  { id: "tensorflow", label: "TensorFlow" },
  { id: "flax", label: "Flax" },
  { id: "rust", label: "Rust" },
  { id: "onnx", label: "ONNX" },
  { id: "openvino", label: "OpenVINO" },
  { id: "coreml", label: "Core ML" },
  { id: "tflite", label: "TFLite" },
] as const;

export type WeightFormat = (typeof WEIGHT_FORMATS)[number]["id"];

const LABELS = new Map<string, string>(WEIGHT_FORMATS.map((f) => [f.id, f.label]));
export const weightFormatLabel = (format: WeightFormat) => LABELS.get(format) ?? format;

/** The weight format of a repo file, or null when it isn't a weights file. */
export function weightFormat(path: string): WeightFormat | null {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf("/") + 1);
  // Runtime exports first: several of them also use ".bin".
  if (p.includes(".mlpackage/") || p.includes(".mlmodelc/") || name.endsWith(".mlmodel")) {
    return "coreml";
  }
  if (name.startsWith("openvino_") && /\.(bin|xml)$/.test(name)) return "openvino";
  if (/\.(onnx|onnx_data|onnx\.data|ort)$/.test(name)) return "onnx";
  if (name.endsWith(".tflite")) return "tflite";
  if (name.endsWith(".safetensors")) return "safetensors";
  if (name.endsWith(".gguf")) return "gguf";
  if (/\.(h5|keras)$/.test(name)) return "tensorflow";
  if (name.endsWith(".msgpack")) return "flax";
  if (name.endsWith(".ot")) return "rust";
  if (/\.(bin|pt|pth|ckpt)$/.test(name)) return "pytorch";
  return null;
}

/**
 * Formats that are a port of the same tensors, best first. Runtime exports
 * (ONNX, OpenVINO, Core ML, TFLite) and GGUF are different artifacts and are
 * never counted as duplicates.
 */
const PORTS: readonly WeightFormat[] = ["safetensors", "pytorch", "tensorflow", "flax", "rust"];

const PREFIXES: readonly (readonly [string, string])[] = [
  ["diffusion_flax_model", "diffusion_pytorch_model"],
  ["open_clip_pytorch_model", "open_clip_model"],
  ["pytorch_model", "model"],
  ["tf_model", "model"],
  ["flax_model", "model"],
  ["rust_model", "model"],
];

/**
 * What a weights file is called once its format is taken out of the name:
 * `sub/pytorch_model-00001-of-00002.bin` and `sub/model.safetensors` are both
 * `sub/model`, and a variant stays apart (`model.fp16`).
 */
function weightKey(path: string): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  let stem = path.slice(slash + 1).toLowerCase();
  stem = stem.replace(/\.(safetensors|bin|pt|pth|ckpt|h5|keras|msgpack|ot)$/, "");
  stem = stem.replace(/-\d{5}-of-\d{5}/, "");
  for (const [from, to] of PREFIXES) {
    if (stem === from || stem.startsWith(`${from}.`)) {
      stem = to + stem.slice(from.length);
      break;
    }
  }
  return dir + stem;
}

/** Two copies of the same tensors are about the same size, whatever the container. */
const SIZE_TOLERANCE = 0.1;

interface Copy {
  paths: string[];
  bytes: number;
  /** For a sharded file (`-00001-of-00012`): the shard numbers seen, per shard count. */
  shards: Map<number, Set<number>>;
  /** Unsharded files with this name. */
  whole: number;
}

/** Every shard of a sharded copy is there (and it is not a mix of shardings). */
function isComplete(copy: Copy): boolean {
  if (copy.shards.size === 0) return copy.whole > 0;
  if (copy.shards.size > 1 || copy.whole > 0) return false;
  const [[count, seen]] = [...copy.shards] as [[number, Set<number>]];
  return seen.size === count;
}

/**
 * Paths that look like they repeat, in another framework's format, weights the
 * repo also has in a preferred one (safetensors, else PyTorch). This goes by
 * names and sizes and never reads a tensor, so use it to suggest what to skip
 * downloading, not as proof that a file is safe to delete. A file only counts when its
 * name and directory match, the sizes agree, and the copy being kept is whole,
 * so a different precision, a checkpoint with extra heads or a kept copy with
 * a shard missing never makes another file look spare.
 */
export function redundantWeights(files: readonly { path: string; size: number }[]): Set<string> {
  const groups = new Map<string, Map<WeightFormat, Copy>>();
  for (const f of files) {
    const format = weightFormat(f.path);
    if (!format || !PORTS.includes(format)) continue;
    const key = weightKey(f.path);
    const byFormat = groups.get(key) ?? new Map<WeightFormat, Copy>();
    const entry: Copy = byFormat.get(format) ?? {
      paths: [],
      bytes: 0,
      shards: new Map(),
      whole: 0,
    };
    entry.paths.push(f.path);
    entry.bytes += f.size;
    const shard = /-(\d{5})-of-(\d{5})/.exec(f.path.slice(f.path.lastIndexOf("/") + 1));
    if (shard) {
      const count = Number(shard[2]);
      const seen = entry.shards.get(count) ?? new Set<number>();
      seen.add(Number(shard[1]));
      entry.shards.set(count, seen);
    } else {
      entry.whole++;
    }
    byFormat.set(format, entry);
    groups.set(key, byFormat);
  }
  const redundant = new Set<string>();
  for (const byFormat of groups.values()) {
    const keep = PORTS.find((format) => byFormat.has(format));
    const kept = keep ? byFormat.get(keep) : undefined;
    if (!keep || !kept || kept.bytes === 0 || !isComplete(kept)) continue;
    for (const [format, entry] of byFormat) {
      if (format === keep) continue;
      if (Math.abs(entry.bytes - kept.bytes) > kept.bytes * SIZE_TOLERANCE) continue;
      for (const path of entry.paths) redundant.add(path);
    }
  }
  return redundant;
}

export interface WeightFormatSummary {
  format: WeightFormat;
  label: string;
  paths: string[];
  bytes: number;
}

/** The weight formats present in a file list, largest first. */
export function weightFormatSummary(
  files: readonly { path: string; size: number }[],
): WeightFormatSummary[] {
  const byFormat = new Map<WeightFormat, WeightFormatSummary>();
  for (const f of files) {
    const format = weightFormat(f.path);
    if (!format) continue;
    const entry = byFormat.get(format) ?? {
      format,
      label: weightFormatLabel(format),
      paths: [],
      bytes: 0,
    };
    entry.paths.push(f.path);
    entry.bytes += f.size;
    byFormat.set(format, entry);
  }
  return [...byFormat.values()].sort((a, b) => b.bytes - a.bytes);
}
