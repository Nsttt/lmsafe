/** Small per-browser conveniences. Storage may be unavailable; never rely on it. */

const LAST_TASK = "lmsafe-last-task";

export function getLastTask(): string | null {
  try {
    return localStorage.getItem(LAST_TASK);
  } catch {
    return null;
  }
}

export function setLastTask(task: string): void {
  try {
    localStorage.setItem(LAST_TASK, task);
  } catch {
    // ignore
  }
}
