import {
  type Bandwidth,
  type BandwidthLimit,
  type BandwidthSchedule,
  MAX_BANDWIDTH_LIMIT,
  MAX_BANDWIDTH_WINDOWS,
  MIN_BANDWIDTH_LIMIT,
} from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Gauge, Plus, Trash } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/page.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.tsx";
import { Input, Label } from "@/components/ui/input.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { bandwidthQuery, qk } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";
import { DAY_LONG, DAY_ORDER, DAY_SHORT, describeEffective, describeWindow } from "./describe.ts";

// Draft state: limits stay as typed until saved, so half-entered numbers are fine.

type Mode = "unlimited" | "limit" | "paused";
type Unit = "KB" | "MB";
const UNIT_BYTES: Record<Unit, number> = { KB: 1024, MB: 1024 * 1024 };

interface DraftLimit {
  mode: Mode;
  amount: string;
  unit: Unit;
}
interface DraftWindow {
  key: number;
  days: Array<number>;
  start: string;
  end: string;
  limit: DraftLimit;
}
interface Draft {
  defaultLimit: DraftLimit;
  windows: Array<DraftWindow>;
}

let nextKey = 1;

function toDraftLimit(limit: BandwidthLimit): DraftLimit {
  if (limit === "unlimited" || limit === "paused") {
    return { mode: limit, amount: "", unit: "MB" };
  }
  // Power-of-two units divide exactly, so an untouched value saves back unchanged.
  const unit: Unit = limit >= UNIT_BYTES.MB ? "MB" : "KB";
  return { mode: "limit", amount: String(limit / UNIT_BYTES[unit]), unit };
}

function toDraft(s: BandwidthSchedule): Draft {
  return {
    defaultLimit: toDraftLimit(s.defaultLimit),
    windows: s.windows.map((w) => ({
      key: nextKey++,
      days: [...w.days],
      start: w.start,
      end: w.end,
      limit: toDraftLimit(w.limit),
    })),
  };
}

function fromDraftLimit(d: DraftLimit): { limit: BandwidthLimit } | { error: string } {
  if (d.mode !== "limit") {
    return { limit: d.mode };
  }
  const n = Number(d.amount.replace(",", "."));
  if (!d.amount.trim() || !Number.isFinite(n) || n <= 0) {
    return { error: "Enter a speed for each limit." };
  }
  const bytes = Math.round(n * UNIT_BYTES[d.unit]);
  if (bytes < MIN_BANDWIDTH_LIMIT) {
    return { error: "The slowest limit is 1 KB/s." };
  }
  if (bytes > MAX_BANDWIDTH_LIMIT) {
    return { error: "That limit is too large; choose Unlimited instead." };
  }
  return { limit: bytes };
}

const byNumber = (a: number, b: number) => a - b;

/** The schedule to save, or the first problem with the draft. */
function fromDraft(d: Draft): { schedule: BandwidthSchedule } | { error: string } {
  const defaultLimit = fromDraftLimit(d.defaultLimit);
  if ("error" in defaultLimit) {
    return defaultLimit;
  }
  const windows: BandwidthSchedule["windows"] = [];
  for (const w of d.windows) {
    if (w.days.length === 0) {
      return { error: "Pick at least one day for each window." };
    }
    if (!w.start || !w.end) {
      return { error: "Set a start and end time for each window." };
    }
    const limit = fromDraftLimit(w.limit);
    if ("error" in limit) {
      return limit;
    }
    windows.push({ days: [...w.days].sort(byNumber), start: w.start, end: w.end, ...limit });
  }
  return { schedule: { defaultLimit: defaultLimit.limit, windows } };
}

const serialize = (d: Draft) => {
  const r = fromDraft(d);
  return "schedule" in r ? JSON.stringify(r.schedule) : `invalid:${r.error}`;
};
const serializeSchedule = (s: BandwidthSchedule) =>
  JSON.stringify({
    defaultLimit: s.defaultLimit,
    windows: s.windows.map((w) => ({
      days: [...w.days].sort(byNumber),
      start: w.start,
      end: w.end,
      limit: w.limit,
    })),
  });

/** Re-render every `ms`, for a clock that stays current. */
function useNow(ms: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function LimitPicker({
  value,
  onChange,
  label,
}: {
  value: DraftLimit;
  onChange: (next: DraftLimit) => void;
  label: string;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        value={value.mode}
        onValueChange={(mode) => onChange({ ...value, mode: mode as Mode })}
      >
        <SelectTrigger className="w-32" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="unlimited">Unlimited</SelectItem>
          <SelectItem value="limit">Limit to</SelectItem>
          <SelectItem value="paused">Paused</SelectItem>
        </SelectContent>
      </Select>
      {value.mode === "limit" ? (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            aria-label={`${label}: speed`}
            placeholder="10"
            value={value.amount}
            onChange={(e) => onChange({ ...value, amount: e.target.value })}
            className="num w-24"
          />
          <Select
            value={value.unit}
            onValueChange={(unit) => onChange({ ...value, unit: unit as Unit })}
          >
            <SelectTrigger className="w-24" aria-label={`${label}: unit`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="KB">KB/s</SelectItem>
              <SelectItem value="MB">MB/s</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </div>
  );
}

function DayToggles({
  days,
  onChange,
}: {
  days: Array<number>;
  onChange: (days: Array<number>) => void;
}) {
  return (
    <fieldset className="flex flex-wrap gap-1">
      <legend className="sr-only">Days</legend>
      {DAY_ORDER.map((d) => {
        const on = days.includes(d);
        return (
          <button
            key={d}
            type="button"
            aria-pressed={on}
            aria-label={DAY_LONG[d]}
            onClick={() => onChange(on ? days.filter((x) => x !== d) : [...days, d])}
            className={cn(
              "h-8 min-w-11 rounded-md border px-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              on
                ? "border-transparent bg-primary-soft text-primary-soft-foreground"
                : "border-border bg-surface text-muted-foreground hover:bg-muted",
            )}
          >
            {DAY_SHORT[d]}
          </button>
        );
      })}
    </fieldset>
  );
}

function WindowRow({
  window: w,
  index,
  active,
  onChange,
  onRemove,
}: {
  window: DraftWindow;
  index: number;
  active: boolean;
  onChange: (next: DraftWindow) => void;
  onRemove: () => void;
}) {
  const startId = useId();
  const endId = useId();
  return (
    <li
      className={cn(
        "grid gap-3 rounded-md border p-3",
        active ? "border-primary/40 bg-primary-soft/30" : "border-border",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <DayToggles days={w.days} onChange={(days) => onChange({ ...w, days })} />
        <div className="flex items-center gap-2">
          {active ? <Badge tone="accent">In force</Badge> : null}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove window ${index + 1}`}
            onClick={onRemove}
          >
            <Trash />
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid gap-1">
          <Label htmlFor={startId} className="text-xs text-muted-foreground">
            From
          </Label>
          <Input
            id={startId}
            type="time"
            value={w.start}
            onChange={(e) => onChange({ ...w, start: e.target.value })}
            className="num w-28"
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor={endId} className="text-xs text-muted-foreground">
            Until
          </Label>
          <Input
            id={endId}
            type="time"
            value={w.end}
            onChange={(e) => onChange({ ...w, end: e.target.value })}
            className="num w-28"
          />
        </div>
        <LimitPicker
          label={`Window ${index + 1} limit`}
          value={w.limit}
          onChange={(limit) => onChange({ ...w, limit })}
        />
      </div>
      {w.end && w.start && w.end <= w.start ? (
        <p className="text-xs text-muted-foreground">
          {w.end === w.start ? "Lasts 24 hours." : "Runs past midnight into the next day."}
        </p>
      ) : null}
    </li>
  );
}

function ScheduleEditor({ data }: { data: Bandwidth }) {
  const queryClient = useQueryClient();
  const now = useNow(30_000);
  const serverKey = serializeSchedule(data.schedule);
  const [base, setBase] = useState(serverKey);
  const [draft, setDraft] = useState(() => toDraft(data.schedule));
  const [busy, setBusy] = useState(false);

  // The schedule changed on the server (another tab, an agent): follow it unless mid-edit.
  if (serverKey !== base) {
    setBase(serverKey);
    if (serialize(draft) === base) {
      setDraft(toDraft(data.schedule));
    }
  }

  const result = fromDraft(draft);
  const dirty = serialize(draft) !== base;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);

  const save = async (schedule: BandwidthSchedule | null) => {
    setBusy(true);
    try {
      const updated = await api.bandwidth.set(schedule);
      queryClient.setQueryData(qk.bandwidth, updated);
      if (schedule === null) {
        setDraft(toDraft(updated.schedule));
      }
      toast.success(schedule === null ? "Saved schedule removed" : "Bandwidth schedule saved", {
        description: `${describeEffective(updated)}. Running downloads use it now.`,
      });
    } catch (error) {
      toast.error("Couldn't save the schedule", { description: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const updateWindow = (key: number, next: DraftWindow) =>
    setDraft((d) => ({ ...d, windows: d.windows.map((w) => (w.key === key ? next : w)) }));

  const addWindow = () =>
    setDraft((d) => ({
      ...d,
      windows: [
        ...d.windows,
        {
          key: nextKey++,
          days: [1, 2, 3, 4, 5],
          start: "09:00",
          end: "18:00",
          limit: { mode: "limit", amount: "5", unit: "MB" },
        },
      ],
    }));

  const activeWindow = dirty ? null : data.effective.window;

  return (
    <CardContent className="grid gap-5">
      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 rounded-md p-3 text-sm",
          data.effective.limit === "paused"
            ? "bg-warning-soft text-warning-soft-foreground"
            : "bg-surface-2",
        )}
        aria-live="polite"
      >
        <span className="font-medium">{describeEffective(data, now)}</span>
        {data.effective.window !== null && data.schedule.windows[data.effective.window] ? (
          <span className="text-xs opacity-80">
            {describeWindow(data.schedule.windows[data.effective.window]!)}
          </span>
        ) : null}
      </div>

      <div className="grid gap-2">
        <h3 className="text-sm font-medium">Default</h3>
        <p className="text-xs text-muted-foreground">Applies whenever no window does.</p>
        <LimitPicker
          label="Default limit"
          value={draft.defaultLimit}
          onChange={(defaultLimit) => setDraft((d) => ({ ...d, defaultLimit }))}
        />
      </div>

      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium">Weekly windows</h3>
          <Button
            variant="secondary"
            size="sm"
            onClick={addWindow}
            disabled={draft.windows.length >= MAX_BANDWIDTH_WINDOWS}
          >
            <Plus />
            Add window
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Times are in the server’s time zone, <span className="num">
            {data.timeZone}
          </span> (now{" "}
          <span className="num">{clock}</span>
          ). An end at or before the start runs past midnight. Where windows overlap, the lowest
          limit applies.
        </p>
        {draft.windows.length > 0 ? (
          <ol className="grid gap-2">
            {draft.windows.map((w, i) => (
              <WindowRow
                key={w.key}
                window={w}
                index={i}
                active={activeWindow === i}
                onChange={(next) => updateWindow(w.key, next)}
                onRemove={() =>
                  setDraft((d) => ({ ...d, windows: d.windows.filter((x) => x.key !== w.key) }))
                }
              />
            ))}
          </ol>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          loading={busy}
          disabled={!dirty || "error" in result}
          onClick={() => "schedule" in result && void save(result.schedule)}
        >
          Save schedule
        </Button>
        {dirty ? (
          <Button variant="ghost" onClick={() => setDraft(toDraft(data.schedule))} disabled={busy}>
            Discard changes
          </Button>
        ) : null}
        {data.source === "ui" && !dirty ? (
          <Button variant="ghost" onClick={() => void save(null)} disabled={busy}>
            Remove saved schedule
          </Button>
        ) : null}
        {dirty && "error" in result ? (
          <p className="text-xs text-danger" role="alert">
            {result.error}
          </p>
        ) : null}
      </div>
    </CardContent>
  );
}

const SOURCE_COPY: Record<Bandwidth["source"], string> = {
  ui: "Set here",
  env: "From LMSAFE_BANDWIDTH_LIMIT",
  none: "No limit",
};

/** Settings → Bandwidth: one cap shared by every download, with weekly windows. */
export function BandwidthCard() {
  const q = useQuery(bandwidthQuery);
  return (
    <Card id="bandwidth" className="scroll-mt-20">
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <Gauge className="size-4 text-muted-foreground" />
            Bandwidth
          </CardTitle>
          <CardDescription>
            One download speed cap shared by every running download, across all their connections.
            Changes apply to downloads already in progress; moves between stores are never
            throttled.
          </CardDescription>
        </div>
        {q.data ? (
          <Badge tone={q.data.source === "none" ? "neutral" : "success"}>
            {SOURCE_COPY[q.data.source]}
          </Badge>
        ) : null}
      </CardHeader>
      {q.isPending ? (
        <CardContent>
          <Skeleton className="h-40" />
        </CardContent>
      ) : q.isError ? (
        <CardContent>
          <ErrorState error={errorMessage(q.error)} onRetry={() => q.refetch()} />
        </CardContent>
      ) : (
        <ScheduleEditor data={q.data} />
      )}
    </Card>
  );
}
