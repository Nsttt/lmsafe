import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type EngineOptions, type TransferFile, transferFiles } from "../src/download/engine.ts";
import { RangeSet } from "../src/download/range-set.ts";
import { partPath } from "../src/fs/archive-dir.ts";
import { HubClient } from "../src/hub/client.ts";
import { bytes, FakeHub } from "./fake-hub.ts";

describe("RangeSet", () => {
  it("merges overlapping and adjacent ranges and reports gaps", () => {
    const r = new RangeSet();
    r.add(10, 20);
    r.add(30, 40);
    r.add(20, 25); // adjacent to the first
    r.add(35, 50); // overlaps the second
    expect(r.toJSON()).toEqual([
      [10, 25],
      [30, 50],
    ]);
    expect(r.covered).toBe(35);
    expect(r.missing(0, 60)).toEqual([
      [0, 10],
      [25, 30],
      [50, 60],
    ]);
    expect(r.contains(12, 24)).toBe(true);
    expect(r.contains(12, 26)).toBe(false);
    r.add(0, 100);
    expect(r.missing(0, 100)).toEqual([]);
  });
});

const hub = new FakeHub();
let dir: string;
const SHA = "a".repeat(40);
const big = bytes(5 * 1024 * 1024 + 123, 7);
const medium = bytes(700_000, 3);
const small = Buffer.from('{"hello":"world"}');

beforeAll(async () => {
  await hub.start();
});
afterAll(async () => {
  await hub.stop();
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lmsafe-engine-"));
  hub.faults = {};
  hub.cdnBytesSent = 0;
  hub.cdnRequests = 0;
  hub.authLeakedToCdn = false;
  hub.setRepo("org/model", {
    sha: SHA,
    files: { "model.safetensors": big, "sub/weights.bin": medium, "config.json": small },
  });
  hub.setRepo("org/gated", { sha: SHA, files: { "w.bin": medium }, gated: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(token: string | null = hub.token) {
  const client = new HubClient({ endpoint: hub.hubUrl, getToken: () => token });
  const opts: EngineOptions = {
    fetch: client.fetch,
    hubHeaders: () => client.authHeaders(),
    hubOrigin: new URL(hub.hubUrl).origin,
    connections: 4,
    chunkBytes: 1024 * 1024,
    stallMs: 500,
    maxRetries: 4,
  };
  const files = (repo: string, paths: [string, Buffer][]): TransferFile[] =>
    paths.map(([rel, data]) => ({
      rel,
      size: data.length,
      identity: `${rel}:${data.length}`,
      url: client.resolveUrl(repo, SHA, rel),
      dest: join(dir, rel),
      part: partPath(dir, rel),
    }));
  return { opts, files };
}

const all: [string, Buffer][] = [
  ["model.safetensors", big],
  ["sub/weights.bin", medium],
  ["config.json", small],
];

async function expectContents(entries: [string, Buffer][]) {
  for (const [rel, data] of entries) {
    const got = await readFile(join(dir, rel));
    expect(got.equals(data), `${rel} content`).toBe(true);
  }
}

describe("transferFiles", () => {
  it("downloads chunked files via the CDN without leaking the token", async () => {
    const { opts, files } = setup();
    const done: string[] = [];
    let bytesSeen = 0;
    await transferFiles(files("org/model", all), opts, new AbortController().signal, {
      onBytes: (_r, n) => {
        bytesSeen += n;
      },
      onFileDone: (rel) => done.push(rel),
    });
    await expectContents(all);
    expect(done.sort()).toEqual(["config.json", "model.safetensors", "sub/weights.bin"]);
    expect(bytesSeen).toBe(big.length + medium.length + small.length);
    expect(hub.authLeakedToCdn).toBe(false);
    // the part files and sidecars are cleaned up
    await expect(stat(partPath(dir, "model.safetensors"))).rejects.toThrow();
  });

  it("resumes after an abort, fetching only the missing bytes", async () => {
    const { opts, files } = setup();
    hub.faults = { chunkDelayMs: 5 };
    const ctrl = new AbortController();
    let received = 0;
    const run = transferFiles(files("org/model", all), opts, ctrl.signal, {
      onBytes: (_r, n) => {
        received += n;
        if (received > 2 * 1024 * 1024 && !ctrl.signal.aborted) ctrl.abort();
      },
    });
    await expect(run).rejects.toThrow();
    hub.faults = {};
    const sentBefore = hub.cdnBytesSent;
    let resumed = 0;
    await transferFiles(files("org/model", all), opts, new AbortController().signal, {
      onResume: (_r, n) => {
        resumed += n;
      },
    });
    await expectContents(all);
    expect(resumed).toBeGreaterThan(1024 * 1024);
    // the second run re-sends at most what was in flight at abort time
    const resent = hub.cdnBytesSent - sentBefore;
    expect(resent).toBeLessThan(big.length + medium.length - resumed + 4 * 1024 * 1024);
  });

  it("retries transient CDN failures", async () => {
    const { opts, files } = setup();
    hub.faults = { failNext: 3 };
    const retries: string[] = [];
    await transferFiles(files("org/model", all), opts, new AbortController().signal, {
      onRetry: (_r, e) => retries.push(e),
    });
    await expectContents(all);
    expect(retries.length).toBeGreaterThanOrEqual(3);
  });

  it("recovers from a stalled connection", async () => {
    const { opts, files } = setup();
    hub.faults = { stallAfterBytes: 200_000, stallNext: 2 };
    const retries: string[] = [];
    await transferFiles(files("org/model", all), opts, new AbortController().signal, {
      onRetry: (_r, e) => retries.push(e),
    });
    await expectContents(all);
    expect(retries.some((e) => e.includes("stalled"))).toBe(true);
  });

  it("copes with a server that ignores Range", async () => {
    const { opts, files } = setup();
    hub.faults = { ignoreRange: true };
    await transferFiles(files("org/model", all), opts, new AbortController().signal);
    await expectContents(all);
  });

  it("fails fast on a gated repo without a token", async () => {
    const { opts, files } = setup(null);
    await expect(
      transferFiles(files("org/gated", [["w.bin", medium]]), opts, new AbortController().signal),
    ).rejects.toThrow(/gated or private/);
  });

  it("downloads a gated repo with a token", async () => {
    const { opts, files } = setup();
    await transferFiles(
      files("org/gated", [["w.bin", medium]]),
      opts,
      new AbortController().signal,
    );
    await expectContents([["w.bin", medium]]);
    expect(hub.authLeakedToCdn).toBe(false);
  });
});
