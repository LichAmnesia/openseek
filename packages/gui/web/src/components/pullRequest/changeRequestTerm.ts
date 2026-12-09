// Adapted from pingdotgg/t3code apps/web/src/components/pullRequest/changeRequestTerm.ts@962ed9cb (MIT). See NOTICE.
import type { ChangeRequestTerminology } from "@openseek-gui/client-runtime/source-control-clients";

/** Selects the noun in translated sentences, so each language writes the whole sentence per host term. */
export type ChangeRequestTermKind = "mr" | "cr" | "pr";

export function changeRequestTermKind(
  terminology: Pick<ChangeRequestTerminology, "singular">,
): ChangeRequestTermKind {
  if (terminology.singular === "merge request") return "mr";
  if (terminology.singular === "change request") return "cr";
  return "pr";
}
