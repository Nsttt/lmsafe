import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Archive, FilesResponse, Job, Settings, Store } from "@lmsafe/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { walkFiles } from "../src/fs/util.ts";
import { FakeHub } from "./fake-hub.ts";
import { createHarness, type Harness, settled } from "./harness.ts";
import { floats16, GGML, gguf, noise, safetensors } from "./weights.ts";

const hub = new FakeHub();
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const REPO = "org/packed";
const MB = 1024 * 1024;

// Two quantizations that share most of their tensors, as the K-quant variants of
// one GGUF repo do, a float checkpoint, an incompressible blob and a small config.
const sharedA = noise(3 * MB, 1);
const sharedB = noise(3 * MB, 2);
const q4 = gguf([
  { name: "blk.0", type: GGML.Q4_K, data: sharedA },
  { name: "blk.1", type: GGML.Q4_K, data: sharedB },
  { name: "blk.2", type: GGML.Q6_K, data: noise(3 * MB, 3) },
]);
const q4Large = gguf([
  { name: "blk.0", type: GGML.Q4_K, data: sharedA },
  { name: "blk.1", type: GGML.Q4_K, data: sharedB },
  { name: "blk.2", type: GGML.Q8_0, data: noise(3 * MB, 4) },
]);
const checkpoint = safetensors({
  embed: { dtype: "BF16", data: floats16(4 * MB, 5) },
  head: { dtype: "BF16", data: floats16(MB, 6) },
});
const blob = noise(9 * MB, 7);
const config = Buffer.from('{"model_type":"test"}');

const FILES = {
  "model-Q4_K_M.gguf": q4,
  "model-Q4_K_L.gguf": q4Large,
  "model.safetensors": checkpoint,
  "blob.bin": blob,
  "config.json": config,
};
const PACKABLE = ["model-Q4_K_M.gguf", "model-Q4_K_L.gguf", "model.safetensors"];
const TOTAL = Object.values(FILES).reduce((n, b) => n + b.length, 0);

let h: Harness;

beforeAll(async () => {
  await hub.start();
});
afterAll(async () => {
  await hub.stop();
});
beforeEach(async () => {
  hub.faults = {};
  hub.setRepo(REPO, { sha: SHA1, files: { ...FILES } });
  h = await createHarness({ HF_ENDPOINT: hub.hubUrl, HF_TOKEN: hub.token });
  await h.login();
});
afterEach(async () => {
  await h.close();
});

const dir = () => join(h.home, "archives", "org", "packed");
const internal = (root = dir()) => walkFiles(join(root, ".lmsafe"));
const archive = async () =>
  (await h.api<{ archives: Archive[] }>("GET", "/api/archives")).body.archives[0] as Archive;
const idle = (jobs: Job[]) => jobs.every((j) => !["queued", "running"].includes(j.status));
const count = (jobs: Job[], type: Job["type"]) => jobs.filter((j) => j.type === type).length;

async function archiveAndWait() {
  const r = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await h.waitFor(settled(REPO, "download"));
  await h.waitFor(settled(REPO, "verify"));
}

async function run(action: "pack" | "unpack") {
  const r = await h.api<{ job: Job }>("POST", `/api/archives/${action}`, { repoId: REPO });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const jobs = await h.waitFor(settled(REPO, action));
  const job = jobs.find((j) => j.id === r.body.job.id);
  expect(job?.status, job?.error ?? "").toBe("done");
}

async function verifyAndWait() {
  const before = count(h.ctx.manager.list("all"), "verify");
  await h.api("POST", "/api/archives/verify", { repoId: REPO });
  await h.waitFor((jobs) => count(jobs, "verify") > before && idle(jobs));
}

async function expectOriginals(root = dir(), names = Object.keys(FILES)) {
  for (const name of names) {
    const expected = FILES[name as keyof typeof FILES];
    expect((await readFile(join(root, name))).equals(expected), name).toBe(true);
  }
}

describe("compacting", () => {
  it("packs an archive, verifies it packed and restores every byte", async () => {
    await archiveAndWait();
    expect(await archive()).toMatchObject({ nPacked: 0, sizeBytes: TOTAL, diskBytes: TOTAL });

    await run("pack");
    let a = await archive();
    expect(a).toMatchObject({ complete: true, nPacked: 3, nDownloaded: 5, sizeBytes: TOTAL });
    // The float checkpoint shrinks, and the second GGUF costs little beyond its own tensor.
    expect(a.diskBytes).toBeLessThan(TOTAL - 7 * MB);
    for (const name of PACKABLE) await expect(stat(join(dir(), name))).rejects.toThrow();
    await expectOriginals(dir(), ["blob.bin", "config.json"]);
    const store = (await h.api<{ stores: Store[] }>("GET", "/api/stores")).body.stores[0];
    expect(store?.usedBytes).toBe(a.diskBytes);

    const files = (await h.api<FilesResponse>("GET", `/api/files?repoId=${REPO}`)).body.files;
    expect(
      files
        .filter((f) => f.packed)
        .map((f) => f.path)
        .sort(),
    ).toEqual([...PACKABLE].sort());
    expect(files.every((f) => f.downloaded)).toBe(true);

    const meta = JSON.parse(await readFile(join(dir(), ".lmsafe.json"), "utf8"));
    expect(meta.version).toBe(2);
    expect(meta.files.find((f: { path: string }) => f.path === "blob.bin").incompressible).toBe(
      true,
    );

    // Nothing is left to pack: the blob is not tried again.
    expect((await h.api("POST", "/api/archives/pack", { repoId: REPO })).status).toBe(400);

    await verifyAndWait();
    a = await archive();
    expect(a.badFiles).toEqual([]);
    expect(a.verifiedAt).not.toBeNull();

    // The catalog can be rebuilt from the store with the files still packed.
    const imported = await h.api("POST", `/api/stores/${store?.id}/import`);
    expect(imported.status).toBe(200);
    expect((await archive()).nPacked).toBe(3);

    await run("unpack");
    await expectOriginals();
    expect(await internal()).toEqual([]);
    expect(await archive()).toMatchObject({ nPacked: 0, diskBytes: TOTAL, complete: true });
    const after = JSON.parse(await readFile(join(dir(), ".lmsafe.json"), "utf8"));
    expect(after.version).toBe(1);
    expect((await h.api("POST", "/api/archives/unpack", { repoId: REPO })).status).toBe(400);
  });

  it("finds a damaged packed file and repairs it from the Hub", async () => {
    await archiveAndWait();
    await run("pack");
    // Damage the tensor both GGUF files share.
    const objects = (await internal()).filter((f) => f.rel.startsWith("objects/"));
    const sizes = new Map<number, number>();
    for (const o of objects) sizes.set(o.size, (sizes.get(o.size) ?? 0) + 1);
    const target = join(dir(), ".lmsafe", ...(objects[0]?.rel ?? "").split("/"));
    const damaged = await readFile(target);
    damaged[5000] = (damaged[5000] as number) ^ 0xff;
    await writeFile(target, damaged);

    await verifyAndWait();
    let a = await archive();
    expect(a.badFiles.length).toBeGreaterThan(0);
    expect(a.badFiles.every((p) => PACKABLE.includes(p))).toBe(true);
    const bad = [...a.badFiles];

    const before = count(h.ctx.manager.list("all"), "verify");
    const r = await h.api<{ job: Job }>("POST", "/api/archives/repair", { repoId: REPO });
    expect(r.body.job.reason).toBe("repair");
    await h.waitFor((jobs) => count(jobs, "verify") > before && idle(jobs));
    a = await archive();
    expect(a.badFiles).toEqual([]);
    expect(a.nPacked).toBe(3 - bad.length);
    await expectOriginals(dir(), bad); // the repaired files are back as plain files

    await run("unpack");
    await expectOriginals();
    expect(await internal()).toEqual([]);
  });

  it("updates, trims and moves an archive that is packed", async () => {
    await archiveAndWait();
    await run("pack");
    const packedBytes = (await archive()).diskBytes;

    // Upstream replaces one quantization and drops the other.
    const replaced = gguf([{ name: "blk.0", type: GGML.Q4_K, data: noise(9 * MB, 9) }]);
    const { "model-Q4_K_L.gguf": _gone, ...kept } = FILES;
    hub.setRepo(REPO, { sha: SHA2, files: { ...kept, "model-Q4_K_M.gguf": replaced } });
    const before = count(h.ctx.manager.list("all"), "verify");
    const up = await h.api("POST", "/api/archives/update", { repoId: REPO, mode: "changed" });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    await h.waitFor((jobs) => count(jobs, "verify") > before && idle(jobs));

    let a = await archive();
    expect(a).toMatchObject({ sha: SHA2, complete: true, badFiles: [], nPacked: 1, nFiles: 4 });
    expect((await readFile(join(dir(), "model-Q4_K_M.gguf"))).equals(replaced)).toBe(true);
    // Only the checkpoint's container and tensors remain packed.
    const left = await internal();
    expect(left.filter((f) => f.rel.startsWith("packed/")).map((f) => f.rel)).toEqual([
      "packed/model.safetensors.lmpack",
    ]);
    expect(left.filter((f) => f.rel.startsWith("objects/"))).toHaveLength(2);
    expect(a.diskBytes).toBeLessThan(a.sizeBytes);
    expect(a.diskBytes).not.toBe(packedBytes);

    const otherPath = await mkdtemp(join(tmpdir(), "lmsafe-store-"));
    try {
      const created = await h.api<{ store: Store }>("POST", "/api/stores", {
        name: "second",
        path: otherPath,
      });
      await h.api("POST", "/api/archives/move", { repoId: REPO, storeId: created.body.store.id });
      await h.waitFor(settled(REPO, "move"));
      const moved = join(otherPath, "org", "packed");
      a = await archive();
      expect(a).toMatchObject({ storeName: "second", nPacked: 1, complete: true });

      await run("unpack");
      expect((await readFile(join(moved, "model.safetensors"))).equals(checkpoint)).toBe(true);
      expect(await internal(moved)).toEqual([]);

      // Packed again, the replaced GGUF goes in too: it is a second weights file.
      await run("pack");
      expect((await archive()).nPacked).toBe(2);
      const trim = (path: string) =>
        h.api<{ archive: Archive }>("DELETE", "/api/archives/files", {
          repoId: REPO,
          paths: [path],
        });
      const trimmed = await trim("model.safetensors");
      expect(trimmed.body.archive).toMatchObject({ nPacked: 1, nFiles: 3, complete: true });
      expect((await internal(moved)).map((f) => f.rel.split("/")[0]).sort()).toEqual([
        "objects",
        "packed",
      ]);
      expect((await trim("model-Q4_K_M.gguf")).body.archive).toMatchObject({ nPacked: 0 });
      expect(await internal(moved)).toEqual([]);
    } finally {
      await rm(otherPath, { recursive: true, force: true });
    }
  });

  it("keeps the packed copy of a file until the update replacing it has finished", async () => {
    await archiveAndWait();
    await run("pack");
    const container = join(dir(), ".lmsafe", "packed", "model-Q4_K_M.gguf.lmpack");

    const replaced = gguf([{ name: "blk.0", type: GGML.Q4_K, data: noise(9 * MB, 9) }]);
    hub.setRepo(REPO, { sha: SHA2, files: { ...FILES, "model-Q4_K_M.gguf": replaced } });
    hub.faults = { chunkDelayMs: 40 };
    const up = await h.api<{ job: Job }>("POST", "/api/archives/update", {
      repoId: REPO,
      mode: "changed",
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    await h.waitFor((jobs) => jobs.some((j) => j.id === up.body.job.id && j.status === "running"));
    await h.api("POST", `/api/jobs/${up.body.job.id}/cancel`);
    await h.waitFor((jobs) =>
      jobs.some((j) => j.id === up.body.job.id && j.status === "cancelled"),
    );
    hub.faults = {};

    // The update never finished: the old version is still the only local copy.
    // Removing an unrelated file sweeps packed storage, and must leave it alone.
    let a = await archive();
    expect(a).toMatchObject({ sha: SHA2, complete: false, nPacked: 2 });
    const trimmed = await h.api("DELETE", "/api/archives/files", {
      repoId: REPO,
      paths: ["config.json"],
    });
    expect(trimmed.status, JSON.stringify(trimmed.body)).toBe(200);
    expect((await stat(container)).isFile()).toBe(true);
    await expect(stat(join(dir(), "model-Q4_K_M.gguf"))).rejects.toThrow();

    // Finishing the update swaps the new file in and only then drops the old copy.
    const before = count(h.ctx.manager.list("all"), "verify");
    const again = await h.api("POST", "/api/archives/update", { repoId: REPO, mode: "changed" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    await h.waitFor((jobs) => count(jobs, "verify") > before && idle(jobs));
    a = await archive();
    expect(a).toMatchObject({ complete: true, badFiles: [], nPacked: 2 });
    expect((await readFile(join(dir(), "model-Q4_K_M.gguf"))).equals(replaced)).toBe(true);
    await expect(stat(container)).rejects.toThrow();
    await run("unpack");
    await expectOriginals(dir(), ["model-Q4_K_L.gguf", "model.safetensors", "blob.bin"]);
  });

  it("refuses an unsafe path before removing anything", async () => {
    await archiveAndWait();
    // `.lmsafe/parts/../../outside.part` is a file of the archive directory itself.
    const outside = join(dir(), "outside.part");
    await writeFile(outside, "keep me");
    const r = await h.api("DELETE", "/api/archives/files", {
      repoId: REPO,
      paths: ["config.json", "../../outside"],
    });
    expect(r.status).toBe(400);
    expect(await readFile(outside, "utf8")).toBe("keep me");
    await expectOriginals(dir(), ["config.json"]);
  });

  it("serializes a removal and a compaction that arrive together", async () => {
    await archiveAndWait();
    // Whichever lands first, the other must see its result: no file may end up
    // with its container swept by a removal that read the metadata too early.
    const [removed, packed] = await Promise.all([
      h.api("DELETE", "/api/archives/files", { repoId: REPO, paths: ["config.json"] }),
      h.api("POST", "/api/archives/pack", { repoId: REPO }),
    ]);
    expect([200, 409]).toContain(removed.status);
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    await h.waitFor(settled(REPO, "pack"));
    expect((await archive()).nPacked).toBe(3);
    await verifyAndWait();
    expect((await archive()).badFiles).toEqual([]);
    await run("unpack");
    await expectOriginals(dir(), [...PACKABLE, "blob.bin"]);
  });

  it("keeps other jobs off an archive that is being packed, and the reverse", async () => {
    hub.faults = { chunkDelayMs: 40 };
    const started = await h.api<{ job: Job }>("POST", "/api/archives", { repoId: REPO });
    await h.waitFor((jobs) => jobs.some((j) => j.status === "running"));
    const busy = await h.api<{ error: string }>("POST", "/api/archives/pack", { repoId: REPO });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toMatch(/download job/);
    await h.api("POST", `/api/jobs/${started.body.job.id}/pause`);
    await h.waitFor((jobs) => jobs.some((j) => j.status === "paused"));
    expect((await h.api("POST", "/api/archives/pack", { repoId: REPO })).status).toBe(409);
    hub.faults = {};
    await h.api("POST", `/api/jobs/${started.body.job.id}/resume`);
    await h.waitFor(settled(REPO, "download"));
    await h.waitFor(settled(REPO, "verify"));

    // Queue a pack behind a paused one so it cannot finish under the assertions.
    const first = await h.api<{ job: Job }>("POST", "/api/archives/pack", { repoId: REPO });
    const again = await h.api<{ job: Job }>("POST", "/api/archives/pack", { repoId: REPO });
    expect(again.body.job.id).toBe(first.body.job.id); // one pack job per archive
    for (const [method, path, body] of [
      ["POST", "/api/archives/verify", { repoId: REPO }],
      ["POST", "/api/archives/unpack", { repoId: REPO }],
      ["POST", "/api/archives/update", { repoId: REPO, mode: "all" }],
      ["DELETE", "/api/archives/files", { repoId: REPO, paths: ["config.json"] }],
    ] as const) {
      const r = await h.api(method, path, body);
      if (h.ctx.manager.get(first.body.job.id)?.active) expect(r.status, path).toBe(409);
    }
    await h.waitFor(settled(REPO, "pack"));
    await run("unpack");
    await expectOriginals();
  });

  it("compacts on its own after a download when LMSAFE_AUTO_COMPACT is set", async () => {
    await h.close();
    h = await createHarness({
      HF_ENDPOINT: hub.hubUrl,
      HF_TOKEN: hub.token,
      LMSAFE_AUTO_COMPACT: "true",
    });
    await h.login();
    const settings = (await h.api<Settings>("GET", "/api/settings")).body;
    expect(settings.engine.autoCompact).toBe(true);
    await h.api("POST", "/api/archives", { repoId: REPO });
    await h.waitFor((jobs) => count(jobs, "pack") === 1 && idle(jobs));
    expect(await archive()).toMatchObject({ nPacked: 3, complete: true, badFiles: [] });
    // A manual verify afterwards does not start another pack.
    await verifyAndWait();
    expect(count(h.ctx.manager.list("all"), "pack")).toBe(1);
  });
});
