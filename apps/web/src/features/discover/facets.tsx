import { LIBRARIES, TASK_GROUPS, taskLabel } from "@hf-cloner/shared";
import {
  AudioLines,
  Blocks,
  Eye,
  Layers,
  type LucideIcon,
  MessageSquareText,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils.ts";

const GROUP_ICONS: Record<string, LucideIcon> = {
  Text: MessageSquareText,
  Multimodal: Layers,
  Vision: Eye,
  Audio: AudioLines,
};

/** Icon for a pipeline tag, from the facet group it belongs to. */
export function taskIcon(task: string | null | undefined): LucideIcon {
  if (!task) return Blocks;
  const group = TASK_GROUPS.find((g) => g.items.some((i) => i.id === task));
  return (group && GROUP_ICONS[group.label]) ?? Blocks;
}

/* Catalogue index tabs: ruled chips, active ones in the masthead yellow. */
const CHIP = "rounded-[4px] border px-2 py-[3px] text-[12.5px] leading-[18px] transition-colors";
const CHIP_ON = "border-band-muted/50 bg-band font-semibold text-band-foreground";
const CHIP_OFF =
  "border-border bg-surface text-foreground/85 hover:border-input hover:text-foreground";

export interface FacetValue {
  task?: string;
  library?: string;
}

/** Task groups + library chips. Clicking an active facet clears it. */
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
          const Icon = GROUP_ICONS[group.label] ?? Blocks;
          return (
            <div key={group.label} className="grid gap-2">
              <p className="label-caps flex items-center gap-1.5 text-muted-foreground">
                <Icon className="size-3.5" />
                {group.label}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {group.items.map((item) => {
                  const active = value.task === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange({ ...value, task: active ? undefined : item.id })}
                      className={cn(CHIP, active ? CHIP_ON : CHIP_OFF)}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </section>

      <section className="grid gap-3 border-t border-border pt-5">
        <h2 className="text-[15px] font-semibold">Libraries</h2>
        <div className="flex flex-wrap gap-1.5">
          {LIBRARIES.map((lib) => {
            const active = value.library === lib.id;
            return (
              <button
                key={lib.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...value, library: active ? undefined : lib.id })}
                className={cn(CHIP, active ? CHIP_ON : CHIP_OFF)}
              >
                {lib.label}
              </button>
            );
          })}
        </div>
      </section>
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

export { taskLabel };
