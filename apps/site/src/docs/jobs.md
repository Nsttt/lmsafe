---

title: Downloads and updates
description: Resume a transfer, check the files you have and decide what to fetch when a repository changes.
section: Managing archives
order: 30
---

## Resume a download

In **Jobs**, use **Pause** to stop a transfer and **Resume** to continue. After a server restart, LMSafe can reuse the ranges it already saved. Use **Retry** for a failed job once you've fixed the reported problem.

![Jobs showing a download in progress and a finished verification](../assets/screens/jobs-queue.webp)

A `.part` file can look full-sized as soon as the download starts. LMSafe reserves space up front and tracks completed byte ranges separately. Check progress in **Jobs** and leave the files under `.lmsafe/parts` in place.

## Verify the files

Open a repository in **Archives** and choose **Verify**. LMSafe hashes the local files and compares them with the recorded hashes. It uses SHA-256 for LFS files and the Git blob hash for regular files. Verification runs separately from downloads.

If verification reports a mismatch, choose **Re-download bad files**. Check **Jobs** for the result.

## Review upstream changes

LMSafe checks the Hub every 12 hours by default. To check now, open the archive and select **Check for update**. If the revision changed, choose **Update…** to review the file list and transfer size.

- **Changed files only** fetches changed and missing files from your selection. Use this to keep a single quantization.
- **Full new snapshot** includes newly added files and the rest of the repository. Check the size before proceeding.

> **Review removed files.** An update can delete files the author removed upstream. Copy anything you want to keep outside the archive before you confirm.

Select **Update** and follow the job. Each replacement stays in staging until it's complete.
