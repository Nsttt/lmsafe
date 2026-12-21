import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ArchiveMeta, writeMeta } from "../src/fs/archive-dir.ts";
import { commitPlan, planPath, type UpdatePlan } from "../src/fs/update-plan.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lmsafe-plan-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const meta = (sha: string, paths: Array<string>): ArchiveMeta => ({
  version: 1,
  repoId: "org/model",
  revision: "main",
  sha,
  archivedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  fullSnapshot: true,
  pipelineTag: null,
  libraryName: null,
  files: paths.map((path) => ({ path, size: 1, lfs: false, rhash: null })),
  refetch: [],
});

describe("commitPlan", () => {
  it("rejects an unsafe path to remove before journaling or deleting anything", async () => {
    // An old archive can track a name the path guard now refuses.
    await writeMeta(dir, meta("a".repeat(40), ["a.txt", ".LMSAFE.json"]));
    await writeFile(join(dir, "a.txt"), "x");
    const plan: UpdatePlan = {
      version: 1,
      state: "staging",
      createdAt: "2026-01-01T00:00:00.000Z",
      meta: meta("b".repeat(40), []),
      fetch: [],
      remove: ["a.txt", ".LMSAFE.json"],
      verified: {},
      removed: false,
    };
    await expect(commitPlan(dir, plan)).rejects.toThrow(/unsafe file path/);
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("x");
    await expect(stat(planPath(dir))).rejects.toThrow(); // no journal
  });

  it("never deletes a removed path that is a case variant of a kept file", async () => {
    // On a case-insensitive store both names are the same entry.
    await writeMeta(dir, meta("a".repeat(40), ["Weights.bin", "weights.bin"]));
    await writeFile(join(dir, "weights.bin"), "x");
    const plan: UpdatePlan = {
      version: 1,
      state: "staging",
      createdAt: "2026-01-01T00:00:00.000Z",
      meta: meta("b".repeat(40), ["weights.bin"]),
      fetch: [],
      remove: ["Weights.bin"],
      verified: {},
      removed: false,
    };
    const { meta: written } = await commitPlan(dir, plan);
    expect(written.sha).toBe("b".repeat(40));
    expect(await readFile(join(dir, "weights.bin"), "utf8")).toBe("x");
  });
});
