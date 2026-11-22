"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { ALL_OUTLETS, rememberedOutlet, rememberOutlet, selectedOutletHeader, setSelectedOutlet, subscribeOutlet } from "@/lib/outlet";
import { useMe, type MeOutlet } from "./use-me";

export interface OutletContext {
  /** Outlets this person can switch between. */
  outlets: MeOutlet[];
  /** May pick "All outlets" (consolidated view). */
  canSeeAll: boolean;
  /** The outlet in view, or null for "All outlets". */
  current: MeOutlet | null;
  /** True for the consolidated, whole-business view. */
  consolidated: boolean;
  /** More than one outlet to choose from: show the switcher and outlet labels. */
  multi: boolean;
  setOutlet: (id: string | null) => void;
  ready: boolean;
}

/** What the header selection means for this person, checked against their actual access. */
function resolve(me: { id: string; allOutlets: boolean; outlets: MeOutlet[] }, wanted: string | null): string | null {
  if (wanted && wanted !== ALL_OUTLETS && me.outlets.some((o) => o.id === wanted)) return wanted;
  if (me.allOutlets) return null;
  // Outlet staff never get "All outlets": their first outlet instead.
  return me.outlets[0]?.id ?? null;
}

export function useOutlet(): OutletContext {
  const { data: me } = useMe();
  const qc = useQueryClient();
  const selected = useSyncExternalStore(subscribeOutlet, selectedOutletHeader, () => null);

  // Restore the remembered choice once we know who this is and what they can see.
  useEffect(() => {
    if (!me) return;
    const want = selected ?? rememberedOutlet(me.id);
    const next = resolve(me, want);
    // One outlet and no wider access: no header needed, the server already narrows to it.
    const header = !me.allOutlets && me.outlets.length <= 1 ? null : next;
    if (header !== selectedOutletHeader()) {
      setSelectedOutlet(header);
      qc.resetQueries({ predicate: (q) => q.queryKey[0] !== "me" });
    }
  }, [me, selected, qc]);

  const setOutlet = useCallback(
    (id: string | null) => {
      if (!me) return;
      const next = resolve(me, id);
      rememberOutlet(me.id, next ?? ALL_OUTLETS);
      if (next === selectedOutletHeader()) return;
      setSelectedOutlet(next);
      // Every list, report and figure depends on the outlet: refetch them all.
      qc.resetQueries({ predicate: (q) => q.queryKey[0] !== "me" });
    },
    [me, qc],
  );

  const outlets = me?.outlets ?? [];
  const effective = me ? (selected ?? (!me.allOutlets && outlets.length === 1 ? outlets[0]!.id : null)) : null;
  const current = outlets.find((o) => o.id === effective) ?? null;
  return {
    outlets,
    canSeeAll: !!me?.allOutlets,
    current,
    consolidated: !current,
    multi: outlets.length > 1,
    setOutlet,
    ready: !!me,
  };
}

/** "All outlets" or the outlet's name, for labelling figures. */
export function scopeLabel(o: Pick<OutletContext, "current" | "consolidated">) {
  return o.current ? o.current.name : "All outlets";
}
