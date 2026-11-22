"use client";

import { Building2, Check, ChevronsUpDown, Store } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { useOutlet } from "@/hooks/use-outlet";
import { cn } from "@/lib/utils";

/**
 * Header outlet picker. Owners and admins can choose "All outlets" (the whole
 * business, consolidated) or one outlet; outlet staff only see their own outlets.
 * Hidden when there's only one outlet to work in.
 */
export function OutletSwitcher() {
  const { outlets, canSeeAll, current, multi, setOutlet, ready } = useOutlet();
  if (!ready || !multi) return null;
  const label = current ? current.name : "All outlets";
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button variant="outline" size="sm" className="max-w-[11rem] gap-1.5 sm:max-w-[15rem]" aria-label={`Outlet: ${label}. Change outlet`} />
        }
      >
        {current ? <Store className="size-4 shrink-0" /> : <Building2 className="size-4 shrink-0" />}
        <span className="min-w-0 truncate">{label}</span>
        <ChevronsUpDown className="size-3.5 shrink-0 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="start" className="w-64">
        {canSeeAll && (
          <>
            <MenuItem onClick={() => setOutlet(null)}>
              <Building2 />
              <span className="flex-1">
                All outlets
                <span className="block text-xs text-muted-foreground">Whole business, consolidated</span>
              </span>
              <Check className={cn("size-4", current ? "invisible" : "")} />
            </MenuItem>
            <MenuSeparator />
          </>
        )}
        <MenuGroup>
          <MenuGroupLabel>{canSeeAll ? "One outlet" : "Your outlets"}</MenuGroupLabel>
          {outlets.map((o) => (
            <MenuItem key={o.id} onClick={() => setOutlet(o.id)}>
              <Store />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{o.name}</span>
                <span className="block text-xs text-muted-foreground tabular">
                  {o.code}
                  {o.city ? ` · ${o.city}` : ""}
                  {o.role === "MANAGER" ? " · you manage" : ""}
                </span>
              </span>
              <Check className={cn("size-4", current?.id === o.id ? "" : "invisible")} />
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
