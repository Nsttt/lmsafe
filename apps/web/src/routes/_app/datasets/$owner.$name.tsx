import { type HubDatasetDetail, toRepoId } from "@hf-cloner/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Lock, Scale } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import {
  formatLabel,
  modalityIcon,
  modalityLabel,
  sizeCategoryLabel,
  taskLabel,
} from "@/features/discover/facets.tsx";
import { RepoView, SideSection } from "@/features/repo/repo-view.tsx";
import { hubDatasetQuery } from "@/lib/queries.ts";

export const Route = createFileRoute("/_app/datasets/$owner/$name")({
  component: DatasetPage,
});

function DatasetPage() {
  const { owner, name } = Route.useParams();
  const repoId = toRepoId("dataset", `${owner}/${name}`);
  const detail = useQuery(hubDatasetQuery(repoId));
  return <RepoView repoId={repoId} detail={detail} badges={DatasetBadges} side={DatasetSide} />;
}

function DatasetBadges(d: HubDatasetDetail) {
  return (
    <>
      {d.modalities.map((m) => {
        const Icon = modalityIcon(m);
        return (
          <Badge key={m}>
            <Icon />
            {modalityLabel(m)}
          </Badge>
        );
      })}
      {d.tasks.slice(0, 3).map((t) => (
        <Badge key={t} tone="outline">
          {taskLabel(t)}
        </Badge>
      ))}
      {d.sizeCategory ? <Badge tone="outline">{sizeCategoryLabel(d.sizeCategory)}</Badge> : null}
      {d.license ? (
        <Badge tone="outline">
          <Scale />
          {d.license}
        </Badge>
      ) : null}
      {d.gated ? (
        <Badge tone="warning">
          <Lock /> gated
        </Badge>
      ) : null}
    </>
  );
}

function DatasetSide(d: HubDatasetDetail) {
  const rows: [string, string][] = [];
  if (d.prettyName) rows.push(["Name", d.prettyName]);
  if (d.sizeCategory) rows.push(["Rows", sizeCategoryLabel(d.sizeCategory)]);
  if (d.formats.length) rows.push(["Format", d.formats.map(formatLabel).join(", ")]);
  if (d.tasks.length) rows.push(["Tasks", d.tasks.map(taskLabel).join(", ")]);
  const tags = d.tags.filter((t) => !t.includes(":"));
  return (
    <>
      {rows.length > 0 ? (
        <SideSection title="Details">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]">
            {rows.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted-foreground">{k}</dt>
                <dd className="[overflow-wrap:anywhere]">{v}</dd>
              </div>
            ))}
          </dl>
        </SideSection>
      ) : null}
      {tags.length > 0 ? (
        <SideSection title="Tags">
          <div className="flex flex-wrap gap-1">
            {tags.slice(0, 30).map((t) => (
              <Badge key={t} tone="outline">
                {t}
              </Badge>
            ))}
          </div>
        </SideSection>
      ) : null}
    </>
  );
}
