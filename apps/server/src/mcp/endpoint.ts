/**
 * The MCP endpoint, `/mcp` (Streamable HTTP). Programs authenticate with an API
 * token (`Authorization: Bearer lmsafe_…`), never the session cookie, so there's
 * no CSRF to guard: a cross-site page can't attach the header.
 *
 * Serving is stateless: every request gets a fresh MCP server built for its
 * token, which is what both the 2026 protocol and the SDK's legacy fallback for
 * 2025-era clients expect.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { TokenPrincipal } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { createMcpServer } from "./tools.ts";

export const MCP_PATH = "/mcp";

declare module "fastify" {
  interface FastifyRequest {
    apiToken: TokenPrincipal | null;
  }
}

/** Headers that describe the Node request's framing, not the rebuilt web Request's. */
const HOP_HEADERS = new Set(["connection", "content-length", "transfer-encoding", "keep-alive"]);

function toWebRequest(req: FastifyRequest, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_HEADERS.has(name)) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const v of value) {
        headers.append(name, v);
      }
    } else {
      headers.set(name, String(value));
    }
  }
  const hasBody = req.method === "POST" && req.body !== undefined;
  return new Request(new URL(req.url, "http://lmsafe.invalid"), {
    method: req.method,
    headers,
    body: hasBody ? JSON.stringify(req.body) : undefined,
    signal,
  });
}

export function registerMcp(app: FastifyInstance, ctx: AppContext) {
  if (!app.hasRequestDecorator("apiToken")) {
    app.decorateRequest("apiToken", null);
  }

  const handler = createMcpHandler(
    ({ authInfo }) => {
      const readOnly = !authInfo?.scopes.includes("write");
      return createMcpServer(ctx, { name: authInfo?.clientId ?? "unknown", readOnly });
    },
    {
      onerror: (err) => ctx.log.warn({ err: err.message }, "MCP request failed"),
      logger: {
        debug: (...args: Array<unknown>) => ctx.log.debug({ args }, "mcp sdk"),
        warn: (...args: Array<unknown>) => ctx.log.warn({ args }, "mcp sdk"),
      },
    },
  );
  // Subscription streams never go idle; end them so close() doesn't wait on them.
  app.addHook("preClose", async () => {
    await handler.close();
  });

  app.route({
    method: ["GET", "POST", "DELETE"],
    url: MCP_PATH,
    handler: async (req, reply) => {
      const token = req.apiToken;
      if (!token) {
        return reply.code(401).send({ error: "Missing API token" });
      }
      const abort = new AbortController();
      reply.raw.on("close", () => abort.abort());
      const response = await handler.fetch(toWebRequest(req, abort.signal), {
        parsedBody: req.method === "POST" ? req.body : undefined,
        authInfo: {
          token: token.id,
          clientId: token.name,
          scopes: token.readOnly ? ["read"] : ["read", "write"],
        },
      });
      return reply.send(response);
    },
  });
}
