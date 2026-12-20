import {
  type FileEntry,
  formatBytes,
  redundantWeights,
  weightFormatLabel,
  weightFormatSummary,
} from "@lmsafe/shared";
import { Search } from "lucide-react";
import type * as React from "react";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Checkbox } from "@/components/ui/misc.tsx";
import { cn } from "@/lib/utils.ts";

export interface FilePickerProps {
  files: FileEntry[];
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  /** Return a reason to lock a row (it stays visible but can't be toggled). */
  lockReason?: (file: FileEntry) => string | null;
  /** Extra tag rendered after the path. */
  tag?: (file: FileEntry) => React.ReactNode;
  /**
   * When choosing what to download, point out files that look like the same
   * weights in another framework's format and offer to leave them out. It goes by
   * names and sizes, so it is only ever a hint for skipping a download (which can
   * be fetched later), never a reason to delete a file that is already archived.
   */
  skipDuplicates?: boolean;
  className?: string;
}

export function defaultLockReason(file: FileEntry): string | null {
  if (file.downloading) return "downloading";
  if (file.downloaded) return "downloaded";
  return null;
}

/**
 * A filterable checklist of repo files with select all/none and a running
 * total. Locked rows (already on disk, in flight) are shown but disabled.
 * Repos that ship their weights in several formats get one toggle per format.
 */
export function FilePicker({
  files,
  selected,
  onChange,
  lockReason = defaultLockReason,
  tag,
  skipDuplicates = false,
  className,
}: FilePickerProps) {
  const [filter, setFilter] = useState("");
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files;
  }, [files, filter]);

  const selectable = visible.filter((f) => !lockReason(f));
  const selectedVisible = selectable.filter((f) => selected.has(f.path)).length;
  const allState: boolean | "indeterminate" =
    selectable.length > 0 && selectedVisible === selectable.length
      ? true
      : selectedVisible > 0
        ? "indeterminate"
        : false;

  const setAll = (on: boolean) => {
    const next = new Set(selected);
    for (const f of selectable) {
      if (on) next.add(f.path);
      else next.delete(f.path);
    }
    onChange(next);
  };

  const toggle = (path: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(path);
    else next.delete(path);
    onChange(next);
  };

  const setMany = (paths: readonly string[], on: boolean) => {
    const next = new Set(selected);
    for (const p of paths) {
      if (on) next.add(p);
      else next.delete(p);
    }
    onChange(next);
  };

  const free = useMemo(
    () => new Set(files.filter((f) => !lockReason(f)).map((f) => f.path)),
    [files, lockReason],
  );
  const formats = useMemo(
    () =>
      weightFormatSummary(files)
        .map((s) => ({ ...s, paths: s.paths.filter((p) => free.has(p)) }))
        .filter((s) => s.paths.length > 0),
    [files, free],
  );

  // Judged against what the archive will hold (what is selected or already
  // there), so a file only counts as a copy while the weights it repeats are kept.
  const repeats = useMemo(() => {
    if (!skipDuplicates) return [];
    const kept = files.filter((f) => selected.has(f.path) || lockReason(f) !== null);
    const redundant = redundantWeights(kept);
    return files.filter((f) => redundant.has(f.path) && free.has(f.path) && selected.has(f.path));
  }, [skipDuplicates, files, free, lockReason, selected]);
  const repeatBytes = repeats.reduce((n, f) => n + f.size, 0);

  return (
    <div className={cn("grid min-h-0 gap-2", className)}>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={`Filter ${files.length} files — e.g. .safetensors, q4_k_m`}
          className="pl-9"
          aria-label="Filter files"
        />
      </div>

      {formats.length > 1 ? (
        <fieldset className="flex flex-wrap items-center gap-1.5">
          <legend className="sr-only">Weight formats</legend>
          {formats.map((f) => {
            const on = f.paths.filter((p) => selected.has(p)).length;
            const all = on === f.paths.length;
            return (
              <button
                key={f.format}
                type="button"
                aria-pressed={all ? true : on > 0 ? "mixed" : false}
                title={`${all ? "Deselect" : "Select"} the ${f.paths.length} ${weightFormatLabel(f.format)} file${f.paths.length === 1 ? "" : "s"}`}
                onClick={() => setMany(f.paths, !all)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors",
                  all
                    ? "border-primary/40 bg-primary-soft text-primary-soft-foreground"
                    : on > 0
                      ? "border-dashed border-primary/40 bg-surface text-foreground"
                      : "border-border bg-surface text-muted-foreground hover:text-foreground",
                )}
              >
                {f.label}
                <span className={cn("num text-[11px]", all ? "opacity-90" : "opacity-60")}>
                  {formatBytes(f.bytes)}
                </span>
              </button>
            );
          })}
        </fieldset>
      ) : null}

      {repeats.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between">
          <p className="text-muted-foreground">
            <span className="font-medium text-foreground">
              {repeats.length} file{repeats.length === 1 ? "" : "s"}
            </span>{" "}
            {repeats.length === 1 ? "looks" : "look"} like weights you are also fetching, in another
            format (<span className="num">{formatBytes(repeatBytes)}</span>, matched by name and
            size).
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              setMany(
                repeats.map((f) => f.path),
                false,
              )
            }
          >
            Skip them
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 overflow-hidden rounded-md border border-border">
        <label className="flex items-center gap-3 border-b border-border bg-surface-2 px-3 py-2 text-xs font-medium text-muted-foreground">
          <Checkbox
            checked={allState}
            disabled={selectable.length === 0}
            onCheckedChange={(v) => setAll(v === true)}
            aria-label="Select all visible files"
          />
          <span className="flex-1">{filter ? `${visible.length} matching` : "All files"}</span>
          <span>Size</span>
        </label>
        <ul className="scrollbar-thin max-h-[min(22rem,45dvh)] overflow-y-auto">
          {visible.length === 0 ? (
            <li className="px-3 py-6 text-center text-sm text-muted-foreground">
              No files match “{filter}”.
            </li>
          ) : (
            visible.map((f) => {
              const lock = lockReason(f);
              const checked = lock ? f.downloaded || f.downloading : selected.has(f.path);
              return (
                <li key={f.path} className="border-b border-border/60 last:border-0">
                  <label
                    className={cn(
                      "flex items-center gap-3 px-3 py-1.5 text-sm transition-colors",
                      lock ? "opacity-60" : "hover:bg-muted/60",
                    )}
                  >
                    <Checkbox
                      checked={checked}
                      disabled={Boolean(lock)}
                      onCheckedChange={(v) => toggle(f.path, v === true)}
                    />
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="min-w-0 truncate font-mono text-[12.5px]" title={f.path}>
                        {f.path}
                      </span>
                      {lock === "downloaded" ? (
                        <Badge tone="success">on disk</Badge>
                      ) : lock === "downloading" ? (
                        <Badge tone="info">in flight</Badge>
                      ) : lock ? (
                        <Badge>{lock}</Badge>
                      ) : null}
                      {tag?.(f)}
                    </span>
                    <span className="num shrink-0 text-xs text-muted-foreground">
                      {formatBytes(f.size)}
                    </span>
                  </label>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}

export function selectionBytes(files: FileEntry[], selected: ReadonlySet<string>): number {
  let sum = 0;
  for (const f of files) if (selected.has(f.path)) sum += f.size;
  return sum;
}
