// Adapted from pingdotgg/t3code packages/source-control-definitions/src/registry.ts@962ed9cb (MIT). See NOTICE.
import * as AzureDevOps from "@openseek-gui/source-control-azure-devops/shared/definition";
import * as Bitbucket from "@openseek-gui/source-control-bitbucket/shared/definition";
import { makeSourceControlDefinitionRegistry } from "@openseek-gui/source-control-core/shared/definition";
import * as CursorOrigin from "@openseek-gui/source-control-cursor-origin/shared/definition";
import * as Forgejo from "@openseek-gui/source-control-forgejo/shared/definition";
import * as GitCafe from "@openseek-gui/source-control-gitcafe/shared/definition";
import * as GitHub from "@openseek-gui/source-control-github/shared/definition";
import * as GitLab from "@openseek-gui/source-control-gitlab/shared/definition";
import * as TanStackSource from "@openseek-gui/source-control-tanstack-source/shared/definition";

export { canonicalizePullRequestUrl as canonicalizeGitCafePullRequestUrl } from "@openseek-gui/source-control-gitcafe/shared/definition";

/**
 * GitHub comes first as the client default for unknown hosts. GitCafe, TanStack Source and Origin
 * claim URLs first: GitHub and Forgejo accept the same routes on any hostname. GitLab's `/-/` routes
 * claim before GitHub's, which a nested project path can also match. TanStack Source is a
 * private beta: every reader knows its URLs, and only a server with its flag on offers the forge.
 */
export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry(
  [
    GitHub.definition,
    CursorOrigin.definition,
    GitLab.definition,
    GitCafe.definition,
    TanStackSource.definition,
    Forgejo.definition,
    Bitbucket.definition,
    AzureDevOps.definition,
  ],
  {
    claimChangeRequestUrlsFirst: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      AzureDevOps.definition.kind,
      GitLab.definition.kind,
    ],
    recognizeRemotesIn: [
      GitCafe.definition.kind,
      TanStackSource.definition.kind,
      CursorOrigin.definition.kind,
      Forgejo.definition.kind,
      GitHub.definition.kind,
      GitLab.definition.kind,
      AzureDevOps.definition.kind,
      Bitbucket.definition.kind,
    ],
  },
);
