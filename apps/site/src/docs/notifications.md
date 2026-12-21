---

title: Notifications
description: Get a message when updates appear, a download finishes or a job fails, through a webhook, ntfy or Apprise.
section: Administration
order: 55
---

## Choose a destination

Open **Settings → Notifications**, turn on **Send notifications** and pick a destination.

- **Webhook (JSON)** posts the [payload below](#webhook-payload) to any URL. Use it for Home Assistant, n8n, Node-RED or your own receiver.
- **ntfy** publishes to a topic URL such as `https://ntfy.sh/my-lmsafe-topic` or the same path on your own ntfy server. For a protected topic, add an `Authorization` header with `Bearer tk_…`.
- **Apprise API** posts to a notify URL such as `http://apprise:8000/notify/lmsafe`. Apprise sends the message on to Telegram, Discord, Matrix, email and its other services, configured under that key.

Headers you add go with every message, so a receiver can check a token. When you open Settings again, LMSafe shows only the URL's host and a masked value for each header. Leave a field empty to keep what's saved. If you point the URL at a different host, enter the header values again: saved values stay with the host they were entered for. Put credentials in a header, not in the URL as `user:password@`.

Save, then choose **Send test notification**. The test uses the saved settings, even with notifications turned off, and reports the destination's answer.

## Pick the events

- **Updates available.** A scheduled update check found a new upstream revision. Each check sends at most one message, listing every archive that has an update. A check that only finds updates you were already told about sends nothing.
- **Download finished.** A download completed. Verification starts next.
- **Job failed.** A download, move or verification stopped with an error.
- **Verification failed.** Files still don't match their recorded hashes and nothing else will happen on its own. After a download, LMSafe re-downloads bad files once and verifies again, so this message comes after that second check. A verification you start yourself reports straight away.

## Delivery

LMSafe sends each message in the background, so a slow or unreachable destination never holds up downloads or update checks. Each attempt waits up to 10 seconds. A network error, a timeout, a 429 or a 5xx response is retried twice, after 2 and then 8 seconds. Other errors aren't retried. Failures appear only in the server log.

LMSafe doesn't follow redirects, so your headers only go to the URL you entered. Messages never include your Hugging Face token or any LMSafe credential, and anything that looks like one is replaced with `[redacted]` before sending.

## Webhook payload

The webhook receives a `POST` with `Content-Type: application/json`:

```json
{
  "version": 1,
  "id": "6f1c0a52-3f0e-4a8e-9b51-0c2f6d1e7a90",
  "event": "download_finished",
  "timestamp": "2026-12-21T09:30:00.000Z",
  "severity": "success",
  "title": "Download finished: org/model",
  "message": "org/model is archived (14.2 GB). Verification runs next.",
  "url": "https://models.example.com/archives/org/model",
  "data": {
    "jobId": "…",
    "repoId": "org/model",
    "revision": "main",
    "sha": "…",
    "reason": "archive",
    "bytes": 15247314944,
    "store": "default"
  }
}
```

`event` is one of `updates_available`, `download_finished`, `job_failed`, `verification_failed` or `test`. `severity` is `info`, `success`, `warning` or `error`. `url` links to LMSafe when `LMSAFE_PUBLIC_URL` is set and is `null` otherwise. Version 1 only gains fields; existing ones keep their meaning. Repository ids follow LMSafe's form: `owner/name` for models, `datasets/owner/name` for datasets.

`data` depends on the event:

| Event                 | `data` fields                                                                                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `updates_available`   | `checked` (archives checked), `total` (archives with updates), `updates`: up to 50 of `{ repoId, localSha, remoteSha, new }`. `new` is `false` for updates reported by an earlier check. |
| `download_finished`   | `jobId`, `repoId`, `revision`, `sha`, `reason` (`archive`, `update`, `repair` or `add-files`), `bytes`, `store` (store name)                                                             |
| `job_failed`          | `jobId`, `type` (`download`, `move` or `verify`), `reason`, `repoId`, `error`                                                                                                            |
| `verification_failed` | `jobId`, `repoId`, `sha`, `badFiles` (up to 50 paths), `badCount`, `repairAttempted` (`true` when the automatic re-download already ran)                                                 |
| `test`                | empty                                                                                                                                                                                    |

ntfy gets the title, message, a tag and a priority (4 for failures) through its JSON publishing API, with `url` as the click action. Apprise gets `title`, `body` and `type` (`info`, `success`, `warning` or `failure`).

## Not available over MCP

Agents connected over [MCP](/docs/mcp/) can't read or change notification settings. Settings decide where LMSafe sends outgoing requests and which headers they carry. A tool that changed them would let a connected app, or text an agent picked up from a model card, redirect your notifications or make the server post to other addresses on your network. Configure notifications in the web app.
