---

title: Stores and NAS shares
description: Keep the database local and put the large files on a separate disk or network share.
section: Managing archives
order: 40
---

## Mount a directory

A store is a directory that holds archives. Docker starts with one at `/data/archives`. To add a NAS share, mount it on the host first and confirm that the container user can write to it. The image runs as UID 1000 by default.

For a share mounted at `/mnt/models`, uncomment the following mapping under `services.lmsafe.volumes` in `compose.yaml`. Keep the existing data volume.

```yaml
volumes:
  - lmsafe-data:/data
  - /mnt/models:/models
```

Run `docker compose up -d` to recreate the container with the new mount.

## Register the store

Open **Stores** and choose **Add store**. Enter a name and the path `/models`. The app sees paths inside the container. Check that the free space matches the expected disk before you start a download.

If the share goes offline, check the mount on the host before retrying. Keeping `/data` local lets you use the rest of the app while the share is down.

## Rebuild the catalogue

After reinstalling LMSafe, add your original store directory. Choose **Rescan for archives** in the store menu. LMSafe reads the hidden manifest in each archive.

```text
/models/
  owner/model/.lmsafe.json
  datasets/owner/dataset/.lmsafe.json
```

Include hidden files when copying a store. A rescan restores the archive catalogue. Back up the database separately to preserve jobs, sessions and saved credentials. Stop LMSafe before copying the database and protect the backup like a password.

Rescan also lists untracked `owner/model` and `datasets/owner/dataset` folders that do not have a `.lmsafe.json` yet, such as models downloaded earlier with `hf download` or moved from another tool. Select the folders you want to adopt and LMSafe matches their files by path and size against the Hub, writes `.lmsafe.json` without re-downloading, and verifies checksums in the background. Symlinked folders or files are skipped; copy real files into the store first.

## Database on a share

Check **Settings → Database** to see the journal mode. LMSafe normally uses WAL on local disks and a rollback journal with an exclusive lock on NFS, SMB and FUSE.

Run one instance per database. Use hard mounts and keep file locking enabled. A database on an unavailable hard mount can stall the entire app until the share returns. For rclone stores, enable a write cache with `--vfs-cache-mode writes` so partial downloads can resume.
