import { formatParams, type HubModelDetail, taskLabel } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { GitFork, Lock, MemoryStick, Scale } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { taskIcon } from "@/features/discover/facets.tsx";
import { MemoryInfo, MemoryPanel, useGgufTagger } from "@/features/models/memory.tsx";
import { RepoView, SideSection } from "@/features/repo/repo-view.tsx";
import { hubModelQuery } from "@/lib/queries.ts";
import { repoParams } from "@/lib/repo-links.ts";

export const Route = createFileRoute("/_app/models/$owner/$name")({
  component: ModelPage,
});

function ModelPage() {
  const { owner, name } = Route.useParams();
  const repoId = `${owner}/${name}`;
  const detail = useQuery(hubModelQuery(repoId));
  const fileTag = useGgufTagger(detail.data?.memory);
  return (
    <RepoView
      repoId={repoId}
      detail={detail}
      badges={ModelBadges}
      side={ModelSide}
      fileTag={fileTag}
    />
  );
}

function ModelBadges(d: HubModelDetail) {
  const TaskIcon = taskIcon(d.pipelineTag);
  const params = formatParams(d.parameters);
  return (
    <>
      {d.pipelineTag ? (
        <Badge>
          <TaskIcon />
          {taskLabel(d.pipelineTag)}
        </Badge>
      ) : null}
      {d.libraryName ? <Badge tone="outline">{d.libraryName}</Badge> : null}
      {params ? (
        <Badge tone="outline" className="num">
          {params} params
        </Badge>
      ) : null}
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

function ModelSide(d: HubModelDetail) {
  const tags = d.tags.filter((t) => !t.includes(":") && t !== d.pipelineTag && t !== d.libraryName);
  return (
    <>
      <SideSection
        title="Memory"
        icon={<MemoryStick className="size-3.5" />}
        action={<MemoryInfo memory={d.memory} />}
      >
        <MemoryPanel memory={d.memory} />
      </SideSection>
      {d.baseModels.length > 0 ? (
        <SideSection
          title={`Base model${d.baseModels.length === 1 ? "" : "s"}`}
          icon={<GitFork className="size-3.5" />}
        >
          <ul className="grid gap-1">
            {d.baseModels.map((b) => {
              const p = repoParams(b);
              return (
                <li key={b} className="min-w-0">
                  {p.name ? (
                    <Link
                      to="/models/$owner/$name"
                      params={p}
                      className="block truncate font-mono text-[13px] text-primary hover:underline"
                    >
                      {b}
                    </Link>
                  ) : (
                    <span className="block truncate font-mono text-[13px]">{b}</span>
                  )}
                </li>
              );
            })}
          </ul>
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
