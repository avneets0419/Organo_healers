"use client";

import { Store } from "lucide-react";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useOutlet } from "@/hooks/use-outlet";
import { selectedOutletHeader } from "@/lib/outlet";
import { cn } from "@/lib/utils";

/**
 * Where a new record belongs. With one outlet in view it's that outlet (shown,
 * not editable); in "All outlets" with several outlets the person picks one.
 * With a single outlet in the business nothing is shown.
 */
export function OutletField({
  value,
  onChange,
  className,
  size = "sm",
  label,
  invalid,
}: {
  value: string | null;
  onChange: (id: string) => void;
  className?: string;
  size?: "sm" | "default";
  label?: string;
  invalid?: boolean;
}) {
  const { current, outlets, multi } = useOutlet();
  if (!multi) return null;
  if (current)
    return (
      <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
        <Store className="size-3.5" />
        {label ? `${label}: ` : "At "}
        <span className="font-medium text-foreground">{current.name}</span>
      </span>
    );
  return (
    <Select value={value ?? ""} onValueChange={(v) => v && onChange(v as string)}>
      <SelectTrigger size={size} className={cn("w-44", className)} aria-label={label ?? "Outlet"} aria-invalid={invalid || undefined}>
        <Store className="size-4 shrink-0 text-muted-foreground" />
        <SelectValue>{(v: string) => outlets.find((o) => o.id === v)?.name ?? "Choose outlet"}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {outlets.map((o) => (
          <SelectItem key={o.id} value={o.id}>
            {o.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** The outlet a new record goes to: the one in view, else the one picked in the form. */
export const writeOutlet = (picked: string | null | undefined) => selectedOutletHeader() ?? picked ?? null;

/** True when the person must pick an outlet before saving. */
export function useNeedsOutletChoice() {
  const { current, multi } = useOutlet();
  return multi && !current;
}
