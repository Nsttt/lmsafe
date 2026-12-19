---
name: LMSafe
description: "A self-hosted model safe, set as a printed supply catalogue: dense ruled two-line entries, the ones already on your shelf marked as such."
colors:
  carbon-ink: "#1b1b1b"
  carbon-ink-hover: "#3a3a37"
  newsprint: "#f4f1e8"
  sheet: "#fbfaf5"
  sheet-shade: "#efebdf"
  muted-stock: "#ebe6d8"
  pencil-grey: "#63625c"
  hairline: "#d8d3c4"
  field-rule: "#c4bda9"
  catalogue-yellow: "#e3b505"
  yellow-shadow: "#4f4205"
  yellow-wash: "#f6e8a8"
  yellow-wash-ink: "#4a3b00"
  stock-green: "#2f6b3a"
  stock-green-wash: "#e1eadb"
  transfer-blue: "#2b5c9e"
  transfer-blue-wash: "#dfe6f1"
  update-amber: "#a3670a"
  update-amber-wash: "#f3e4c4"
  fault-red: "#b3261e"
  fault-red-hover: "#961f19"
  fault-red-wash: "#f5dcd7"
  carbon-ground: "#161512"
  carbon-sheet: "#1d1c18"
  carbon-sheet-shade: "#24221d"
  carbon-rule: "#36332b"
  carbon-paper-ink: "#ece7da"
  carbon-pencil: "#a39e90"
typography:
  display:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "26px"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "-0.02em"
  wordmark:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "19px"
    fontWeight: 700
    letterSpacing: "-0.02em"
  title:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14.5px"
    fontWeight: 600
    lineHeight: "20px"
  body:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: "20px"
  meta:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "12.5px"
    fontWeight: 400
  label:
    fontFamily: "Archivo Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 650
    lineHeight: "16px"
    letterSpacing: "0.07em"
    fontVariation: "\"wdth\" 78"
  figures:
    fontFamily: "Azeret Mono Variable, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "11.5px"
    fontWeight: 400
    letterSpacing: "-0.02em"
    fontFeature: "\"tnum\" 1, \"zero\" 0"
rounded:
  sm: "3px"
  md: "4px"
  lg: "6px"
  xl: "8px"
  full: "9999px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "16px"
  lg: "24px"
  masthead: "56px"
components:
  masthead:
    backgroundColor: "{colors.catalogue-yellow}"
    textColor: "{colors.carbon-ink}"
    height: "{spacing.masthead}"
  button-primary:
    backgroundColor: "{colors.carbon-ink}"
    textColor: "{colors.sheet}"
    rounded: "{rounded.lg}"
    padding: "0 16px"
    height: "36px"
  button-primary-hover:
    backgroundColor: "{colors.carbon-ink-hover}"
  button-secondary:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.carbon-ink}"
    rounded: "{rounded.lg}"
    padding: "0 16px"
    height: "36px"
  button-secondary-hover:
    backgroundColor: "{colors.sheet-shade}"
  button-destructive:
    backgroundColor: "{colors.fault-red}"
    textColor: "#ffffff"
    rounded: "{rounded.lg}"
  input:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.carbon-ink}"
    rounded: "{rounded.lg}"
    padding: "0 12px"
    height: "40px"
  index-tab:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.carbon-ink}"
    typography: "{typography.meta}"
    rounded: "{rounded.md}"
    padding: "3px 8px"
  index-tab-active:
    backgroundColor: "{colors.catalogue-yellow}"
    textColor: "{colors.carbon-ink}"
  filter-chip:
    backgroundColor: "{colors.catalogue-yellow}"
    textColor: "{colors.carbon-ink}"
    rounded: "{rounded.md}"
    height: "28px"
  catalogue-row:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.carbon-ink}"
    typography: "{typography.title}"
    padding: "14px 16px"
  catalogue-row-hover:
    backgroundColor: "{colors.sheet-shade}"
  author-avatar:
    backgroundColor: "{colors.muted-stock}"
    textColor: "{colors.pencil-grey}"
    rounded: "{rounded.sm}"
    width: "16px"
    height: "16px"
  badge-success:
    backgroundColor: "{colors.stock-green-wash}"
    textColor: "{colors.stock-green}"
    rounded: "{rounded.md}"
    padding: "2px 6px"
  badge-info:
    backgroundColor: "{colors.transfer-blue-wash}"
    textColor: "{colors.transfer-blue}"
    rounded: "{rounded.md}"
    padding: "2px 6px"
  badge-warning:
    backgroundColor: "{colors.update-amber-wash}"
    textColor: "{colors.update-amber}"
    rounded: "{rounded.md}"
    padding: "2px 6px"
  badge-danger:
    backgroundColor: "{colors.fault-red-wash}"
    textColor: "{colors.fault-red}"
    rounded: "{rounded.md}"
    padding: "2px 6px"
---

# Design System: LMSafe

## Overview

**Creative North Star: "The Supply Catalogue"**

LMSafe sets the Hub as a printed parts catalogue. The page is newsprint, the content sits on a paler sheet, and every model is a two-line ruled entry, the way the Hub itself lists models: the author's avatar and the model id, then one dotted meta line (task, size, updated, downloads, likes). Models already on your shelf, or on their way to it, carry the IN SAFE readout on the title line, which answers the one question the catalogue exists for: is this part already in the safe? Untracked models carry nothing, so what you own stands out. Structure is carried by rules, not by boxes or shadows. A heavy carbon rule opens each sheet and closes its footer, hairlines separate lines, and a catalogue-yellow band runs across the top as the masthead.

Density is high and deliberate. Rows are about 74px tall, figures are set in a tabular monospace, and labels are a narrow uppercase cut of the same family, the way a catalogue sets its section heads. Colour is spent sparingly: yellow marks where you are and what you have filtered by; green, blue, amber and red are reserved for archive state and never decorate.

A dark "carbon copy" variant inverts the paper into warm near-black (#161512) with paper-coloured ink. The catalogue-yellow band stays exactly the same in both modes, so the masthead and active filters read as the same printed object whichever way the page is lit.

**Key Characteristics:**
- Newsprint ground, paler sheet, carbon ink; warm neutrals only, never cool grey.
- Rules carry structure: a 2px carbon rule heads every catalogue sheet, 1px hairlines divide rows.
- One yellow band: the masthead, active filters and text selection share it.
- Archive state is colour-coded and appears only where it exists: the IN SAFE readout, right-aligned on the title line of tracked models.
- Archivo for words, Archivo at 78% width uppercase for labels, Azeret Mono for figures.
- Small radii (3–8px); shadows only on floating layers.

## Colors

A warm paper-and-ink palette with one printed yellow and four state inks.

### Primary
- **Carbon Ink** (#1b1b1b): body text, primary buttons, the heavy rule over each catalogue sheet and over its footer, the focus ring. In dark mode it becomes Carbon Paper Ink (#ece7da), so primary buttons invert to light-on-dark.
- **Catalogue Yellow** (#e3b505): the masthead band, active index tabs, active filter chips, the Filters count pip, `::selection`, `theme-color`, and the dial in the mark. Always carries Carbon Ink text. Identical in light and dark.
- **Yellow Shadow** (#4f4205): the 50%-alpha edge on yellow chips so they sit on the sheet without a shadow.
- **Yellow Wash** (#f6e8a8) with **Yellow Wash Ink** (#4a3b00): the soft accent badge and the "↵ Open owner/name" hint inside the search field. Dark: #3b3313 / #f1d56a.

### Secondary (state inks)
- **Stock Green** (#2f6b3a): "In safe". Filled dot plus green link in the IN SAFE readout; the "n in safe" count in the tally. Wash #e1eadb. Dark: #6fb57c on #1f3324.
- **Transfer Blue** (#2b5c9e): anything moving. Running jobs draw a 2px blue progress rule along the entry's bottom edge and read "42% · 48 MB/s" in blue; queued and paused jobs show a dashed blue ring. Wash #dfe6f1. Dark: #7aa5e6 on #1c2a3f.
- **Update Amber** (#a3670a): an archived model with a newer Hub revision, and the gated-model lock. Wash #f3e4c4. Dark: #d9a13c on #3a2c12.
- **Fault Red** (#b3261e): failed files, offline status, destructive buttons. Hover #961f19, wash #f5dcd7. Dark: #e5675c on #3b1d1a.

### Neutral
- **Newsprint** (#f4f1e8): the page ground behind sheets. Dark: Carbon Ground (#161512).
- **Sheet** (#fbfaf5): catalogue sheets, the facet rail, cards, inputs, dialogs. Dark: Carbon Sheet (#1d1c18).
- **Sheet Shade** (#efebdf): row hover (at 70%) and secondary-button hover. Dark: #24221d.
- **Muted Stock** (#ebe6d8): neutral badges, keycaps, ghost hover, the author-avatar tile behind a missing or loading image. Dark: #2a2822.
- **Pencil Grey** (#63625c): owner prefixes, the meta line, group labels, tally, the avatar fallback initial. Dark: Carbon Pencil (#a39e90).
- **Hairline** (#d8d3c4): row dividers, the meta-line dots, sheet edges, rail border, idle chip borders. Dark: Carbon Rule (#36332b).
- **Field Rule** (#c4bda9): input and select borders, chip hover borders, scrollbar thumb. Dark: #4a463b.

### Named Rules
**The One Band Rule.** Catalogue Yellow means "masthead or active filter". It is never a button fill, a link colour, or decoration, and it does not change in dark mode.

**The State Ink Rule.** Green, blue, amber and red carry status only: green is in safe, blue is moving, amber is needs attention (update available, gated access), red is failure (failed files, offline, destructive actions). They are never used for emphasis, categories or decoration.

**The Warm Paper Rule.** Every neutral is a warm paper tone. No cool greys, no pure white sheets (#fbfaf5 is the lightest surface), no pure black ink.

## Typography

**Display Font:** Archivo Variable (with ui-sans-serif, system-ui)
**Body Font:** Archivo Variable
**Label Font:** Archivo Variable at `wdth` 78, uppercase
**Figures Font:** Azeret Mono Variable (with ui-monospace, SF Mono, Menlo)

**Character:** A grotesque that can narrow itself into catalogue section labels, paired with a squarish monospace for every number. Words and figures are set differently on purpose: a figure is always mono and tabular, even inside a sentence ("90 shown · 1 in safe").

### Hierarchy
- **Display** (700, 26px, line-height 1, -0.02em): page headings such as "Models". The tally sits beside it at 13px regular in Pencil Grey.
- **Wordmark** (700, 19px, -0.02em): "LMSafe" in the masthead only.
- **Title** (600, 14.5px, 20px): the model entry's first line, after a 16px author avatar. The owner prefix ("owner/") drops to regular weight in Pencil Grey so the model name carries the line.
- **Rail heading** (600, 15px): "Tasks", "Libraries".
- **Body** (400, 14px, 20px): controls, buttons, dialog copy.
- **Meta** (400, 12.5px): the entry's meta line (task, "Updated …"), chip labels, masthead status, the IN SAFE readout.
- **Label** (650, 11px, 16px, 0.07em, uppercase, 78% width): facet group labels, menu section labels.
- **Figures** (Azeret Mono, 11–11.5px, -0.02em, tabular): params or packaging format (set in full ink on the meta line), downloads, likes, sizes, rates, percentages, counts.

### Named Rules
**The Figures Are Mono Rule.** Every number that is data (counts, sizes, rates, percentages, free space) is set in Azeret Mono with tabular figures, wrapped on its own so surrounding words stay in Archivo.

**The Narrow Label Rule.** Uppercase only ever appears in the narrow label cut, small and tracked. Never set full-width Archivo in caps, and never use caps for headings or buttons. The single initial in the author-avatar fallback tile is a monogram, not a label, and is the one exception.

## Layout

The shell is a 56px sticky yellow masthead spanning the viewport, content capped at 1600px with 16px gutters (24px from `sm`). Below it, Discover is a two-track grid from `lg` (1024px): a 300px facet rail on the Sheet with a right hairline, its contents sticky under the masthead and scrolling on their own, then a main column capped at 1320px.

The catalogue sheet is the core layout object. From `xl` (1280px) it splits into two ruled columns filled left to right, the second column carrying a left hairline; below `xl` it is a single column. There are no column heads and no data columns: every entry is the same two lines at every width. The title line wraps, so the model name keeps at least 16rem and a tracked model's IN SAFE readout sits right-aligned beside it, dropping under the name when the row is too narrow. The meta line wraps freely. Entries measure about 74px on desktop and about 95px on a 390px phone.

Below `lg` the rail moves into a left sheet behind a "Filters" button with a yellow count pip, and the masthead nav moves into a left drawer behind a menu button. Rhythm is tight: 6px between chips and between an entry's two lines, 8px from avatar to id, 16px between page blocks, row padding and title-line items, 24px for rail padding.

## Elevation & Depth

The system is flat and ruled. Depth comes from paper tone (Newsprint ground under Sheet) and from rule weight, not from shadow. The only resting shadow is a 1px hairline drop at 5% alpha on buttons, inputs and cards, which reads as a printed edge rather than lift. Real shadows appear only on layers that float above the page: dialogs, sheets and menus. Shadow colour is a warm brown-black (`hsl(40 20% 12%)`) in light mode and pure black in dark.

### Shadow Vocabulary
- **Printed edge** (`box-shadow: 0 1px 0 hsl(var(--shadow-color) / 0.05)`): buttons, inputs, selects, cards, active tab.
- **Float** (`box-shadow: 0 14px 32px -12px hsl(var(--shadow-color) / 0.32), 0 2px 6px hsl(var(--shadow-color) / 0.1)`): dialogs, alert dialogs, side sheets.

### Named Rules
**The Rules Not Shadows Rule.** Anything that lives on the page is separated by a rule or a tone change. A shadow larger than the printed edge means the element floats above the page; nothing in the document flow gets one.

**The Heavy Rule Rule.** A catalogue sheet opens with a 2px Carbon Ink top rule and its footer opens with a 1px Carbon Ink rule. Hairlines are for between entries only.

## Shapes

Corners are barely softened, like die-cut card stock: 3px on small inner controls (keycaps, chip close targets) and on the 16px author avatar (5px on the 28–32px avatar in the model page heading), 4px on chips, badges and filter tabs, 6px on buttons, inputs and selects, 8px on cards and dialogs. The catalogue sheet itself is square. Full rounding is reserved for state dots (9px), the jobs count pip, the account avatar and the account pill in the masthead. The mark is a carbon tile (10/64 radius) holding a yellow safe dial with a handle at twelve o'clock.

## Components

### Masthead
The yellow band. Wordmark at left, then nav links in Archivo 600 at 14px; idle links sit at 70% ink, the active link gets full ink and a 3px inset ink underline at the band's bottom edge. Right side: a live dot plus "Idle · 17.9 GB free" (figures mono), and an account pill outlined in ink with an ink avatar disc showing a yellow initial. Bottom edge is a 1px ink rule.

### Catalogue Sheet and Entry (signature)
A square Sheet with a hairline border and a 2px ink top rule. Entries are 14px × 16px padded, divided by hairlines, and shade to Sheet Shade at 70% on hover or when their link has keyboard focus. Each entry is two lines, 6px apart:
- **Title line:** a 16px author avatar (3px radius; the Hub avatar for the owner, or the owner's initial on Muted Stock when there is none), then "owner/" in regular Pencil Grey and the name in 600, truncating, and an amber lock after it for gated models. A tracked model's IN SAFE readout sits right-aligned at the end of this line.
- **Meta line:** 12.5px Pencil Grey: task icon and task label · params (or, when the Hub has no count, the packaging format: GGUF, MLX, ONNX, GPTQ, AWQ, EXL2, MLC) in mono at full ink · "Updated …" · download icon and count · heart icon and count. Missing items are dropped, never replaced with a dash.

The dots are clipped leading separators: every meta item carries its own Hairline dot (empty alt text) in a 16px slot, and the line is pulled 20px left inside an overflow-clipped box, so the first item on any wrapped line hides its dot and no line ends in a stray separator.

The whole entry is one link to the model page, stretched over the entry (`after:absolute after:inset-0`); the In safe links sit above it at `z-10` so they stay clickable. Focus underlines the id (1.5px, 3px offset). There is no per-entry "Add to safe": archiving starts from the model page, in its header and its archive panel; the model page title carries a 28–32px author avatar. The footer is ruled in ink and set in meta Pencil Grey.

### IN SAFE Readout (signature)
Shown only for models in the safe or in the job queue; untracked entries show nothing. A 9px dot plus 12.5px text, right-aligned on the title line:
- **In safe:** filled green dot, green "In safe" link, then "· 1.8 GB" in mono.
- **Partial:** hollow green ring, "Partial" link, "12/30" in mono.
- **Update:** filled amber dot, "In safe · update" with the amber word as the link.
- **Failed:** filled red dot, "In safe · n failed" with the red words as the link.
- **Queued / Paused:** dashed blue ring, "Queued" or "Paused 42%".
- **Running:** blue dot and "42% · 48 MB/s" in mono blue (verify and move jobs read "Verifying 42%" / "Moving 42%"), while a 2px Transfer Blue rule draws along the entry's bottom edge, scaling from the left over 700ms ease-out.

### Index Tabs (facet chips)
4px-radius ruled chips, 12.5px, 3px × 8px. Idle: Sheet fill, hairline border, ink at 85%, hover brightens border to Field Rule and text to full ink. Active: Catalogue Yellow fill, 600 weight, Yellow Shadow edge at 50%. Groups are headed by a narrow label with a 14px line icon.

### Filter Chips
28px yellow chips naming an active query, task or library, with a 20px close target that tints ink at 10% on hover. A "Clear all" text link sits after them in Pencil Grey with a hairline underline.

### Buttons
- **Shape:** gently squared (6px).
- **Primary:** Carbon Ink fill, Sheet text, 14px medium, 36px tall; hover to #3a3a37; presses down 1px.
- **Secondary:** Sheet fill with hairline border, hover to Sheet Shade, presses down 1px.
- **Outline / Ghost:** transparent; ghost text in Pencil Grey, both hover to Muted Stock.
- **Destructive:** Fault Red fill, white text, hover #961f19.
- **Focus:** 2px ink outline, 2px offset, everywhere.

### Inputs / Fields
Sheet fill, Field Rule border, 6px radius, printed-edge shadow. The Discover search is 40px tall with a 16px search icon inset left and an "Enter" keycap (mono, Muted Stock) inset right; when the text looks like owner/name the keycap becomes a Yellow Wash "↵ Open owner/name" hint. Focus switches the border to ink with a 3px ink ring at 20%. Invalid fields take a Fault Red border.

### Badges
4px radius, 12px medium, 2px × 6px. Tones map one-to-one to state inks on their washes (success, info, warning, danger), plus neutral (Muted Stock with hairline) and accent (Yellow Wash).

## Do's and Don'ts

### Do:
- **Do** separate content with rules: 2px Carbon Ink to open a sheet, 1px ink over its footer, 1px Hairline (#d8d3c4) between entries.
- **Do** set every model as the two-line entry (avatar and id, then one dotted meta line), and show the IN SAFE readout only on models that are tracked, using the dot vocabulary above.
- **Do** set every data figure in Azeret Mono with tabular figures, and keep the words around it in Archivo.
- **Do** use the narrow uppercase label (11px, 650, 0.07em, 78% width) for group and section labels.
- **Do** keep Catalogue Yellow (#e3b505) identical in light and dark modes.
- **Do** define every colour as a semantic token on `:root` with its carbon-copy value under `.dark`; components reference only the semantic names.

### Don't:
- **Don't** use soft, rounded model cards on a grey canvas; models are ruled entries on a sheet.
- **Don't** lay model data out in a spec grid with column heads, and don't put per-entry archive buttons in the list; the action belongs on the model page.
- **Don't** give in-flow elements a shadow beyond the 1px printed edge; reserve the float shadow for dialogs, sheets and menus.
- **Don't** use the state inks (green, blue, amber, red) for anything except status.
- **Don't** use Catalogue Yellow as a button fill, link colour or decoration.
- **Don't** introduce cool greys, pure white surfaces or pure black ink.
- **Don't** invent totals or counts the data does not provide; the tally counts only what is shown.
- **Don't** use Hugging Face branding, logo or trade dress.
