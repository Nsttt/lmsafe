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
    <div className={cn("grid content-start gap-6", className)}>
      <section className="grid gap-3">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Tasks
        </h3>
        {TASK_GROUPS.map((group) => {
          const Icon = GROUP_ICONS[group.label] ?? Blocks;
          return (
            <div key={group.label} className="grid gap-1.5">
              <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Icon className="size-3.5" />
                {group.label}
              </p>
              <div className="flex flex-wrap gap-1">
                {group.items.map((item) => {
                  const active = value.task === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange({ ...value, task: active ? undefined : item.id })}
                      className={cn(
                        "rounded-md border px-2 py-1 text-xs transition-colors",
                        active
                          ? "border-primary/40 bg-primary-soft text-primary-soft-foreground"
                          : "border-border bg-surface text-foreground/80 hover:border-input hover:text-foreground",
                      )}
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

      <section className="grid gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Libraries
        </h3>
        <div className="flex flex-wrap gap-1">
          {LIBRARIES.map((lib) => {
            const active = value.library === lib.id;
            return (
              <button
                key={lib.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...value, library: active ? undefined : lib.id })}
                className={cn(
                  "rounded-full border px-2.5 py-1 text-xs transition-colors",
                  active
                    ? "border-primary/40 bg-primary-soft text-primary-soft-foreground"
                    : "border-border bg-surface text-foreground/80 hover:border-input hover:text-foreground",
                )}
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
    <span className="inline-flex h-7 items-center gap-1 rounded-full border border-primary/30 bg-primary-soft pr-1 pl-3 text-xs font-medium text-primary-soft-foreground">
      {label}
      <button
        type="button"
        onClick={onClear}
        aria-label={`Remove filter ${label}`}
        className="grid size-5 place-items-center rounded-full hover:bg-primary/15"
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
