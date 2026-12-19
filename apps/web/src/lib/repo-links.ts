/**
 * Where a repo lives in the app. Repo ids are "owner/name" for models and
 * "datasets/owner/name" for datasets; the pages take owner and name as params.
 */
import { bareRepoId, repoType } from "@hf-cloner/shared";
import { linkOptions } from "@tanstack/react-router";

/** Owner and name of a repo id, without the dataset prefix. */
export function repoParams(repoId: string): { owner: string; name: string } {
  const bare = bareRepoId(repoId);
  const i = bare.indexOf("/");
  return i < 0 ? { owner: bare, name: "" } : { owner: bare.slice(0, i), name: bare.slice(i + 1) };
}

/** Link options for a repo's page: the model page or the dataset page. */
export function repoPage(repoId: string) {
  const params = repoParams(repoId);
  return repoType(repoId) === "dataset"
    ? linkOptions({ to: "/datasets/$owner/$name", params })
    : linkOptions({ to: "/models/$owner/$name", params });
}

/** "Model" or "Dataset", for labels that name the kind. */
export const repoNoun = (repoId: string) => (repoType(repoId) === "dataset" ? "Dataset" : "Model");
