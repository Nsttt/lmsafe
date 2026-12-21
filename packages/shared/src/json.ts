/** A value `JSON.parse` can produce. */
export type Json = string | number | boolean | null | ReadonlyArray<Json> | JsonObject;

/** A parsed JSON object. Keys it does not have read as undefined. */
export interface JsonObject {
  readonly [key: string]: Json | undefined;
}

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
