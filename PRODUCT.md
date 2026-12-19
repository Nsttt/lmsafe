# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Self-hosters and homelab operators who run local inference (Ollama, llama.cpp, vLLM and similar) and want their own copy of models on their own disks. Technical, browse the Hub often, and come back regularly to grab new models, check for updates and manage storage. Single user or a small household/team behind the operator's own SSO (OpenID Connect).

## Product Purpose

LMSafe (working name in code: hf-cloner) is a self-hosted archive for Hugging Face models. It lets the operator browse the Hub, pick a whole model or just the files they want, and keep a verified, resumable, update-aware copy on their own storage. Success means a model found while browsing ends up complete and verified on local disk with as little friction as possible, and stays current.

## Positioning

Browsing the Hub and owning the result happen in one place: every model in the catalogue shows whether it is already archived, downloading, or out of date on your disks, and archiving is one action away. The Hub tells you what exists; LMSafe tells you what you have, and keeps it safe.

## Operating Context

- Discover is the centerpiece: the browsing experience follows huggingface.co/models (filter rail of tasks and libraries, search, sort, dense model list, infinite scroll) so it feels familiar.
- Model pages show the model card, files, license, parameters, base models and tags, with an archive action.
- Supporting areas: Overview, Archives, Jobs (live download/verify/move queue), Stores (disks), Settings.
- Runs on the operator's server behind a TLS reverse proxy; used from a desktop browser most of the time, occasionally from a phone.

## Capabilities and Constraints

- Hub data comes live from the Hub API: id, author, task (pipeline tag), library, downloads, likes, trending score, last modified, created, parameter count (when known), gated/private. File sizes are known only on the model page / file listing, not in the list endpoint.
- Archive state per repo: not archived, downloading (live progress), complete, incomplete, update available, failed verification.
- Must not use Hugging Face branding, logo or trade dress; the layout pattern is borrowed, the identity is hf-cloner's own.
- Stack: pnpm monorepo, React 19 + Vite + TanStack Router/Query + Tailwind 4 (apps/web), Fastify (apps/server).

## Brand Commitments

- Name: **LMSafe** (confirmed by the user, 2026-12-19). It replaces "hf-cloner" in everything user-facing; internal identifiers may still say hf-cloner until renamed.
- The existing "HC" icon (`assets/icon.svg`) predates the name and is not binding; colour, typography and visual world are open. No Hugging Face branding, logo or trade dress.

## Evidence on Hand

- Real Hub data via the running API; no testimonials, customers or benchmarks exist and none may be invented.

## Product Principles

1. Ownership at a glance: what you already have is visible everywhere you browse.
2. Familiar where it helps: borrow the Hub's browsing patterns so nothing must be relearned.
3. Trust signals first: popularity, recency, author and task drive the decision while browsing.
4. One step from found to archived.
5. Operator-grade honesty: real sizes, real states, real errors.
