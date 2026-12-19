import type { Settings } from "@hf-cloner/shared";
import type { Db } from "../db/index.ts";
import deleteSetting from "../db/queries/delete_setting.sql";
import getSetting from "../db/queries/get_setting.sql";
import setSetting from "../db/queries/set_setting.sql";

const HF_TOKEN_KEY = "hf_token";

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
    if (getSetting.runSync(this.#db, { key: HF_TOKEN_KEY })) return "ui";
    return this.#envToken ? "env" : "none";
  }

  setHfToken(token: string | null): void {
    if (token) setSetting.runSync(this.#db, { key: HF_TOKEN_KEY, value: token });
    else deleteSetting.runSync(this.#db, { key: HF_TOKEN_KEY });
  }
}
