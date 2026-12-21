/**
 * The Settings view and the Hugging Face token update, shared by the HTTP API
 * and the MCP tools so both behave the same.
 */
import type { Settings } from "@lmsafe/shared";
import type { AppContext } from "../context.ts";
import { toApiFilesystem } from "../fs/mounts.ts";
import { VERSION } from "../version.ts";
import { maskToken } from "./settings.ts";

export async function settingsView(ctx: AppContext): Promise<Settings> {
  const token = ctx.settings.hfToken();
  const user = token ? await ctx.cache.whoami.get(token, () => ctx.hub.whoami()) : null;
  return {
    version: VERSION,
    password: ctx.passwords.source(),
    hfToken: {
      source: ctx.settings.hfTokenSource(),
      preview: token ? maskToken(token) : null,
      user,
    },
    engine: {
      maxActive: ctx.config.engine.maxActive,
      maxVerify: ctx.config.engine.maxVerify,
      connections: ctx.config.engine.connections,
      updateCheckHours: ctx.config.engine.updateCheckHours,
      hfEndpoint: ctx.config.hf.endpoint,
    },
    database: {
      path: ctx.dbStorage.path,
      filesystem: toApiFilesystem(ctx.dbStorage.fs, ctx.dbStorage.warnings),
      journal: ctx.dbStorage.journal,
      exclusive: ctx.dbStorage.exclusive,
    },
    vramBytes: ctx.settings.vramBytes(),
  };
}

/** Set or clear the GPU memory used to mark which models fit. */
export async function updateVram(ctx: AppContext, vramBytes: number | null): Promise<Settings> {
  ctx.settings.setVramBytes(vramBytes);
  ctx.events.invalidate("settings");
  return settingsView(ctx);
}

/** Save (after checking it with the Hub) or clear the token set from the UI. */
export async function updateHfToken(ctx: AppContext, token: string | null): Promise<Settings> {
  ctx.cache.whoami.clear();
  if (token) {
    // Verify with the Hub before saving, so a typo never becomes the stored token.
    const user = await ctx.hub.verifyToken(token);
    ctx.settings.setHfToken(token);
    void ctx.cache.whoami.get(token, async () => user);
  } else {
    ctx.settings.setHfToken(null);
  }
  ctx.cache.model.clear(); // gated cards may now be visible
  ctx.events.invalidate("settings");
  return settingsView(ctx);
}
