---
name: LMSafe
description: A self-hosted model safe, set as a printed supply catalogue: dense ruled spec lines, each saying whether the part is on your shelf.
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
  column-head:
    textColor: "{colors.pencil-grey}"
    typography: "{typography.label}"
    height: "36px"
    padding: "0 16px 8px"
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

LMSafe sets the Hub as a printed parts catalogue. The page is newsprint, the content sits on a paler sheet, and every model is one ruled spec line whose columns (task, params, updated, downloads, likes) align like a price list. The line ends in the IN SAFE readout, which answers the one question the catalogue exists for: is this part already on my shelf? Structure is carried by rules, not by boxes or shadows. A heavy carbon rule opens each sheet and closes its footer, hairlines separate lines, and a catalogue-yellow band runs across the top as the masthead.

Density is high and deliberate. Rows are about 74px tall, figures are set in a tabular monospace so columns read down cleanly, and labels are a narrow uppercase cut of the same family, the way a catalogue sets its column heads. Colour is spent sparingly: yellow marks where you are and what you have filtered by; green, blue, amber and red are reserved for archive state and never decorate.

A dark "carbon copy" variant inverts the paper into warm near-black (#161512) with paper-coloured ink. The catalogue-yellow band stays exactly the same in both modes, so the masthead and active filters read as the same printed object whichever way the page is lit.

**Key Characteristics:**
- Newsprint ground, paler sheet, carbon ink; warm neutrals only, never cool grey.
- Rules carry structure: a 2px carbon rule heads every catalogue sheet, 1px hairlines divide rows.
- One yellow band: the masthead, active filters and text selection share it.
- Archive state is colour-coded and positionally fixed (the IN SAFE column).
- Archivo for words, Archivo at 78% width uppercase for labels, Azeret Mono for figures.
- Small radii (3–8px); shadows only on floating layers.

## Colors

A warm paper-and-ink palette with one printed yellow and four state inks.

### Primary
- **Carbon Ink** (#1b1b1b): body text, primary buttons, the heavy rule over each catalogue sheet and under column heads, the focus ring. In dark mode it becomes Carbon Paper Ink (#ece7da), so primary buttons invert to light-on-dark.
- **Catalogue Yellow** (#e3b505): the masthead band, active index tabs, active filter chips, the Filters count pip, `::selection`, `theme-color`, and the dial in the mark. Always carries Carbon Ink text. Identical in light and dark.
- **Yellow Shadow** (#4f4205): the 50%-alpha edge on yellow chips so they sit on the sheet without a shadow.
- **Yellow Wash** (#f6e8a8) with **Yellow Wash Ink** (#4a3b00): the soft accent badge and the "↵ Open owner/name" hint inside the search field. Dark: #3b3313 / #f1d56a.

### Secondary (state inks)
- **Stock Green** (#2f6b3a): "In safe". Filled dot plus green link in the IN SAFE column; the "n in safe" count in the tally. Wash #e1eadb. Dark: #6fb57c on #1f3324.
- **Transfer Blue** (#2b5c9e): anything moving. Running jobs show a 3px blue bar on a blue wash with "42% · 48 MB/s"; queued and paused jobs show a dashed blue ring. Wash #dfe6f1. Dark: #7aa5e6 on #1c2a3f.
- **Update Amber** (#a3670a): an archived model with a newer Hub revision, and the gated-model lock. Wash #f3e4c4. Dark: #d9a13c on #3a2c12.
- **Fault Red** (#b3261e): failed files, offline status, destructive buttons. Hover #961f19, wash #f5dcd7. Dark: #e5675c on #3b1d1a.

### Neutral
- **Newsprint** (#f4f1e8): the page ground behind sheets. Dark: Carbon Ground (#161512).
- **Sheet** (#fbfaf5): catalogue sheets, the facet rail, cards, inputs, dialogs. Dark: Carbon Sheet (#1d1c18).
- **Sheet Shade** (#efebdf): row hover (at 70%) and secondary-button hover. Dark: #24221d.
- **Muted Stock** (#ebe6d8): neutral badges, keycaps, ghost hover. Dark: #2a2822.
- **Pencil Grey** (#63625c): owner prefixes, meta text, column heads, tally. Dark: Carbon Pencil (#a39e90).
- **Hairline** (#d8d3c4): row dividers, sheet edges, rail border, idle chip borders. Dark: Carbon Rule (#36332b).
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

**Character:** A grotesque that can narrow itself into catalogue column heads, paired with a squarish monospace for every number. Words and figures are set differently on purpose: a figure is always mono and tabular, even inside a sentence ("90 shown · 1 in safe").

### Hierarchy
- **Display** (700, 26px, line-height 1, -0.02em): page headings such as "Models". The tally sits beside it at 13px regular in Pencil Grey.
- **Wordmark** (700, 19px, -0.02em): "LMSafe" in the masthead only.
- **Title** (600, 14.5px, 20px): the model line. The owner prefix drops to regular weight in Pencil Grey so the model name carries the line.
- **Rail heading** (600, 15px): "Tasks", "Libraries".
- **Body** (400, 14px, 20px): controls, buttons, dialog copy.
- **Meta** (400, 12.5px): task names, relative dates, chip labels, masthead status, the IN SAFE readout.
- **Label** (650, 11px, 16px, 0.07em, uppercase, 78% width): column heads, facet group labels, menu section labels.
- **Figures** (Azeret Mono, 11–11.5px, -0.02em, tabular): params, downloads, likes, sizes, rates, percentages, counts.

### Named Rules
**The Figures Are Mono Rule.** Every number that is data (counts, sizes, rates, percentages, free space) is set in Azeret Mono with tabular figures, wrapped on its own so surrounding words stay in Archivo.

**The Narrow Label Rule.** Uppercase only ever appears in the narrow label cut, small and tracked. Never set full-width Archivo in caps, and never use caps for headings or buttons.

## Layout

The shell is a 56px sticky yellow masthead spanning the viewport, content capped at 1600px with 16px gutters (24px from `sm`). Below it, Discover is a two-track grid from `lg` (1024px): a 300px facet rail on the Sheet with a right hairline, its contents sticky under the masthead and scrolling on their own, then a main column capped at 1320px.

The catalogue sheet is the core layout object. From `xl` (1280px) it splits into two ruled columns filled left to right, the second column carrying a left hairline; below `xl` it is a single column. Each half is a container: at 32rem and wider a row lays out as a six-column spec grid (task 6.25rem, params 2.75rem, updated 4.75rem, downloads 3.5rem, likes 3rem, IN SAFE minmax(8rem, 1fr)), with downloads and likes right-aligned. Narrower, the row collapses to the name, one dotted meta line, and the IN SAFE readout beside or below it. Column heads repeat per half and stick under the masthead.

Below `lg` the rail moves into a left sheet behind a "Filters" button with a yellow count pip, and the masthead nav moves into a left drawer behind a menu button. Rhythm is tight: 6px between chips, 10px between row columns, 16px between page blocks and row padding, 24px for rail padding.

## Elevation & Depth

The system is flat and ruled. Depth comes from paper tone (Newsprint ground under Sheet) and from rule weight, not from shadow. The only resting shadow is a 1px hairline drop at 5% alpha on buttons, inputs and cards, which reads as a printed edge rather than lift. Real shadows appear only on layers that float above the page: dialogs, sheets and menus. Shadow colour is a warm brown-black (`hsl(40 20% 12%)`) in light mode and pure black in dark.

### Shadow Vocabulary
- **Printed edge** (`box-shadow: 0 1px 0 hsl(var(--shadow-color) / 0.05)`): buttons, inputs, selects, cards, active tab.
- **Float** (`box-shadow: 0 14px 32px -12px hsl(var(--shadow-color) / 0.32), 0 2px 6px hsl(var(--shadow-color) / 0.1)`): dialogs, alert dialogs, side sheets.

### Named Rules
**The Rules Not Shadows Rule.** Anything that lives on the page is separated by a rule or a tone change. A shadow larger than the printed edge means the element floats above the page; nothing in the document flow gets one.

**The Heavy Rule Rule.** A catalogue sheet opens with a 2px Carbon Ink top rule, its column heads close with a 1px Carbon Ink rule, and its footer opens with one. Hairlines are for between lines only.

## Shapes

Corners are barely softened, like die-cut card stock: 3px on small inner controls (keycaps, chip close targets), 4px on chips, badges and filter tabs, 6px on buttons, inputs and selects, 8px on cards and dialogs. The catalogue sheet itself is square. Full rounding is reserved for state dots (9px), the jobs count pip, the account avatar and the account pill in the masthead. The mark is a carbon tile (10/64 radius) holding a yellow safe dial with a handle at twelve o'clock.

## Components

### Masthead
The yellow band. Wordmark at left, then nav links in Archivo 600 at 14px; idle links sit at 70% ink, the active link gets full ink and a 3px inset ink underline at the band's bottom edge. Right side: a live dot plus "Idle · 17.9 GB free" (figures mono), and an account pill outlined in ink with an ink avatar disc showing a yellow initial. Bottom edge is a 1px ink rule.

### Catalogue Sheet and Row (signature)
A square Sheet with a hairline border and a 2px ink top rule. Rows are 14px × 16px padded, divided by hairlines, and shade to Sheet Shade at 70% on hover. The model name links to the model page and underlines (1.5px, 3px offset) on hover. Gated models carry an amber lock after the name. When the Hub has no parameter count, the params cell names the packaging format instead (GGUF, MLX, ONNX, GPTQ, AWQ, EXL2, MLC), else an em dash. The footer is ruled in ink and set in meta Pencil Grey.

### IN SAFE Readout (signature)
Always the last column, always at the same x. A 9px dot plus 12.5px text:
- **Absent:** hollow Pencil Grey ring, "Add to safe" in 600 with a hairline underline that darkens on hover.
- **In safe:** filled green dot, green "In safe" link, then "· 1.8 GB" in mono.
- **Partial:** hollow green ring, "Partial" link, "12/30" in mono.
- **Update:** filled amber dot, "In safe · update" with the amber word as the link.
- **Failed:** filled red dot, "In safe · n failed" with the red words as the link.
- **Queued / Paused:** dashed blue ring, "Queued" or "Paused 42%".
- **Running:** blue dot, a 3px blue progress bar (max 112px) over "42% · 48 MB/s" in mono blue; width animates over 700ms ease-out.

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
- **Do** separate content with rules: 2px Carbon Ink to open a sheet, 1px ink under heads, 1px Hairline (#d8d3c4) between lines.
- **Do** end every model line with the IN SAFE readout at a fixed column, using the dot vocabulary above.
- **Do** set every data figure in Azeret Mono with tabular figures, and keep the words around it in Archivo.
- **Do** use the narrow uppercase label (11px, 650, 0.07em, 78% width) for column heads and group labels.
- **Do** keep Catalogue Yellow (#e3b505) identical in light and dark modes.
- **Do** define every colour as a semantic token on `:root` with its carbon-copy value under `.dark`; components reference only the semantic names.

### Don't:
- **Don't** use soft, rounded model cards on a grey canvas; models are ruled lines on a sheet.
- **Don't** give in-flow elements a shadow beyond the 1px printed edge; reserve the float shadow for dialogs, sheets and menus.
- **Don't** use the state inks (green, blue, amber, red) for anything except status.
- **Don't** use Catalogue Yellow as a button fill, link colour or decoration.
- **Don't** introduce cool greys, pure white surfaces or pure black ink.
- **Don't** invent totals or counts the data does not provide; the tally counts only what is shown.
- **Don't** use Hugging Face branding, logo or trade dress.
