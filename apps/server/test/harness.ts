import { mkdtemp, rm } from "node:fs/promises";
import type { OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Json } from "@lmsafe/shared";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../src/config.ts";
import { type AppContext, createContext } from "../src/context.ts";
import type { Log } from "../src/events.ts";
import { buildApp } from "../src/http/app.ts";

const silent: Log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

/** A reply body: its JSON, or the raw text when it is not JSON. */
function parseReply(text: string): Json {
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export const LOCAL_PASSWORD = "correct-horse-battery";

export interface Harness {
  ctx: AppContext;
  app: FastifyInstance;
  home: string;
  cookie: string;
  api<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: { csrf?: boolean; cookie?: string | null },
  ): Promise<{ status: number; body: T; headers: OutgoingHttpHeaders }>;
  login(): Promise<void>;
  waitFor(pred: (jobs: Array<Job>) => boolean, timeoutMs?: number): Promise<Array<Job>>;
  close(): Promise<void>;
}

export async function createHarness(env: Record<string, string>): Promise<Harness> {
  const home = env.LMSAFE_HOME ?? (await mkdtemp(join(tmpdir(), "lmsafe-test-")));
  const config = loadConfig({
    LMSAFE_HOME: home,
    LMSAFE_PASSWORD: LOCAL_PASSWORD,
    LMSAFE_UPDATE_CHECK_HOURS: "0",
    LMSAFE_CONNECTIONS: "4",
    LMSAFE_CHUNK_MB: "1",
    LMSAFE_STALL_SECS: "5",
    LMSAFE_WEB_DIR: join(home, "no-web"),
    ...env,
  });
  const ctx = await createContext(config, silent);
  const app = await buildApp(ctx);
  ctx.manager.start();

  const h: Harness = {
    ctx,
    app,
    home,
    cookie: "",
    async api(method, path, body, opts = {}) {
      const headers: Record<string, string> = {};
      if (opts.csrf !== false) {
        headers["x-lmsafe-request"] = "1";
      }
      const cookie = opts.cookie === undefined ? h.cookie : opts.cookie;
      if (cookie) {
        headers.cookie = cookie;
      }
      if (body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const res = await app.inject({
        method: method as "GET",
        url: path,
        headers,
        payload: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = res.headers["set-cookie"];
      const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      if (first && opts.cookie === undefined) {
        h.cookie = first.split(";")[0] ?? "";
      }
      return { status: res.statusCode, body: parseReply(res.body) as never, headers: res.headers };
    },
    async login() {
      const r = await h.api("POST", "/api/auth/login", { password: LOCAL_PASSWORD });
      if (r.status !== 200) {
        throw new Error(`login failed: ${r.status}`);
      }
    },
    async waitFor(pred, timeoutMs = 20_000) {
      const start = Date.now();
      for (;;) {
        const jobs = ctx.manager.list("all");
        if (pred(jobs)) {
          return jobs;
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(
            `timed out; jobs: ${jobs.map((j) => `${j.type}:${j.status}:${j.error ?? ""}`).join(", ")}`,
          );
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    async close() {
      await app.close();
      await ctx.close();
      if (!env.LMSAFE_HOME) {
        await rm(home, { recursive: true, force: true });
      }
    },
  };
  return h;
}

/** All jobs for a repo of a type have reached a terminal state and at least one exists. */
export const settled = (repoId: string, type: Job["type"]) => (jobs: Array<Job>) => {
  const mine = jobs.filter((j) => j.repoId === repoId && j.type === type);
  return mine.length > 0 && mine.every((j) => !["queued", "running"].includes(j.status));
};
