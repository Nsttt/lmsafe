import { BandwidthSchedule, type Settings } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import deleteSetting from "../db/queries/delete_setting.sql";
import getSetting from "../db/queries/get_setting.sql";
import setSetting from "../db/queries/set_setting.sql";

const HF_TOKEN_KEY = "hf_token";
const NOTIFICATIONS_KEY = "notifications";
const BANDWIDTH_KEY = "bandwidth_schedule";
const VRAM_KEY = "vram_bytes";

export function maskToken(token: string): string {
  return token.length <= 10 ? "••••" : `${token.slice(0, 3)}…${token.slice(-4)}`;
}

export class SettingsService {
  readonly #db: Db;
  readonly #envToken: string | null;

  constructor(db: Db, envToken: string | null) {
    this.#db = db;
    this.#envToken = envToken;
  }

  /** Effective HF token: one set in the UI wins over the environment. */
  hfToken(): string | null {
    return getSetting.runSync(this.#db, { key: HF_TOKEN_KEY })?.value ?? this.#envToken;
  }

  hfTokenSource(): Settings["hfToken"]["source"] {
    if (getSetting.runSync(this.#db, { key: HF_TOKEN_KEY })) {
      return "ui";
    }
    return this.#envToken ? "env" : "none";
  }

  setHfToken(token: string | null): void {
    if (token) {
      setSetting.runSync(this.#db, { key: HF_TOKEN_KEY, value: token });
    } else {
      deleteSetting.runSync(this.#db, { key: HF_TOKEN_KEY });
    }
  }

  /** The stored notification config as JSON (parsed and validated by the notifier). */
  notificationsJson(): string | null {
    return getSetting.runSync(this.#db, { key: NOTIFICATIONS_KEY })?.value ?? null;
  }

  setNotificationsJson(json: string): void {
    setSetting.runSync(this.#db, { key: NOTIFICATIONS_KEY, value: json });
  }

  /** The bandwidth schedule saved in the UI, or null when none is (or it no longer parses). */
  bandwidthSchedule(): BandwidthSchedule | null {
    const raw = getSetting.runSync(this.#db, { key: BANDWIDTH_KEY })?.value;
    if (!raw) {
      return null;
    }
    try {
      return BandwidthSchedule.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  setBandwidthSchedule(schedule: BandwidthSchedule | null): void {
    if (schedule) {
      setSetting.runSync(this.#db, { key: BANDWIDTH_KEY, value: JSON.stringify(schedule) });
    } else {
      deleteSetting.runSync(this.#db, { key: BANDWIDTH_KEY });
    }
  }

  /** GPU memory the operator runs models on, for the fit marks; null when not set. */
  vramBytes(): number | null {
    const n = Number(getSetting.runSync(this.#db, { key: VRAM_KEY })?.value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  setVramBytes(bytes: number | null): void {
    if (bytes) {
      setSetting.runSync(this.#db, { key: VRAM_KEY, value: String(bytes) });
    } else {
      deleteSetting.runSync(this.#db, { key: VRAM_KEY });
    }
  }
}
