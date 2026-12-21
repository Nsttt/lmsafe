/**
 * Plain constants shared by the server and the web app. Kept out of schemas.ts
 * so importing one doesn't pull zod into the browser bundle.
 */

/** Shortest admin password LMSafe accepts, from the environment or the UI. */
export const MIN_PASSWORD_LENGTH = 12;

/** Slowest bandwidth cap accepted, in bytes per second (1 KB/s). */
export const MIN_BANDWIDTH_LIMIT = 1024;
/** Fastest cap accepted (1 TB/s): anything above is "unlimited" in practice. */
export const MAX_BANDWIDTH_LIMIT = 1024 ** 4;
/** Windows a bandwidth schedule may hold. */
export const MAX_BANDWIDTH_WINDOWS = 32;
