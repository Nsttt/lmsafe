import { describe, expect, it } from "vitest";
import { formatBytes, formatDuration } from "./format.ts";
import {
  bareRepoId,
  isSafeRepoPath,
  isValidRepoId,
  repoIdFromHubPath,
  repoType,
  toRepoId,
} from "./repo.ts";

describe("isValidRepoId", () => {
  it.each([
    "gpt2",
    "openai-community/gpt2",
    "Qwen/Qwen3-8B",
    "a.b/c_d-1.0",
    "datasets/rajpurkar/squad",
    "datasets/squad",
  ])("accepts %s", (id) => {
    expect(isValidRepoId(id)).toBe(true);
  });
  it.each([
    "",
    "/x",
    "a/../b",
    "..",
    "a/b/c",
    String.raw`a\b`,
    "a/.hidden",
    "a/b..c",
    "a:b/c",
    "datasets/",
    "datasets/a/b/c",
    "datasets/../etc",
  ])("rejects %s", (id) => {
    expect(isValidRepoId(id)).toBe(false);
  });
});

describe("repo types", () => {
  it("tells datasets from models by the Hub's URL prefix", () => {
    expect(repoType("Qwen/Qwen3-8B")).toBe("model");
    expect(repoType("datasets/rajpurkar/squad")).toBe("dataset");
    expect(bareRepoId("datasets/rajpurkar/squad")).toBe("rajpurkar/squad");
    expect(bareRepoId("Qwen/Qwen3-8B")).toBe("Qwen/Qwen3-8B");
    expect(toRepoId("dataset", "rajpurkar/squad")).toBe("datasets/rajpurkar/squad");
    expect(toRepoId("dataset", "datasets/rajpurkar/squad")).toBe("datasets/rajpurkar/squad");
    expect(toRepoId("model", "Qwen/Qwen3-8B")).toBe("Qwen/Qwen3-8B");
  });
});

describe("isSafeRepoPath", () => {
  it("accepts nested repo files", () => {
    expect(isSafeRepoPath("onnx/model.onnx")).toBe(true);
    expect(isSafeRepoPath(".gitattributes")).toBe(true);
  });
  it.each(["", "/etc/passwd", "a/../../b", "a//b", String.raw`a\b`, "./a"])("rejects %s", (p) => {
    expect(isSafeRepoPath(p)).toBe(false);
  });
});

describe("repoIdFromHubPath", () => {
  it("extracts model ids from model pages and subpages", () => {
    expect(repoIdFromHubPath("/Qwen/Qwen3-8B")).toBe("Qwen/Qwen3-8B");
    expect(repoIdFromHubPath("/Qwen/Qwen3-8B/tree/main/onnx")).toBe("Qwen/Qwen3-8B");
    expect(repoIdFromHubPath("/openai-community/gpt2/")).toBe("openai-community/gpt2");
  });
  it("extracts dataset ids from dataset pages and subpages", () => {
    expect(repoIdFromHubPath("/datasets/foo/bar")).toBe("datasets/foo/bar");
    expect(repoIdFromHubPath("/datasets/foo/bar/viewer/default/train")).toBe("datasets/foo/bar");
    expect(repoIdFromHubPath("/datasets/foo")).toBeNull();
    expect(repoIdFromHubPath("/datasets")).toBeNull();
  });
  it("ignores other pages", () => {
    expect(repoIdFromHubPath("/")).toBeNull();
    expect(repoIdFromHubPath("/spaces/foo/bar")).toBeNull();
    expect(repoIdFromHubPath("/meta-llama")).toBeNull();
    expect(repoIdFromHubPath("/docs/hub")).toBeNull();
  });
});

describe("format", () => {
  it("formats bytes with binary units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(548_105_171)).toBe("523 MB");
    expect(formatBytes(-1)).toBe("—");
  });
  it("formats durations", () => {
    expect(formatDuration(42)).toBe("42s");
    expect(formatDuration(75)).toBe("1m 15s");
    expect(formatDuration(3725)).toBe("1h 2m");
    expect(formatDuration(null)).toBe("—");
  });
});
