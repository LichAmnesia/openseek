// Adapted from pingdotgg/t3code apps/web/src/state/environmentAtomList.ts@962ed9cb (MIT). See NOTICE.
import type { EnvironmentId } from "@openseek-gui/contracts";
import { Atom } from "effect/reactivity";

export const environmentIdsKey = (environmentIds: ReadonlyArray<EnvironmentId>) =>
  environmentIds.join("\n");

/** Key by environment ids so equal input lists reuse the atom and snapshot. */
export function environmentAtomList<A>(
  label: string,
  atom: (environmentId: EnvironmentId) => Atom.Atom<A>,
) {
  return Atom.family((key: string) =>
    Atom.make((get) =>
      key === "" ? [] : (key.split("\n") as EnvironmentId[]).map((id) => get(atom(id))),
    ).pipe(Atom.withLabel(`${label}:${key}`)),
  );
}
