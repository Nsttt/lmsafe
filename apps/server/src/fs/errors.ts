/**
 * Filesystem errors in words an operator can act on. Node reports
 * "EACCES: permission denied, open '/models/…'"; on a NAS share the useful
 * answer is which user needs access, or that the share stopped answering.
 */

/** The identity LMSafe writes files as (what a NAS export must allow). */
function whoAmI(): string {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined ? "this process" : `uid ${uid}, gid ${gid}`;
}

/**
 * A readable message for `err`. Only errors carrying a filesystem path are
 * rewritten; network errors from downloads keep their own wording.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const e = err as NodeJS.ErrnoException;
  if (typeof e.path !== "string" || !e.code) {
    return e.message;
  }
  const at = ` (${e.path})`;
  switch (e.code) {
    case "EACCES":
    case "EPERM":
      return (
        `Permission denied${at}. LMSafe runs as ${whoAmI()}; that user needs write access. ` +
        "On an NFS or SMB share, check the share's owner and the NAS's squash or user mapping " +
        "settings, or run the container as the user that owns the share."
      );
    case "ENOSPC":
      return `The disk is full${at}.`;
    case "EDQUOT":
      return `The share's quota for this user is used up${at}.`;
    case "EROFS":
      return `The filesystem is mounted read-only${at}.`;
    case "EFBIG":
      return (
        `This file is too large for the filesystem${at}. FAT32 can't hold files over 4 GB; ` +
        "use exFAT, NTFS, ext4 or a NAS share for this store."
      );
    case "ENAMETOOLONG":
      return `A file name or path is too long for this filesystem${at}.`;
    case "EINVAL":
      if (["open", "mkdir", "rename", "copyfile"].includes(e.syscall ?? "")) {
        return (
          `The filesystem rejected this file name${at}. SMB and exFAT shares don't allow ` +
          String.raw`\ : * ? " < > | or names ending in a dot or space.`
        );
      }
      return e.message;
    case "ESTALE":
      return (
        `Stale NFS file handle${at}: the share was remounted or its export changed under LMSafe. ` +
        "Retry; if it keeps happening, restart LMSafe after the share is back."
      );
    case "EIO":
      return `The filesystem reported an I/O error${at}. On a NAS share, check the NAS and the network.`;
    case "ETIMEDOUT":
    case "EHOSTDOWN":
    case "EHOSTUNREACH":
    case "ENOTCONN":
      return `The network share stopped responding${at}. Check that the NAS is reachable.`;
    default:
      return e.message;
  }
}
