/**
 * Repo id rules. A repo id becomes path segments under a store directory, so it
 * must never be able to escape that directory.
 *
 * Models are "owner/name". Datasets carry the Hub's own URL prefix,
 * "datasets/owner/name": "datasets" is a reserved name on the Hub, so the two
 * kinds can never collide, and a dataset archives under `<store>/datasets/…`.
 */

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type RepoType = "model" | "dataset";
export const REPO_TYPES = ["model", "dataset"] as const;

/** Prefix that marks a dataset repo id, as in huggingface.co/datasets/owner/name. */
export const DATASET_PREFIX = "datasets/";

/** Which kind of Hub repo an id names. */
export function repoType(repoId: string): RepoType {
  return repoId.startsWith(DATASET_PREFIX) ? "dataset" : "model";
}

/** The id the Hub API uses within its kind: "datasets/acme/corpus" -> "acme/corpus". */
export function bareRepoId(repoId: string): string {
  return repoId.startsWith(DATASET_PREFIX) ? repoId.slice(DATASET_PREFIX.length) : repoId;
}

/** Our repo id for a Hub id of the given kind: ("dataset", "acme/corpus") -> "datasets/acme/corpus". */
export function toRepoId(type: RepoType, hubId: string): string {
  return type === "dataset" ? `${DATASET_PREFIX}${bareRepoId(hubId)}` : hubId;
}

/**
 * True for "name" or "owner/name" (optionally behind the "datasets/" prefix)
 * with Hub-safe characters and no traversal.
 */
export function isValidRepoId(repoId: string): boolean {
  const parts = bareRepoId(repoId).split("/");
  if (parts.length < 1 || parts.length > 2) {
    return false;
  }
  return parts.every((p) => p.length <= 96 && SEGMENT.test(p) && !p.includes(".."));
}

/**
 * A file path inside a repo, as listed by the Hub. Rejects absolute paths,
 * traversal, backslashes and empty segments.
 */
export function isSafeRepoPath(path: string): boolean {
  if (!path || path.length > 1024) {
    return false;
  }
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return false;
  }
  return path.split("/").every((p) => p !== "" && p !== "." && p !== "..");
}

const NON_MODEL_ROOTS = new Set([
  "",
  "api",
  "blog",
  "chat",
  "collections",
  "datasets",
  "docs",
  "enterprise",
  "huggingface",
  "join",
  "learn",
  "login",
  "logout",
  "models",
  "new",
  "notifications",
  "organizations",
  "papers",
  "posts",
  "pricing",
  "search",
  "settings",
  "spaces",
  "tasks",
]);

const REPO_SUBPAGES = new Set([
  "blame",
  "blob",
  "commit",
  "commits",
  "discussions",
  "edit",
  "raw",
  "resolve",
  "settings",
  "tree",
  "upload",
]);

/**
 * Repo id from a huggingface.co URL path: "/Qwen/Qwen3-8B/tree/main" ->
 * "Qwen/Qwen3-8B", "/datasets/acme/corpus/viewer" -> "datasets/acme/corpus".
 * Returns null for pages that are not a model or dataset.
 */
export function repoIdFromHubPath(pathname: string): string | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] === "datasets") {
    const [, owner, name] = parts;
    if (!owner || !name || REPO_SUBPAGES.has(name)) {
      return null;
    }
    const id = `${DATASET_PREFIX}${owner}/${name}`;
    return isValidRepoId(id) ? id : null;
  }
  const [first, second] = parts;
  if (!first || NON_MODEL_ROOTS.has(first)) {
    return null;
  }
  // A user/org profile page is "/<name>"; models always live at "/<owner>/<name>".
  if (!second || REPO_SUBPAGES.has(second)) {
    return null;
  }
  const id = `${first}/${second}`;
  return isValidRepoId(id) ? id : null;
}
