import {
  DATASET_FORMATS,
  DATASET_MODALITIES,
  DATASET_SIZES,
  DATASET_TASKS,
  type Facet,
  formatLabel,
  LIBRARIES,
  modalityLabel,
  sizeCategoryLabel,
  TASK_GROUPS,
  taskLabel,
} from "@lmsafe/shared";
import {
  AudioLines,
  Blocks,
  Box,
  ChartLine,
  Clapperboard,
  Database,
  Eye,
  FileText,
  Globe,
  ImageIcon,
  Layers,
  type LucideIcon,
  type LucideProps,
  MessageSquareText,
  Table,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils.ts";

const GROUP_ICONS = new Map<string, LucideIcon>([
  ["Text", MessageSquareText],
  ["Multimodal", Layers],
  ["Vision", Eye],
  ["Audio", AudioLines],
]);

/** Icon for a pipeline tag, from the facet group it belongs to. */
function taskIcon(task: string | null | undefined): LucideIcon {
  if (!task) {
    return Blocks;
  }
  const group = TASK_GROUPS.find((g) => g.items.some((i) => i.id === task));
  return (group && GROUP_ICONS.get(group.label)) ?? Blocks;
}

const MODALITY_ICONS = new Map<string, LucideIcon>([
  ["text", MessageSquareText],
  ["image", ImageIcon],
  ["audio", AudioLines],
  ["video", Clapperboard],
  ["tabular", Table],
  ["document", FileText],
  ["timeseries", ChartLine],
  ["3d", Box],
  ["geospatial", Globe],
]);

/** Icon for a dataset modality ("text", "image", …). */
function modalityIcon(modality: string | null | undefined): LucideIcon {
  return (modality && MODALITY_ICONS.get(modality)) || Database;
}

/** Renders the icon for a pipeline tag. */
export function TaskIcon({ task, ...props }: { task: string | null | undefined } & LucideProps) {
  const Icon = taskIcon(task);
  // oxlint-disable-next-line react/static-components -- Icon is one of the module-level icons above, not created here.
  return <Icon {...props} />;
}

/** Renders the icon for a dataset modality. */
export function ModalityIcon({
  modality,
  ...props
}: { modality: string | null | undefined } & LucideProps) {
  const Icon = modalityIcon(modality);
  // oxlint-disable-next-line react/static-components -- Icon is one of the module-level icons above, not created here.
  return <Icon {...props} />;
}

/* Catalogue index tabs: ruled chips, active ones in the masthead yellow. */
const CHIP = "rounded-[4px] border px-2 py-[3px] text-[12.5px] leading-[18px] transition-colors";
const CHIP_ON = "border-band-muted/50 bg-band font-semibold text-band-foreground";
const CHIP_OFF =
  "border-border bg-surface text-foreground/85 hover:border-input hover:text-foreground";

/** One row of facet chips. Clicking the active chip clears it. */
function Chips({
  items,
  value,
  onPick,
}: {
  items: Array<Facet>;
  value: string | undefined;
  onPick: (id: string | undefined) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((item) => {
        const active = value === item.id;
        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={active}
            onClick={() => onPick(active ? undefined : item.id)}
            className={cn(CHIP, active ? CHIP_ON : CHIP_OFF)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

function RailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-3 border-t border-border pt-5 first:border-t-0 first:pt-0">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export interface FacetValue {
  task?: string;
  library?: string;
}

/** Model facets: task groups and libraries. */
export function FacetRail({
  value,
  onChange,
  className,
}: {
  value: FacetValue;
  onChange: (next: FacetValue) => void;
  className?: string;
}) {
  return (
    <div className={cn("grid content-start gap-5", className)}>
      <section className="grid gap-4">
        <h2 className="text-[15px] font-semibold">Tasks</h2>
        {TASK_GROUPS.map((group) => {
          const Icon = GROUP_ICONS.get(group.label) ?? Blocks;
          return (
            <div key={group.label} className="grid gap-2">
              <p className="label-caps flex items-center gap-1.5 text-muted-foreground">
                <Icon className="size-3.5" />
                {group.label}
              </p>
              <Chips
                items={group.items}
                value={value.task}
                onPick={(task) => onChange({ ...value, task })}
              />
            </div>
          );
        })}
      </section>

      <RailSection title="Libraries">
        <Chips
          items={LIBRARIES}
          value={value.library}
          onPick={(library) => onChange({ ...value, library })}
        />
      </RailSection>
    </div>
  );
}

export interface DatasetFacetValue {
  task?: string;
  modality?: string;
  size?: string;
  format?: string;
}

/** Dataset facets, in the order the Hub offers them: modality, size, format, task. */
export function DatasetFacetRail({
  value,
  onChange,
  className,
}: {
  value: DatasetFacetValue;
  onChange: (next: DatasetFacetValue) => void;
  className?: string;
}) {
  return (
    <div className={cn("grid content-start gap-5", className)}>
      <RailSection title="Modalities">
        <Chips
          items={DATASET_MODALITIES}
          value={value.modality}
          onPick={(modality) => onChange({ ...value, modality })}
        />
      </RailSection>
      <RailSection title="Size (rows)">
        <Chips
          items={DATASET_SIZES}
          value={value.size}
          onPick={(size) => onChange({ ...value, size })}
        />
      </RailSection>
      <RailSection title="Format">
        <Chips
          items={DATASET_FORMATS}
          value={value.format}
          onPick={(format) => onChange({ ...value, format })}
        />
      </RailSection>
      <RailSection title="Tasks">
        <Chips
          items={DATASET_TASKS}
          value={value.task}
          onPick={(task) => onChange({ ...value, task })}
        />
      </RailSection>
    </div>
  );
}

/** A removable chip describing one active filter. */
export function FilterChip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <span className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-band-muted/50 bg-band pr-1 pl-2.5 text-[12.5px] font-semibold text-band-foreground">
      {label}
      <button
        type="button"
        onClick={onClear}
        aria-label={`Remove filter ${label}`}
        className="grid size-5 place-items-center rounded-[3px] hover:bg-band-foreground/10"
      >
        <X className="size-3" />
      </button>
    </span>
  );
}

export function libraryLabel(id: string): string {
  return LIBRARIES.find((l) => l.id === id)?.label ?? id;
}

export { formatLabel, modalityLabel, sizeCategoryLabel, taskLabel };
