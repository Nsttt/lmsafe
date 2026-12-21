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
for (const name of config.deprecatedEnv) {
  logger.warn(`deprecated setting: ${name}`);
}
if (config.host !== "127.0.0.1" && config.host !== "localhost" && !config.publicUrl) {
  logger.warn("listening on a public interface without LMSAFE_PUBLIC_URL; serve it behind HTTPS");
}

let ctx: Awaited<ReturnType<typeof createContext>>;
try {
  ctx = await createContext(config, logger);
} catch (error) {
  // A locked database or an unwritable home is an operator problem: say so plainly.
  logger.fatal(error instanceof DatabaseLockedError ? error.message : error, "could not start");
  process.exit(1);
}
if (!ctx.config.oidc && ctx.passwords.source() === "none" && ctx.passwords.wasConfigured()) {
  logger.error(
    "no sign-in method is configured, so nobody can sign in. This database was set up before, " +
      "so first-run setup stays closed: set LMSAFE_PASSWORD (or the OIDC settings) and restart.",
  );
} else if (ctx.passwords.setupOpen()) {
  logger.warn(
    "no sign-in method is set up yet: open LMSafe in a browser to create the admin password " +
      "(or set LMSAFE_PASSWORD). Until then, anyone who can reach it can claim it.",
  );
}
const app = await buildApp(ctx, { logger });
ctx.manager.start();
const stopMaintenance = startMaintenance(ctx);

await app.listen({ host: config.host, port: config.port });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) {
    return;
  }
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
