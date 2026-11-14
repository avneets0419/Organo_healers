"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft } from "lucide-react";
import { useState } from "react";
import { dec, formatINR } from "@organo/shared";
import { PartyLedger } from "@/components/accounting/party-ledger";
import { MoneyDialog } from "@/components/payments/money-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCan } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { cn } from "@/lib/utils";

interface Summary {
  opening: string;
  totalSales: string;
  invoiceCount: number;
  totalReceived: string;
  receivable: string;
  overdue: string;
  advance: string;
  creditLimit: string | null;
  creditDays: number | null;
  averagePaymentDays: number | null;
  lastTransaction: string | null;
}

/** The customer's account: what's been sold, received and is still owed, and the statement. */
export function CustomerAccounts({ id, name }: { id: string; name: string }) {
  const canLedger = useCan("accounting:read");
  const canReceive = useCan("payments:write");
  const [receiving, setReceiving] = useState(false);
  const q = useQuery({ queryKey: ["customer", id, "accounting"], queryFn: () => api.get<Summary>(`/customers/${id}/accounting`) });
  const s = q.data;
  const over = s && s.creditLimit && dec(s.receivable).gt(dec(s.creditLimit));
  return (
    <div className="grid gap-4">
      {!s ? (
        <Skeleton className="h-24" />
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border bg-card p-4">
          <dl className="grid flex-1 grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            <Fig label="Owes you" value={dec(s.receivable).isNegative() ? `${formatINR(dec(s.receivable).abs().toFixed(2))} advance` : formatINR(s.receivable)} strong tone={over ? "bad" : undefined} hint={s.creditLimit ? `Credit limit ${formatINR(s.creditLimit)}` : undefined} />
            <Fig label="Overdue" value={formatINR(s.overdue)} tone={dec(s.overdue).gt(0) ? "bad" : undefined} />
            <Fig label="Sold (net of credit notes)" value={formatINR(s.totalSales)} hint={`${s.invoiceCount} invoices`} />
            <Fig label="Received" value={formatINR(s.totalReceived)} hint={dec(s.advance).gt(0) ? `${formatINR(s.advance)} not yet applied` : undefined} />
            <Fig label="Opening balance" value={formatINR(s.opening)} />
            <Fig label="Pays in" value={s.averagePaymentDays === null ? "-" : `${s.averagePaymentDays} days on average`} hint={s.creditDays ? `Terms ${s.creditDays} days` : undefined} />
            <Fig label="Last transaction" value={s.lastTransaction ? fmtDate(s.lastTransaction) : "None in the books"} />
          </dl>
          {canReceive && (
            <Button size="sm" onClick={() => setReceiving(true)}>
              <ArrowDownLeft /> Receive payment
            </Button>
          )}
        </div>
      )}
      {canLedger ? <PartyLedger kind="customer" id={id} name={name} /> : <p className="text-sm text-muted-foreground">The full statement is visible to people with accounting access.</p>}
      <MoneyDialog open={receiving} onOpenChange={setReceiving} direction="RECEIVED" customer={{ id, name }} />
    </div>
  );
}

function Fig({ label, value, hint, strong, tone }: { label: string; value: string; hint?: string; strong?: boolean; tone?: "bad" }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("mt-0.5 tabular", strong ? "text-lg font-semibold" : "text-base font-medium", tone === "bad" && "text-destructive-foreground")}>{value}</dd>
      {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
    </div>
  );
}
