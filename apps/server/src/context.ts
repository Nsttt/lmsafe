/**
 * Composition root: builds every service from the config. The HTTP layer and
 * tests both start from here.
 */
import type {
  HubDatasetDetail,
  HubDatasetsPage,
  HubModelDetail,
  HubModelsPage,
} from "@lmsafe/shared";
import { OAuthServer } from "./auth/oauth.ts";
import { OidcProvider } from "./auth/oidc.ts";
import { LoginThrottle, PasswordService } from "./auth/password.ts";
import { SessionStore } from "./auth/sessions.ts";
import { ApiTokenService } from "./auth/tokens.ts";
import type { Config } from "./config.ts";
import { type Db, type DbStorage, openDatabase } from "./db/index.ts";
import { RateLimiter } from "./download/rate-limiter.ts";
import { Events, type Log } from "./events.ts";
import { fsLabel } from "./fs/mounts.ts";
import { withTimeout } from "./fs/util.ts";
import { TtlCache } from "./hub/cache.ts";
import { HubClient } from "./hub/client.ts";
import { JobManager } from "./jobs/manager.ts";
import { createRunners } from "./jobs/runners.ts";
import { ArchiveService } from "./services/archives.ts";
import { BandwidthService } from "./services/bandwidth.ts";
import { NotificationService } from "./services/notifications.ts";
import { SettingsService } from "./services/settings.ts";
import { StoreService } from "./services/stores.ts";
import { VERSION } from "./version.ts";

export interface AppContext {
  config: Config;
  db: Db;
  /** Where the database lives and how it was opened (journal, locking, warnings). */
  dbStorage: DbStorage;
  log: Log;
  events: Events;
  settings: SettingsService;
  /** The download bandwidth schedule, applied to the limiter every transfer shares. */
  bandwidth: BandwidthService;
  hub: HubClient;
  stores: StoreService;
  archives: ArchiveService;
  manager: JobManager;
  /** Outgoing notifications (webhook, ntfy, Apprise). Fire-and-forget. */
  notifier: NotificationService;
  sessions: SessionStore;
  /** Access to the MCP endpoint: Settings tokens and OAuth grants. */
  tokens: ApiTokenService;
  /** OAuth sign-in for MCP clients. */
  oauth: OAuthServer;
  oidc: OidcProvider | null;
  throttle: LoginThrottle;
  /** Admin password: from LMSAFE_PASSWORD, or created on first run. */
  passwords: PasswordService;
  cache: {
    models: TtlCache<HubModelsPage>;
    model: TtlCache<HubModelDetail>;
    datasets: TtlCache<HubDatasetsPage>;
    dataset: TtlCache<HubDatasetDetail>;
    whoami: TtlCache<string | null>;
    avatars: TtlCache<string | null>;
  };
  close(): Promise<void>;
}

export async function createContext(
  config: Config,
  log: Log,
  options: { fetch?: typeof fetch } = {},
): Promise<AppContext> {
  const { db, applied, storage } = await openDatabase(config.dbPath, {
    journal: config.dbJournal,
  });
  log.info(
    {
      path: storage.path,
      filesystem: fsLabel(storage.fs),
      kind: storage.fs.kind,
      journal: storage.journal,
      exclusive: storage.exclusive,
    },
    "database opened",
  );
  for (const warning of storage.warnings) {
    log.warn(warning);
  }
  if (applied.length) {
    log.info({ migrations: applied }, "database migrated");
  }

  const events = new Events();
  const settings = new SettingsService(db, config.hf.envToken);
  const passwords = new PasswordService(db, {
    envPassword: config.password,
    oidc: Boolean(config.oidc),
  });
  await passwords.init();
  const sessions = new SessionStore(db, config.sessionDays);
  // Sessions from a password that was rotated, replaced or retired since the last run.
  sessions.dropStalePasswordSessions(passwords.fingerprint());
  if (!config.oidc) {
    sessions.dropMethod("oidc");
  } // OIDC was switched off since the last run
  const hub = new HubClient({
    endpoint: config.hf.endpoint,
    getToken: () => settings.hfToken(),
    fetch: options.fetch,
    userAgent: `lmsafe/${VERSION}`,
  });
  const stores = new StoreService(db);
  await stores.ensureDefault(config.archiveDir);
  const notifier = new NotificationService({
    settings,
    log,
    publicUrl: config.publicUrl,
    secrets: () => [settings.hfToken(), config.hf.envToken],
    storeName: (id) => stores.get(id)?.name ?? null,
  });

  // One limiter for every connection of every download job: the cap is global.
  const limiter = new RateLimiter();
  const bandwidth = new BandwidthService({
    settings,
    limiter,
    events,
    log,
    envLimit: config.engine.bandwidthLimit,
  });
  bandwidth.apply();

  // The manager, runners and archive service reference each other; resolve lazily.
  let manager: JobManager | null = null;
  const getManager = () => {
    if (!manager) {
      throw new Error("job manager not ready");
    }
    return manager;
  };
  const archives = new ArchiveService({ db, hub, stores, manager: getManager, events, log });
  const runners = createRunners({
    db,
    hub,
    stores,
    events,
    log,
    engine: config.engine,
    limiter,
    manager: getManager,
    repair: (repoId, paths, opts) => archives.repair(repoId, paths, opts),
  });
  manager = new JobManager({
    db,
    events,
    log,
    maxActive: config.engine.maxActive,
    maxVerify: config.engine.maxVerify,
    runners,
    onDone: (job) => {
      notifier.jobDone(job);
      return archives.onJobDone(job);
    },
    onCancelled: (job) => archives.onJobCancelled(job),
    onFailed: (job, err) => notifier.jobFailed(job, err),
  });
  const jobManager = manager;
  // Finish update commits a crash cut short. In the background: a slow or dead
  // share must not hold up startup.
  const recovering = archives
    .recoverInterrupted()
    .catch((error: Error) => log.warn({ err: error.message }, "update recovery failed"));

  return {
    config,
    db,
    dbStorage: storage,
    log,
    events,
    settings,
    bandwidth,
    hub,
    stores,
    archives,
    manager: jobManager,
    notifier,
    sessions,
    tokens: new ApiTokenService(db),
    oauth: new OAuthServer(db),
    oidc: config.oidc ? new OidcProvider(config.oidc, log) : null,
    throttle: new LoginThrottle(),
    passwords,
    cache: {
      models: new TtlCache(60_000),
      model: new TtlCache(5 * 60_000, 200),
      datasets: new TtlCache(60_000),
      dataset: new TtlCache(5 * 60_000, 200),
      whoami: new TtlCache(10 * 60_000, 4),
      avatars: new TtlCache(24 * 3_600_000, 5000),
    },
    async close() {
      bandwidth.stop();
      await withTimeout(recovering, 10_000);
      await jobManager.shutdown();
      await notifier.close();
      events.close();
      db.close();
    },
  };
}

/** Periodic housekeeping: update checks, history and session pruning. */
export function startMaintenance(ctx: AppContext): () => void {
  const timers: Array<NodeJS.Timeout> = [];
  const { updateCheckHours, jobHistoryDays } = ctx.config.engine;

  const housekeeping = () => {
    try {
      ctx.manager.pruneHistory(jobHistoryDays);
      ctx.sessions.prune();
      ctx.tokens.prune();
      ctx.oauth.pruneClients();
    } catch (error) {
      ctx.log.warn({ err: (error as Error).message }, "housekeeping failed");
    }
  };
  housekeeping();
  timers.push(setInterval(housekeeping, 6 * 3_600_000));

  // Commits interrupted while their store was unreachable: retry once it answers.
  const recover = () => {
    ctx.archives
      .recoverInterrupted({ pendingOnly: true })
      .catch((error: Error) => ctx.log.warn({ err: error.message }, "update recovery failed"));
  };
  timers.push(setInterval(recover, 5 * 60_000));

  if (updateCheckHours > 0) {
    const check = () => void scheduledUpdateCheck(ctx);
    // First check a few minutes after boot, then on the interval.
    timers.push(setTimeout(check, 5 * 60_000), setInterval(check, updateCheckHours * 3_600_000));
  }
  for (const t of timers) {
    t.unref();
  }
  return () => {
    for (const t of timers) {
      clearInterval(t);
    }
  };
}

/**
 * The periodic update check: one notification per run when it finds new revisions.
 * Never rejects; the notification is queued, not awaited.
 */
export async function scheduledUpdateCheck(ctx: AppContext): Promise<void> {
  try {
    const r = await ctx.archives.checkAll();
    ctx.log.info({ checked: r.checked, updates: r.updates }, "scheduled update check finished");
    ctx.notifier.updatesAvailable(r);
  } catch (error) {
    ctx.log.warn({ err: (error as Error).message }, "scheduled update check failed");
  }
}
