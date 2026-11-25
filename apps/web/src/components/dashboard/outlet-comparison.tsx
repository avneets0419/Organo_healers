"use client";

import { useQuery } from "@tanstack/react-query";
import { formatINR } from "@organo/shared";
import { SectionCard } from "@/components/common/section-card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { cn } from "@/lib/utils";

interface Row {
  outlet: { id: string; name: string; code: string; isActive: boolean };
  sales: string;
  invoices: number;
  collected: string;
  purchases: string;
  expenses: string;
  receivable: string;
  cash: string;
  stockValue: string;
  incomingTransfers: number;
}
interface Comparison {
  from: string;
  to: string;
  rows: Row[];
  totals: Record<"sales" | "collected" | "purchases" | "expenses" | "receivable" | "cash" | "stockValue", string>;
}

const COLS = [
  { key: "sales", label: "Sales" },
  { key: "collected", label: "Collected" },
  { key: "purchases", label: "Purchases" },
  { key: "expenses", label: "Expenses" },
  { key: "receivable", label: "Owed by customers" },
  { key: "cash", label: "Own cash & bank" },
  { key: "stockValue", label: "Stock at cost" },
] as const;

/** Outlets side by side (financial year to date); the total row is the whole business. "Own cash & bank" counts only accounts assigned to the outlet, not shared ones. */
export function OutletComparison() {
  const { multi, consolidated, setOutlet } = useOutlet();
  const q = useQuery({ queryKey: ["reports", "outlets"], queryFn: () => api.get<Comparison>("/reports/outlets"), enabled: multi && consolidated });
  if (!multi || !consolidated) return null;
  return (
    <SectionCard className="min-w-0" title="Outlets compared" description={q.data ? `${fmtDate(q.data.from)} to ${fmtDate(q.data.to)}. Click an outlet to see only its figures.` : "Financial year to date"}>
      {q.isLoading || !q.data ? (
        <Skeleton className="h-32" />
      ) : (
        <div className="-mx-4 -my-2 overflow-x-auto">
          <Table className="min-w-[820px]">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Outlet</TableHead>
                {COLS.map((c) => (
                  <TableHead key={c.key} className="text-right last:pr-4">
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.rows.map((r) => (
                <TableRow key={r.outlet.id} className={cn(r.outlet.isActive ? "cursor-pointer" : "opacity-60")} onClick={() => r.outlet.isActive && setOutlet(r.outlet.id)}>
                  <TableCell className="pl-4">
                    <div className="font-medium">{r.outlet.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {r.invoices} invoice{r.invoices === 1 ? "" : "s"}
                      {r.incomingTransfers ? ` · ${r.incomingTransfers} transfer${r.incomingTransfers === 1 ? "" : "s"} arriving` : ""}
                      {!r.outlet.isActive ? " · closed" : ""}
                    </div>
                  </TableCell>
                  {COLS.map((c) => (
                    <TableCell key={c.key} className="text-right tabular last:pr-4">
                      {formatINR(r[c.key])}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow className="hover:bg-transparent">
                <TableCell className="pl-4 font-semibold">Business total</TableCell>
                {COLS.map((c) => (
                  <TableCell key={c.key} className="text-right font-semibold tabular last:pr-4">
                    {formatINR(q.data.totals[c.key])}
                  </TableCell>
                ))}
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      )}
    </SectionCard>
  );
}
