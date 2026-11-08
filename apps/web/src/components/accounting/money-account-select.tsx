"use client";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useMoneyAccounts } from "@/lib/books";
import { fmtBalance } from "@/lib/accounting";

/** Pick the bank or cash account money moved through. */
export function MoneyAccountSelect({
  value,
  onChange,
  className,
  placeholder = "Bank or cash account",
  outletId,
}: {
  value: string | null;
  onChange: (id: string) => void;
  className?: string;
  placeholder?: string;
  /** Only this outlet's accounts and shared ones. */
  outletId?: string | null;
}) {
  const { data } = useMoneyAccounts();
  const accounts = (data ?? []).filter((a) => (a.active || a.id === value) && (!outletId || !a.outlet || a.outlet.id === outletId || a.id === value));
  return (
    <Select value={value ?? ""} onValueChange={(v) => onChange(v as string)}>
      <SelectTrigger className={className} aria-label="Bank or cash account">
        <SelectValue>{(v: string) => accounts.find((a) => a.id === v)?.name ?? placeholder}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {accounts.map((a) => (
          <SelectItem key={a.id} value={a.id}>
            <span className="flex w-full items-baseline justify-between gap-4">
              <span>
                {a.name}
                {a.outlet && !outletId && <span className="text-muted-foreground"> · {a.outlet.name}</span>}
              </span>
              <span className="text-xs text-muted-foreground tabular">{fmtBalance(a.balance)}</span>
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
