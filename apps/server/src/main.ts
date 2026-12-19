/**
 * LMSafe server entry point.
 *
 *   node --import reylo/register src/main.ts
 *
 * Configuration comes from the environment (see .env.example).
 */
import Fastify from "fastify";
import { loadConfig } from "./config.ts";
import { createContext, startMaintenance } from "./context.ts";
import { DatabaseLockedError } from "./db/index.ts";
import { buildApp } from "./http/app.ts";
import { VERSION } from "./version.ts";

const config = loadConfig();
// A bare Fastify instance just to own the pino logger used everywhere.
const logger = Fastify({ logger: { level: config.logLevel } }).log;

logger.info(
  { version: VERSION, home: config.home, archiveDir: config.archiveDir },
  "starting LMSafe",
);
if (!config.oidc && !config.localLogin) {
  logger.warn(
    "no login method is configured: set LMSAFE_OIDC_ISSUER/LMSAFE_OIDC_CLIENT_ID (or LMSAFE_LOCAL_LOGIN) to sign in",
  );
}
if (config.host !== "127.0.0.1" && config.host !== "localhost" && !config.publicUrl) {
  logger.warn("listening on a public interface without LMSAFE_PUBLIC_URL; serve it behind HTTPS");
}

let ctx: Awaited<ReturnType<typeof createContext>>;
try {
  ctx = await createContext(config, logger);
} catch (err) {
  // A locked database or an unwritable home is an operator problem: say so plainly.
  logger.fatal(err instanceof DatabaseLockedError ? err.message : err, "could not start");
  process.exit(1);
}
const app = await buildApp(ctx, { logger });
ctx.manager.start();
const stopMaintenance = startMaintenance(ctx);

await app.listen({ host: config.host, port: config.port });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "shutting down");
  // Never hang: a stuck connection or job must not block a restart forever.
  setTimeout(() => {
    logger.error("shutdown timed out; exiting");
    process.exit(1);
  }, 20_000).unref();
  stopMaintenance();
  // Stop accepting requests, then park running jobs as queued so they resume on restart.
  await app.close().catch(() => {});
  await ctx.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
