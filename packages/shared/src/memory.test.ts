import { describe, expect, it } from "vitest";
import {
  bytesPerDtype,
  DEFAULT_CONTEXT_TOKENS,
  estimateMemory,
  formatTokens,
  groupGgufFiles,
  type MemoryInput,
  memoryFit,
  parseArchitecture,
  parseGgufName,
  weightFileBytes,
} from "./memory.ts";

const GiB = 1024 ** 3;

/** Llama 3.1 8B's config.json, trimmed to what the estimate reads. */
const LLAMA_8B = {
  architectures: ["LlamaForCausalLM"],
  num_hidden_layers: 32,
  num_attention_heads: 32,
  num_key_value_heads: 8,
  hidden_size: 4096,
  max_position_embeddings: 131_072,
};

const input = (over: Partial<MemoryInput>): MemoryInput => ({
  parametersByDtype: null,
  files: [],
  architecture: null,
  ...over,
});

describe("bytesPerDtype", () => {
  it.each([
    ["F32", 4],
    ["BF16", 2],
    ["F16", 2],
    ["F8_E4M3", 1],
    ["I8", 1],
    ["I32", 4],
    ["bf16", 2],
  ])("%s is %d bytes", (dtype, bytes) => {
    expect(bytesPerDtype(dtype)).toBe(bytes);
  });

  it("returns null for dtypes it does not know", () => {
    expect(bytesPerDtype("Q4_K")).toBeNull();
  });
});

describe("parseArchitecture", () => {
  it("reads grouped-query attention from a Llama config", () => {
    const arch = parseArchitecture(LLAMA_8B);
    // 2 (K,V) × 8 KV heads × 128 head dim
    expect(arch).toEqual({ layers: 32, kvElementsPerTokenLayer: 2048, maxContextTokens: 131_072 });
  });

  it("prefers an explicit head_dim and falls back to all heads without num_key_value_heads", () => {
    const arch = parseArchitecture({
      architectures: ["GPT2LMHeadModel"],
      num_hidden_layers: 2,
      num_attention_heads: 4,
      hidden_size: 100,
      head_dim: 64,
    });
    expect(arch?.kvElementsPerTokenLayer).toBe(2 * 4 * 64);
    expect(arch?.maxContextTokens).toBeNull();
  });

  it("reads the language model of a multimodal config", () => {
    const arch = parseArchitecture({
      architectures: ["Gemma3ForConditionalGeneration"],
      text_config: { ...LLAMA_8B, num_hidden_layers: 10 },
    });
    expect(arch?.layers).toBe(10);
  });

  it("shares one KV head under multi-query attention", () => {
    // StarCoder (GPTBigCode): 48 query heads, one K/V head of 128.
    const arch = parseArchitecture({
      architectures: ["GPTBigCodeForCausalLM"],
      n_layer: 40,
      n_head: 48,
      n_embd: 6144,
      n_positions: 8192,
      multi_query: true,
    });
    expect(arch).toEqual({ layers: 40, kvElementsPerTokenLayer: 2 * 128, maxContextTokens: 8192 });
    // Legacy Falcon-7B serializes num_kv_heads equal to the query heads; multi_query wins.
    const falcon = parseArchitecture({
      architectures: ["FalconForCausalLM"],
      num_hidden_layers: 32,
      num_attention_heads: 71,
      num_kv_heads: 71,
      hidden_size: 4544,
      multi_query: true,
      new_decoder_architecture: false,
    });
    expect(falcon?.kvElementsPerTokenLayer).toBe(2 * 64);
    // Falcon-40B's grouped layout counts its explicit KV heads.
    expect(
      parseArchitecture({
        architectures: ["FalconForCausalLM"],
        num_hidden_layers: 60,
        num_attention_heads: 128,
        num_kv_heads: 8,
        hidden_size: 8192,
        multi_query: true,
        new_decoder_architecture: true,
      })?.kvElementsPerTokenLayer,
    ).toBe(2 * 8 * 64);
    expect(
      parseArchitecture({
        architectures: ["FalconForCausalLM"],
        num_hidden_layers: 60,
        num_attention_heads: 128,
        hidden_size: 8192,
        new_decoder_architecture: true,
      }),
    ).toBeNull();
  });

  it("needs a decoder-only architecture", () => {
    const { architectures: _, ...bare } = LLAMA_8B;
    expect(parseArchitecture(bare)).toBeNull();
    // XLM-R: an encoder with no autoregressive cache.
    const xlmr = {
      architectures: ["XLMRobertaModel"],
      num_hidden_layers: 24,
      num_attention_heads: 16,
      hidden_size: 1024,
    };
    expect(parseArchitecture(xlmr)).toBeNull();
    // A ForConditionalGeneration head counts only around a nested language model.
    expect(
      parseArchitecture({ ...LLAMA_8B, architectures: ["FooForConditionalGeneration"] }),
    ).toBeNull();
  });

  it("reads ChatGLM's declared KV group count", () => {
    const glm = {
      architectures: ["GlmForCausalLM"],
      num_layers: 28,
      num_attention_heads: 32,
      hidden_size: 4096,
      multi_query_attention: true,
      multi_query_group_num: 2,
    };
    expect(parseArchitecture(glm)?.kvElementsPerTokenLayer).toBe(2 * 2 * 128);
    expect(parseArchitecture({ ...glm, multi_query_group_num: undefined })).toBeNull();
    expect(parseArchitecture({ ...glm, architectures: ["ChatGLMModel"] })).toBeNull();
  });

  it("leaves encoder-decoder models unknown", () => {
    const t5 = {
      architectures: ["T5ForConditionalGeneration"],
      num_layers: 24,
      num_heads: 128,
      d_model: 1024,
      d_kv: 128,
    };
    expect(parseArchitecture(t5)).toBeNull();
    expect(parseArchitecture({ ...t5, d_kv: undefined, is_encoder_decoder: true })).toBeNull();
  });

  it("leaves multi-head latent attention unknown, since its cache layout depends on the runtime", () => {
    const arch = parseArchitecture({
      architectures: ["DeepseekV3ForCausalLM"],
      num_hidden_layers: 61,
      num_attention_heads: 128,
      num_key_value_heads: 128,
      hidden_size: 7168,
      kv_lora_rank: 512,
      qk_rope_head_dim: 64,
    });
    expect(arch).toBeNull();
  });

  it.each([
    ["nothing", null],
    ["no layers", { num_attention_heads: 8, hidden_size: 512 }],
    ["no heads", { num_hidden_layers: 8, hidden_size: 512 }],
    ["no head size", { num_hidden_layers: 8, num_attention_heads: 8 }],
    ["junk values", { num_hidden_layers: "32", num_attention_heads: 32, hidden_size: 4096 }],
  ])("returns null with %s", (_, config) => {
    // A causal-LM head, so only the missing field can be the reason.
    const decoder = config && { architectures: ["LlamaForCausalLM"], ...config };
    expect(parseArchitecture(decoder)).toBeNull();
  });
});

describe("parseGgufName", () => {
  it.each([
    ["Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf", "Q4_K_M"],
    ["qwen2.5-7b-instruct-q8_0.gguf", "Q8_0"],
    ["model.IQ2_XXS.gguf", "IQ2_XXS"],
    ["ggml-model-f16.gguf", "F16"],
    ["Mistral-7B-Instruct-v0.3.BF16.gguf", "BF16"],
    ["gemma-3-4b-it-UD-Q4_K_XL.gguf", "UD-Q4_K_XL"],
    ["phi-3-mini-Q4_0_4_4.gguf", "Q4_0_4_4"],
    ["BitNet-TQ1_0.gguf", "TQ1_0"],
    ["gpt-oss-20b-MXFP4.gguf", "MXFP4"],
    ["Q5_K_S/Model-7B-Q5_K_S.gguf", "Q5_K_S"],
    ["custom-model.gguf", null],
    ["Qwen2.5-7B.gguf", null],
  ])("%s → %s", (path, quant) => {
    expect(parseGgufName(path).quant).toBe(quant);
  });

  it("reads split-file numbering and strips it from the key", () => {
    expect(parseGgufName("Q4_K_M/Big-Q4_K_M-00002-of-00003.gguf")).toEqual({
      key: "Q4_K_M/Big-Q4_K_M.gguf",
      quant: "Q4_K_M",
      part: { index: 2, of: 3 },
      projector: false,
    });
  });

  it("flags multimodal projectors", () => {
    expect(parseGgufName("mmproj-model-f16.gguf")).toMatchObject({ projector: true, quant: "F16" });
  });
});

describe("groupGgufFiles", () => {
  it("joins the parts of split files and keeps single files apart", () => {
    const groups = groupGgufFiles([
      { path: "Big-Q8_0-00002-of-00002.gguf", size: 40 },
      { path: "Big-Q8_0-00001-of-00002.gguf", size: 50 },
      { path: "Big-Q4_K_M.gguf", size: 45 },
      { path: "README.md", size: 1 },
    ]);
    expect(groups).toEqual([
      {
        key: "Big-Q8_0.gguf",
        quant: "Q8_0",
        paths: ["Big-Q8_0-00001-of-00002.gguf", "Big-Q8_0-00002-of-00002.gguf"],
        bytes: 90,
        parts: 2,
        complete: true,
        projector: false,
      },
      {
        key: "Big-Q4_K_M.gguf",
        quant: "Q4_K_M",
        paths: ["Big-Q4_K_M.gguf"],
        bytes: 45,
        parts: null,
        complete: true,
        projector: false,
      },
    ]);
  });

  it("marks a split file with missing parts incomplete", () => {
    const [g] = groupGgufFiles([
      { path: "Big-Q8_0-00001-of-00003.gguf", size: 50 },
      { path: "Big-Q8_0-00003-of-00003.gguf", size: 50 },
    ]);
    expect(g).toMatchObject({ parts: 3, complete: false, bytes: 100 });
  });
});

describe("weightFileBytes", () => {
  it("counts safetensors once when a repo also ships PyTorch weights", () => {
    expect(
      weightFileBytes([
        { path: "model-00001-of-00002.safetensors", size: 10 },
        { path: "model-00002-of-00002.safetensors", size: 5 },
        { path: "pytorch_model.bin", size: 15 },
      ]),
    ).toBe(15);
  });

  it("falls back to PyTorch weights, skipping training state", () => {
    expect(
      weightFileBytes([
        { path: "pytorch_model.bin", size: 20 },
        { path: "training_args.bin", size: 1 },
        { path: "optimizer.pt", size: 40 },
      ]),
    ).toBe(20);
  });

  it("returns null when there are no weight files", () => {
    expect(weightFileBytes([{ path: "Model-Q4_K_M.gguf", size: 9 }])).toBeNull();
  });
});

describe("estimateMemory", () => {
  const arch = { ...parseArchitecture(LLAMA_8B)!, source: "repo" as const, repoId: "a/b" };

  it("multiplies parameters by bytes per dtype and adds KV cache and overhead", () => {
    const m = estimateMemory(
      input({
        parametersByDtype: { BF16: 8_000_000_000, F32: 1_000_000 },
        files: [{ path: "model.safetensors", size: 1 }],
        architecture: arch,
      }),
    );
    const weights = 8_000_000_000 * 2 + 1_000_000 * 4;
    // 32 layers × 2048 × 8192 tokens × 2 bytes = 1 GiB
    const kv = 32 * 2048 * DEFAULT_CONTEXT_TOKENS * 2;
    expect(kv).toBe(GiB);
    expect(m.contextTokens).toBe(8192);
    expect(m.model).toEqual({
      source: "safetensors",
      dtypes: ["BF16", "F32"],
      weightsBytes: weights,
      overheadBytes: Math.round(weights * 0.1),
      kvCacheBytes: kv,
      totalBytes: weights + Math.round(weights * 0.1) + kv,
    });
    expect(m.architecture).toEqual({ source: "repo", repoId: "a/b", maxContextTokens: 131_072 });
  });

  it("caps the context at the model's maximum", () => {
    const small = { ...arch, maxContextTokens: 2048 };
    const m = estimateMemory(input({ parametersByDtype: { F16: 10 }, architecture: small }));
    expect(m.contextTokens).toBe(2048);
    expect(m.model?.kvCacheBytes).toBe(32 * 2048 * 2048 * 2);
  });

  it("falls back to weight file sizes for an unknown dtype", () => {
    const m = estimateMemory(
      input({
        parametersByDtype: { BF16: 10, MYSTERY: 5 },
        files: [{ path: "model.safetensors", size: 1000 }],
      }),
    );
    expect(m.model).toMatchObject({ source: "files", weightsBytes: 1000, dtypes: [] });
  });

  it("leaves the KV cache and total unknown without an architecture", () => {
    const m = estimateMemory(input({ parametersByDtype: { BF16: 500 } }));
    expect(m.architecture).toBeNull();
    expect(m.model).toMatchObject({ weightsBytes: 1000, kvCacheBytes: null, totalBytes: null });
  });

  it("knows nothing about a repo without weights", () => {
    const m = estimateMemory(input({ files: [{ path: "README.md", size: 10 }] }));
    expect(m.model).toBeNull();
    expect(m.gguf).toEqual([]);
  });

  it("estimates each GGUF variant from its size, smallest first, projectors last", () => {
    const m = estimateMemory(
      input({
        architecture: arch,
        files: [
          { path: "mmproj-F16.gguf", size: 600 },
          { path: "M-Q8_0.gguf", size: 8 * GiB },
          { path: "M-Q4_K_M.gguf", size: 4 * GiB },
          { path: "M-F16-00001-of-00002.gguf", size: 8 * GiB },
        ],
      }),
    );
    expect(m.model).toBeNull();
    expect(m.gguf.map((v) => v.quant)).toEqual(["Q4_K_M", "Q8_0", "F16", "F16"]);
    const q4 = m.gguf[0]!;
    expect(q4.estimate).toEqual({
      weightsBytes: 4 * GiB,
      overheadBytes: Math.round(0.4 * GiB),
      kvCacheBytes: GiB,
      totalBytes: 4 * GiB + Math.round(0.4 * GiB) + GiB,
    });
    // The half-present F16 split and the projector get no estimate.
    expect(m.gguf[2]).toMatchObject({ complete: false, estimate: null });
    expect(m.gguf[3]).toMatchObject({ projector: true, estimate: null });
  });

  it("uses the GGUF context length when there is no config", () => {
    const m = estimateMemory(input({ ggufContextTokens: 4096, files: [] }));
    expect(m.contextTokens).toBe(4096);
  });
});

describe("memoryFit", () => {
  const f = { weightsBytes: 10, overheadBytes: 1, kvCacheBytes: 4, totalBytes: 15 };

  it("fits, exceeds or can't tell", () => {
    expect(memoryFit(f, 15)).toBe("fits");
    expect(memoryFit(f, 14)).toBe("exceeds");
    expect(memoryFit(f, 10)).toBe("exceeds");
    expect(memoryFit({ ...f, kvCacheBytes: null, totalBytes: null }, 12)).toBe("uncertain");
    expect(memoryFit({ ...f, kvCacheBytes: null, totalBytes: null }, 10)).toBe("exceeds");
  });
});

describe("formatTokens", () => {
  it("abbreviates whole kibitokens", () => {
    expect(formatTokens(8192)).toBe("8K");
    expect(formatTokens(131_072)).toBe("128K");
    expect(formatTokens(1000)).toBe("1000");
  });
});
