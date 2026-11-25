"use client";

import { Building2, Store } from "lucide-react";
import { useOutlet } from "@/hooks/use-outlet";
import { cn } from "@/lib/utils";

/**
 * Says whose figures these are, so consolidated numbers are never mistaken for
 * one outlet's (or the other way round). Nothing when there's only one outlet.
 */
export function ScopeNote({ className }: { className?: string }) {
  const { multi, current, canSeeAll } = useOutlet();
  // Outlet staff always see which outlet the figures are for; others only once there are several outlets.
  if (!multi && (canSeeAll || !current)) return null;
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground", className)}>
      {current ? <Store className="size-3.5" /> : <Building2 className="size-3.5" />}
      {current ? `${current.name} only` : "All outlets · consolidated"}
    </span>
  );
}
