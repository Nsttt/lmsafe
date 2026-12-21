/**
 * Memory (VRAM) estimates on the model page: a side panel with the model's
 * figure and one row per GGUF quant, and a tag for GGUF file rows. The figures
 * come from the server (packages/shared/src/memory.ts); this only presents
 * them, marking what fits the GPU memory set in Settings.
 */
import {
  formatBytes,
  formatTokens,
  type GgufVariant,
  ggufVariantsByPath,
  type MemoryEstimate,
  type MemoryFigure,
  type MemoryFit,
  memoryFit,
  OVERHEAD_RATIO,
} from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, Info, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Tooltip } from "@/components/ui/misc.tsx";
import { settingsQuery } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";

/** GPU memory set in Settings, or null. */
export function useVram(): number | null {
  return useQuery(settingsQuery).data?.vramBytes ?? null;
}

const approx = (n: number) => `≈ ${formatBytes(n)}`;

/** The figure to show: the full total, or weights + overhead when the KV cache is unknown. */
const shown = (f: MemoryFigure) => f.totalBytes ?? f.weightsBytes + f.overheadBytes;

function FitMark({ fit, vram, compact }: { fit: MemoryFit; vram: number; compact?: boolean }) {
  const gb = formatBytes(vram);
  if (fit === "fits") {
    return (
      <Badge tone="outline" title={`Fits in ${gb}`}>
        <Check />
        {compact ? null : "fits"}
      </Badge>
    );
  }
  if (fit === "exceeds") {
    return (
      <Badge tone="warning" title={`Needs more than ${gb}`}>
        <TriangleAlert />
        {compact ? null : `over ${gb}`}
      </Badge>
    );
  }
  return (
    <Badge tone="outline" title={`Weights fit in ${gb}; the KV cache is unknown`}>
      ?{compact ? null : " KV unknown"}
    </Badge>
  );
}

function Assumptions({ memory }: { memory: MemoryEstimate }) {
  const arch = memory.architecture;
  return (
    <div className="grid gap-1.5 py-0.5 leading-snug">
      <p>Estimated memory to run the model, not a measurement.</p>
      <p>
        Weights: parameters × bytes per dtype from the Hub’s safetensors metadata, else the weight
        file sizes. GGUF: the file size.
      </p>
      <p>
        KV cache: fp16 for one sequence of {formatTokens(memory.contextTokens)} tokens, assuming
        full attention on every layer (sliding-window and hybrid models need less).{" "}
        {arch
          ? arch.source === "base-model"
            ? `Layer counts from the base model ${arch.repoId}.`
            : "Layer counts from config.json."
          : "Unknown here: no usable config.json, or a layout this formula can't size (encoder-decoder, latent attention)."}
      </p>
      <p>Overhead: {OVERHEAD_RATIO * 100}% of weights for activations and buffers.</p>
    </div>
  );
}

/** A label/value line in the breakdown. */
function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="num truncate text-right">{children}</dd>
    </div>
  );
}

const GGUF_ROWS = 8;

/** Body of the model page's Memory side section. */
export function MemoryPanel({ memory }: { memory: MemoryEstimate }) {
  const vram = useVram();
  const [allQuants, setAllQuants] = useState(false);
  const { model, gguf } = memory;
  const quants = gguf.filter((v) => !v.projector);
  const projectors = gguf.filter((v) => v.projector);
  const rows = allQuants ? quants : quants.slice(0, GGUF_ROWS);
  const ctx = formatTokens(memory.contextTokens);

  return (
    <>
      {model ? (
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="num text-[15px] font-medium">
              {approx(shown(model))}
              {model.kvCacheBytes == null ? (
                <span className="text-xs font-normal text-muted-foreground"> + KV cache</span>
              ) : null}
            </span>
            {vram ? <FitMark fit={memoryFit(model, vram)} vram={vram} /> : null}
          </div>
          <dl className="grid gap-0.5">
            <Line label={model.dtypes.length > 0 ? `Weights · ${model.dtypes[0]}` : "Weights"}>
              {formatBytes(model.weightsBytes)}
            </Line>
            <Line label={`KV cache · ${ctx} ctx`}>
              {model.kvCacheBytes == null ? (
                <span className="text-muted-foreground">unknown</span>
              ) : (
                formatBytes(model.kvCacheBytes)
              )}
            </Line>
            <Line label="Overhead">{formatBytes(model.overheadBytes)}</Line>
          </dl>
        </div>
      ) : quants.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Unknown: the Hub has no parameter metadata or weight files for this model.
        </p>
      ) : null}

      {quants.length > 0 ? (
        <div className={cn("grid gap-1", model && "border-t border-border pt-2")}>
          <p className="text-[11px] text-muted-foreground">
            GGUF quants · <span className="num">{ctx}</span> ctx
            {memory.architecture ? "" : ", KV cache unknown"}
          </p>
          <ul className="grid gap-0.5">
            {rows.map((v) => (
              <QuantRow key={v.key} variant={v} vram={vram} />
            ))}
          </ul>
          {quants.length > GGUF_ROWS ? (
            <button
              type="button"
              className="w-fit text-xs text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground"
              onClick={() => setAllQuants(!allQuants)}
            >
              {allQuants ? "Show fewer" : `Show all ${quants.length}`}
            </button>
          ) : null}
          {projectors.length > 0 ? (
            <p className="text-[11px] text-muted-foreground">
              Vision projector{" "}
              <span className="num">{projectors.map((p) => formatBytes(p.bytes)).join(", ")}</span>{" "}
              loads on top.
            </p>
          ) : null}
        </div>
      ) : null}

      <p className="text-[11px] text-muted-foreground">
        {vram ? (
          <>
            Checked against <span className="num">{formatBytes(vram)}</span> ·{" "}
          </>
        ) : null}
        <Link
          to="/settings"
          className="underline decoration-border underline-offset-2 hover:text-foreground"
        >
          {vram ? "change" : "Set your GPU memory to see what fits"}
        </Link>
      </p>
    </>
  );
}

/** The (i) beside the Memory heading: what the estimate assumes. */
export function MemoryInfo({ memory }: { memory: MemoryEstimate }) {
  return (
    <Tooltip content={<Assumptions memory={memory} />} side="left">
      <button
        type="button"
        className="ml-auto rounded-sm text-muted-foreground normal-case hover:text-foreground"
        aria-label="How the memory estimate is worked out"
      >
        <Info className="size-3.5" />
      </button>
    </Tooltip>
  );
}

function QuantRow({ variant: v, vram }: { variant: GgufVariant; vram: number | null }) {
  return (
    <li className="flex items-center gap-2 text-xs">
      <span className="num min-w-0 flex-1 truncate" title={v.key}>
        {v.quant ?? v.key.split("/").pop()}
        {v.parts ? <span className="text-muted-foreground"> · {v.parts} parts</span> : null}
      </span>
      {v.estimate ? (
        <>
          <span className="num shrink-0">{approx(shown(v.estimate))}</span>
          {vram ? <FitMark fit={memoryFit(v.estimate, vram)} vram={vram} compact /> : null}
        </>
      ) : (
        <span
          className="shrink-0 text-muted-foreground"
          title="Some parts of this split file are missing"
        >
          incomplete
        </span>
      )}
    </li>
  );
}

/** A tagger for file rows: the quant label and estimate on each .gguf file. */
export function useGgufTagger(
  memory: MemoryEstimate | null | undefined,
): ((path: string) => ReactNode) | undefined {
  const vram = useVram();
  if (!memory) {
    return undefined;
  }
  const byPath = ggufVariantsByPath(memory);
  if (byPath.size === 0) {
    return undefined;
  }
  const ctx = formatTokens(memory.contextTokens);
  return (path) => {
    const v = byPath.get(path);
    if (!v) {
      return null;
    }
    if (v.projector) {
      return <Badge tone="outline">projector</Badge>;
    }
    const part = v.parts ? v.paths.indexOf(path) + 1 : 0;
    const est = v.estimate;
    return (
      <>
        {v.quant || part ? (
          <Badge tone="outline" className="num">
            {v.quant}
            {part ? ` ${part}/${v.parts}` : ""}
          </Badge>
        ) : null}
        {est ? (
          <Tooltip
            content={`${approx(shown(est))} to run${v.parts ? ` (all ${v.parts} parts)` : ""} with ${ctx} context${est.kvCacheBytes == null ? ", plus a KV cache of unknown size" : ""}. An estimate.`}
          >
            <span className="num shrink-0 text-[11px] text-muted-foreground">
              {approx(shown(est))}
            </span>
          </Tooltip>
        ) : null}
        {est && vram ? <FitMark fit={memoryFit(est, vram)} vram={vram} compact /> : null}
      </>
    );
  };
}
