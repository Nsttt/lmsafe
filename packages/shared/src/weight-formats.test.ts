import { describe, expect, it } from "vitest";
import { redundantWeights, weightFormat, weightFormatSummary } from "./weight-formats.ts";

const GB = 1024 ** 3;
const file = (path: string, size = GB) => ({ path, size });

describe("weightFormat", () => {
  it("names the format of weight files and ignores the rest", () => {
    expect(weightFormat("model.safetensors")).toBe("safetensors");
    expect(weightFormat("Model-Q4_K_M.GGUF")).toBe("gguf");
    expect(weightFormat("pytorch_model.bin")).toBe("pytorch");
    expect(weightFormat("v1-5-pruned.ckpt")).toBe("pytorch");
    expect(weightFormat("tf_model.h5")).toBe("tensorflow");
    expect(weightFormat("flax_model.msgpack")).toBe("flax");
    expect(weightFormat("rust_model.ot")).toBe("rust");
    expect(weightFormat("onnx/model_quantized.onnx")).toBe("onnx");
    expect(weightFormat("onnx/model.onnx_data")).toBe("onnx");
    expect(weightFormat("config.json")).toBeNull();
    expect(weightFormat("tokenizer.model")).toBeNull();
  });

  it("does not take a runtime export's .bin for PyTorch weights", () => {
    expect(weightFormat("openvino/openvino_model.bin")).toBe("openvino");
    expect(weightFormat("openvino_model.xml")).toBe("openvino");
    expect(weightFormat("coreml/Model.mlpackage/Data/weights/weight.bin")).toBe("coreml");
    expect(weightFormat("model.tflite")).toBe("tflite");
  });
});

describe("redundantWeights", () => {
  it("flags other frameworks' copies of the safetensors weights", () => {
    const files = [
      file("model.safetensors", 3.09 * GB),
      file("pytorch_model.bin", 3.09 * GB),
      file("tf_model.h5", 3.1 * GB),
      file("rust_model.ot", 3.2 * GB),
      file("config.json", 500),
      file("onnx/model.onnx", 3.1 * GB),
    ];
    expect([...redundantWeights(files)].sort()).toEqual([
      "pytorch_model.bin",
      "rust_model.ot",
      "tf_model.h5",
    ]);
  });

  it("keeps a copy at another precision, or one with a different size", () => {
    // openai/whisper-large-v3: the plain files are fp16, the Flax port is fp32.
    const files = [
      file("model.safetensors", 3.09 * GB),
      file("pytorch_model.bin", 3.09 * GB),
      file("flax_model.msgpack", 6.17 * GB),
      file("model.fp32-00001-of-00002.safetensors", 4.99 * GB),
      file("model.fp32-00002-of-00002.safetensors", 1.18 * GB),
      file("pytorch_model.fp32-00001-of-00002.bin", 4.99 * GB),
      file("pytorch_model.fp32-00002-of-00002.bin", 1.18 * GB),
    ];
    expect([...redundantWeights(files)].sort()).toEqual([
      "pytorch_model.bin",
      "pytorch_model.fp32-00001-of-00002.bin",
      "pytorch_model.fp32-00002-of-00002.bin",
    ]);
  });

  it("matches per directory and by name, shards and checkpoints included", () => {
    const files = [
      file("unet/diffusion_pytorch_model.safetensors"),
      file("unet/diffusion_pytorch_model.bin"),
      file("unet/diffusion_pytorch_model.fp16.safetensors", GB / 2),
      file("unet/diffusion_flax_model.msgpack"),
      file("vae/diffusion_pytorch_model.bin"), // no safetensors beside it
      file("v1-5-pruned.safetensors", 7 * GB),
      file("v1-5-pruned.ckpt", 7 * GB),
      file("v1-5-pruned-emaonly.ckpt", 4 * GB),
      file("training_args.bin", 4000),
    ];
    expect([...redundantWeights(files)].sort()).toEqual([
      "unet/diffusion_flax_model.msgpack",
      "unet/diffusion_pytorch_model.bin",
      "v1-5-pruned.ckpt",
    ]);
  });

  it("never calls a copy spare while the one being kept has a shard missing", () => {
    const shards = (stem: string, ext: string, n: number, skip: number[] = []) =>
      Array.from({ length: n }, (_, i) => i + 1)
        .filter((i) => !skip.includes(i))
        .map((i) =>
          file(`${stem}-${String(i).padStart(5, "0")}-of-${String(n).padStart(5, "0")}.${ext}`),
        );
    const pytorch = shards("pytorch_model", "bin", 12);
    // 11 of 12 safetensors shards are within the size tolerance of the full PyTorch copy.
    const partial = [...shards("model", "safetensors", 12, [7]), ...pytorch];
    expect(redundantWeights(partial).size).toBe(0);
    const complete = [...shards("model", "safetensors", 12), ...pytorch];
    expect(redundantWeights(complete).size).toBe(12);
    // A different sharding of the same weights is still a copy.
    const resharded = [
      ...shards("model", "safetensors", 12),
      ...shards("pytorch_model", "bin", 4, []),
    ];
    expect(
      redundantWeights(
        resharded.map((f) => ({ ...f, size: f.path.endsWith(".bin") ? 3 * GB : GB })),
      ).size,
    ).toBe(4);
  });

  it("prefers PyTorch when there is no safetensors, and leaves GGUF and exports alone", () => {
    const files = [
      file("pytorch_model.bin"),
      file("tf_model.h5"),
      file("model-Q4_K_M.gguf"),
      file("model-Q8_0.gguf"),
      file("onnx/model.onnx"),
      file("openvino_model.bin"),
    ];
    expect([...redundantWeights(files)]).toEqual(["tf_model.h5"]);
    expect(redundantWeights([file("pytorch_model.bin")]).size).toBe(0);
  });
});

describe("weightFormatSummary", () => {
  it("totals each format, largest first", () => {
    const summary = weightFormatSummary([
      file("model.safetensors", 2 * GB),
      file("a.gguf", 3 * GB),
      file("b.gguf", 4 * GB),
      file("README.md", 10),
    ]);
    expect(summary.map((s) => [s.label, s.paths.length, s.bytes])).toEqual([
      ["GGUF", 2, 7 * GB],
      ["Safetensors", 1, 2 * GB],
    ]);
  });
});
