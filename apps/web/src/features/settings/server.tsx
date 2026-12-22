import type { Settings } from "@lmsafe/shared";
import { Stat } from "@/components/bits.tsx";
import { FilesystemInfo } from "@/components/filesystem.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { SettingsCard } from "./settings-card.tsx";

export function EngineCard({ settings }: { settings: Settings }) {
  const e = settings.engine;
  return (
    <SettingsCard
      title="Engine"
      description={"Set with environment variables on the server."}
      badge={
        <Badge tone="outline" className="num">
          v{settings.version}
        </Badge>
      }
    >
      <div>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Stat label="Parallel transfers">
            <span className="num">{e.maxActive}</span>
          </Stat>
          <Stat label="Parallel verifications">
            <span className="num">{e.maxVerify}</span>
          </Stat>
          <Stat label="Connections per transfer">
            <span className="num">{e.connections}</span>
          </Stat>
          <Stat label="Update checks">
            <span className="num">
              {e.updateCheckHours > 0 ? `every ${e.updateCheckHours}h` : "disabled"}
            </span>
          </Stat>
          <Stat label="Hub endpoint" className="col-span-2">
            <span className="num text-[13px]">{e.hfEndpoint}</span>
          </Stat>
        </dl>
      </div>
    </SettingsCard>
  );
}

export function DatabaseCard({ settings }: { settings: Settings }) {
  const d = settings.database;
  return (
    <SettingsCard
      title="Database"
      description={
        "Jobs, stores, sessions and tokens. Archives describe themselves in the .lmsafe.json beside each one, so a store rescan can rebuild the catalog."
      }
    >
      <div className="grid gap-4">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Stat label="Path" className="col-span-2 sm:col-span-3">
            <span className="num text-[13px] whitespace-normal [overflow-wrap:anywhere]">
              {d.path}
            </span>
          </Stat>
          <Stat label="Journal">
            {d.journal === "wal" ? "Write-ahead log" : "Rollback journal"}
          </Stat>
          <Stat label="Locking">
            {d.exclusive ? "Exclusive to this server" : "Shared (local disk)"}
          </Stat>
        </dl>
        <FilesystemInfo fs={d.filesystem} />
      </div>
    </SettingsCard>
  );
}
