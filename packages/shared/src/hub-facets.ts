/**
 * Curated Discover facets. The Hub has hundreds of tags; these are the ones
 * worth a one-click filter when looking for models and datasets to archive.
 */
export interface Facet {
  id: string;
  label: string;
}

export interface FacetGroup {
  label: string;
  items: Array<Facet>;
}

export const TASK_GROUPS: Array<FacetGroup> = [
  {
    label: "Text",
    items: [
      { id: "text-generation", label: "Text Generation" },
      { id: "text-classification", label: "Text Classification" },
      { id: "token-classification", label: "Token Classification" },
      { id: "question-answering", label: "Question Answering" },
      { id: "translation", label: "Translation" },
      { id: "summarization", label: "Summarization" },
      { id: "fill-mask", label: "Fill-Mask" },
      { id: "sentence-similarity", label: "Sentence Similarity" },
      { id: "feature-extraction", label: "Feature Extraction" },
      { id: "zero-shot-classification", label: "Zero-Shot Classification" },
      { id: "text-ranking", label: "Text Ranking" },
    ],
  },
  {
    label: "Multimodal",
    items: [
      { id: "image-text-to-text", label: "Image-Text-to-Text" },
      { id: "visual-question-answering", label: "Visual Question Answering" },
      { id: "any-to-any", label: "Any-to-Any" },
      { id: "video-text-to-text", label: "Video-Text-to-Text" },
    ],
  },
  {
    label: "Vision",
    items: [
      { id: "text-to-image", label: "Text-to-Image" },
      { id: "image-to-image", label: "Image-to-Image" },
      { id: "image-classification", label: "Image Classification" },
      { id: "object-detection", label: "Object Detection" },
      { id: "image-segmentation", label: "Image Segmentation" },
      { id: "depth-estimation", label: "Depth Estimation" },
      { id: "text-to-video", label: "Text-to-Video" },
      { id: "image-to-video", label: "Image-to-Video" },
      { id: "image-to-3d", label: "Image-to-3D" },
    ],
  },
  {
    label: "Audio",
    items: [
      { id: "automatic-speech-recognition", label: "Speech Recognition" },
      { id: "text-to-speech", label: "Text-to-Speech" },
      { id: "text-to-audio", label: "Text-to-Audio" },
      { id: "audio-classification", label: "Audio Classification" },
    ],
  },
];

export const LIBRARIES: Array<Facet> = [
  { id: "transformers", label: "Transformers" },
  { id: "gguf", label: "GGUF" },
  { id: "mlx", label: "MLX" },
  { id: "safetensors", label: "Safetensors" },
  { id: "diffusers", label: "Diffusers" },
  { id: "sentence-transformers", label: "sentence-transformers" },
  { id: "onnx", label: "ONNX" },
  { id: "peft", label: "PEFT" },
  { id: "vllm", label: "vLLM" },
  { id: "timm", label: "timm" },
  { id: "gptq", label: "GPTQ" },
  { id: "awq", label: "AWQ" },
];

/** Dataset task categories worth a one-click filter (the Hub's `task_categories:` tags). */
export const DATASET_TASKS: Array<Facet> = [
  { id: "text-generation", label: "Text Generation" },
  { id: "question-answering", label: "Question Answering" },
  { id: "text-classification", label: "Text Classification" },
  { id: "summarization", label: "Summarization" },
  { id: "translation", label: "Translation" },
  { id: "token-classification", label: "Token Classification" },
  { id: "image-text-to-text", label: "Image-Text-to-Text" },
  { id: "visual-question-answering", label: "Visual Question Answering" },
  { id: "image-classification", label: "Image Classification" },
  { id: "object-detection", label: "Object Detection" },
  { id: "text-to-image", label: "Text-to-Image" },
  { id: "automatic-speech-recognition", label: "Speech Recognition" },
  { id: "text-to-speech", label: "Text-to-Speech" },
  { id: "feature-extraction", label: "Feature Extraction" },
];

export const DATASET_MODALITIES: Array<Facet> = [
  { id: "text", label: "Text" },
  { id: "image", label: "Image" },
  { id: "audio", label: "Audio" },
  { id: "video", label: "Video" },
  { id: "tabular", label: "Tabular" },
  { id: "document", label: "Document" },
  { id: "timeseries", label: "Time-series" },
  { id: "3d", label: "3D" },
  { id: "geospatial", label: "Geospatial" },
];

/** Row-count buckets, smallest first, as the Hub's `size_categories:` tags name them. */
export const DATASET_SIZES: Array<Facet> = [
  { id: "n<1K", label: "< 1K rows" },
  { id: "1K<n<10K", label: "1K–10K rows" },
  { id: "10K<n<100K", label: "10K–100K rows" },
  { id: "100K<n<1M", label: "100K–1M rows" },
  { id: "1M<n<10M", label: "1M–10M rows" },
  { id: "10M<n<100M", label: "10M–100M rows" },
  { id: "100M<n<1B", label: "100M–1B rows" },
  { id: "1B<n<10B", label: "1B–10B rows" },
  { id: "10B<n<100B", label: "10B–100B rows" },
  { id: "100B<n<1T", label: "100B–1T rows" },
  { id: "n>1T", label: "> 1T rows" },
];

export const DATASET_FORMATS: Array<Facet> = [
  { id: "parquet", label: "Parquet" },
  { id: "json", label: "JSON" },
  { id: "csv", label: "CSV" },
  { id: "text", label: "Text" },
  { id: "arrow", label: "Arrow" },
  { id: "imagefolder", label: "Image folder" },
  { id: "audiofolder", label: "Audio folder" },
  { id: "webdataset", label: "WebDataset" },
];

const facetLabel = (list: Array<Facet>, id: string) => list.find((f) => f.id === id)?.label ?? id;

export const modalityLabel = (id: string) => facetLabel(DATASET_MODALITIES, id);
export const formatLabel = (id: string) => facetLabel(DATASET_FORMATS, id);
/** "10K<n<100K" -> "10K–100K rows". */
export const sizeCategoryLabel = (id: string) => facetLabel(DATASET_SIZES, id);

export const SORT_LABELS = {
  trending: "Trending",
  downloads: "Most downloads",
  likes: "Most likes",
  updated: "Recently updated",
  created: "Recently created",
} as const;

const TASK_LABELS = new Map(TASK_GROUPS.flatMap((g) => g.items.map((i) => [i.id, i.label])));

/** Human label for a pipeline tag ("text-generation" -> "Text Generation"). */
export function taskLabel(id: string): string {
  return (
    TASK_LABELS.get(id) ??
    id
      .split("-")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")
  );
}

/** Compact parameter count: 8190735360 -> "8.2B". */
export function formatParams(n: number | null | undefined): string | null {
  if (!n || n <= 0) {
    return null;
  }
  if (n >= 1e12) {
    return `${(n / 1e12).toFixed(1)}T`;
  }
  if (n >= 1e9) {
    return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  }
  if (n >= 1e6) {
    return `${(n / 1e6).toFixed(0)}M`;
  }
  return `${(n / 1e3).toFixed(0)}K`;
}
