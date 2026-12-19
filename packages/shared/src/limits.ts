/**
 * Plain constants shared by the server and the web app. Kept out of schemas.ts
 * so importing one doesn't pull zod into the browser bundle.
 */

/** Shortest admin password LMSafe accepts, from the environment or the UI. */
export const MIN_PASSWORD_LENGTH = 12;
