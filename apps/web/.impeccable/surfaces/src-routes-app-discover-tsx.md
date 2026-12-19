---

version: 1
slug: "src-routes-app-discover-tsx"
primary_target: "src/routes/_app/discover.tsx"
related_targets: ["src/components/app-shell.tsx","src/styles.css"]
---

# Discover (LMSafe)

Scope: the Discover route (`apps/web/src/routes/_app/discover.tsx`) and the app shell it sits in. Mode: Operate.
Audience: self-hosters browsing the Hub to grab models for local inference. Task: find a model by task/library/popularity, see at a glance whether it is already in the safe, archive it in one step.
Constraints: huggingface.co/models browsing layout (facet rail, search, sort, dense two-column list, infinite scroll); no Hugging Face branding; no invented totals (the Hub list API returns no counts).

## Direction contract

THESIS: The Hub as a printed supply catalogue: dense, exact, and every line says whether the part is on your shelf. It refuses the category default of soft rounded model cards on a grey SaaS canvas.

OWN-WORLD: Newsprint ground (#f4f1e8) with a paler sheet (#fbfaf5), carbon ink (#1b1b1b), hairline rules (#d8d3c4), a catalogue-yellow band (#e3b505) for the masthead and active filters, stock green (#2f6b3a) for "In safe", blue (#2b5c9e) for transfers, brown-amber (#a3670a) updates, red (#b3261e) failures. Archivo for UI, Archivo Narrow uppercase for column labels, Azeret Mono tabular figures. 4px radii, rules not shadows.

STORY: The visitor scans a ruled spec sheet of models, reads task, size, recency and popularity in aligned columns, and sees ownership in a fixed IN SAFE column; one link adds the model to the safe.

FIRST VIEWPORT: Yellow masthead band (LMSafe wordmark, nav, transfer/free-space status, user). Left rail of task chip groups and libraries. Main: "Models" heading, active filter chips, name filter, sort select; below, a two-column ruled catalogue sheet with column heads (Task, Params, Updated, Downloads, Likes, In safe), each row ending in the IN SAFE readout.

FORM: Supply Catalogue, position 1 on the ordered list (chosen as IMPECCABLE’S PICK over the assigned direction). seed:9eb69d41e1a7b19d

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Signature

The IN SAFE column: filled green dot "In safe · size", hollow dot "Add to safe", dashed blue "Queued #n", blue hairline bar "42% · 48 MB/s", amber "update", red "n files failed". Aligned at the same x on every row.
