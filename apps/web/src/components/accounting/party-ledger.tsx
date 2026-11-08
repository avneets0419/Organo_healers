"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download, Printer } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { balanceSide, dec, formatINR, fyRange, fyStartYear, VOUCHER_TYPE_LABEL } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtAmount, type LedgerData } from "@/lib/accounting";
import { api } from "@/lib/api";
import { downloadCsv, toCsv } from "@/lib/csv";
import { fmtDate, isoDay } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * A customer's or vendor's statement: opening, every posted line with a running
 * balance, closing. Customers read Dr as "owes us"; vendors read Cr as "we owe".
 */
export function PartyLedger({ kind, id, name }: { kind: "customer" | "vendor"; id: string; name: string }) {
  const today = isoDay();
  const [from, setFrom] = useState(fyRange(fyStartYear(today)).from);
  const [to, setTo] = useState(today);
  const filter = kind === "customer" ? { customerId: id } : { vendorId: id };
  const query = useQuery({
    queryKey: ["accounting", "ledger", { ...filter, from, to }],
    queryFn: () => api.get<LedgerData>("/accounting/ledger", { ...filter, from, to, page: 1, pageSize: 500 }),
    placeholderData: keepPreviousData,
  });
  const d = query.data;

  // Party wording: what the balance means for this relationship.
  const describe = (signed: string) => {
    const { amount, side } = balanceSide(signed);
    if (!side) return "Settled";
    if (kind === "customer") return `${formatINR(amount, { alwaysPaise: true })} ${side === "Dr" ? "receivable" : "advance"}`;
    return `${formatINR(amount, { alwaysPaise: true })} ${side === "Cr" ? "payable" : "advance paid"}`;
  };

  function exportCsv() {
    if (!d) return;
    const rows = [
      { date: from, voucher: "", particulars: "Opening balance", debit: "", credit: "", balance: describe(d.opening) },
      ...d.rows.map((r) => ({ date: r.date, voucher: r.number, particulars: [r.particulars.join("; "), r.narration].filter(Boolean).join(" · "), debit: Number(r.debit) ? r.debit : "", credit: Number(r.credit) ? r.credit : "", balance: describe(r.balance) })),
      { date: to, voucher: "", particulars: "Closing balance", debit: d.periodDebit, credit: d.periodCredit, balance: describe(d.closing) },
    ];
    downloadCsv(`statement-${name.replace(/[^A-Za-z0-9]+/g, "-")}-${from}-to-${to}.csv`, toCsv(rows, ["date", "voucher", "particulars", "debit", "credit", "balance"]));
  }

  return (
    <div className="grid gap-3 print:block">
      <div className="flex flex-wrap items-end gap-3 print:hidden">
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          From
          <Input type="date" size="sm" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} className="tabular" />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          To
          <Input type="date" size="sm" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} className="tabular" />
        </label>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" onClick={() => window.print()}>
            <Printer /> Print statement
          </Button>
          <Button size="sm" variant="outline" disabled={!d?.rows.length} onClick={exportCsv}>
            <Download /> CSV
          </Button>
        </div>
      </div>
      <div className="hidden print:block">
        <h2 className="text-lg font-semibold">Statement of account: {name}</h2>
        <p className="text-sm">
          {fmtDate(from)} to {fmtDate(to)}
        </p>
      </div>
      {query.error ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : !d ? (
        <Skeleton className="h-48" />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table className="min-w-[680px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead className="w-36">Voucher</TableHead>
                <TableHead>Particulars</TableHead>
                <TableHead className="w-28 text-right">Debit</TableHead>
                <TableHead className="w-28 text-right">Credit</TableHead>
                <TableHead className="w-44 text-right">Balance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow className="hover:bg-transparent">
                <TableCell className="tabular text-muted-foreground">{fmtDate(from)}</TableCell>
                <TableCell />
                <TableCell className="font-medium">Opening balance</TableCell>
                <TableCell />
                <TableCell />
                <TableCell className="text-right font-medium tabular">{describe(d.opening)}</TableCell>
              </TableRow>
              {d.rows.map((r) => (
                <TableRow key={r.lineId} className={cn(r.status === "REVERSED" && "text-muted-foreground")}>
                  <TableCell className="tabular">{fmtDate(r.date)}</TableCell>
                  <TableCell>
                    <Link href={`/accounting/journals/${r.entryId}`} className="tabular hover:underline">
                      {r.number}
                    </Link>
                    <div className="text-xs text-muted-foreground">{r.reversal ? "Reversal" : VOUCHER_TYPE_LABEL[r.voucherType]}</div>
                  </TableCell>
                  <TableCell className="max-w-0">
                    <div className="truncate">{r.narration ?? r.particulars.join(", ")}</div>
                    {r.narration && r.particulars.length > 0 && <div className="truncate text-xs text-muted-foreground">{r.particulars.join(", ")}</div>}
                  </TableCell>
                  <TableCell className="text-right tabular">{fmtAmount(r.debit)}</TableCell>
                  <TableCell className="text-right tabular">{fmtAmount(r.credit)}</TableCell>
                  <TableCell className="text-right tabular">{describe(r.balance)}</TableCell>
                </TableRow>
              ))}
              {d.rows.length === 0 && (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={6} className="py-6 text-center text-sm text-muted-foreground">
                    Nothing posted between {fmtDate(from)} and {fmtDate(to)}.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
            <TableFooter>
              <TableRow className="hover:bg-transparent">
                <TableCell className="tabular text-muted-foreground">{fmtDate(to)}</TableCell>
                <TableCell />
                <TableCell className="font-medium">Closing balance</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(d.periodDebit)}</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(d.periodCredit)}</TableCell>
                <TableCell className={cn("text-right font-semibold tabular", !dec(d.closing).isZero() && "text-foreground")}>{describe(d.closing)}</TableCell>
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      )}
      <p className="text-xs text-muted-foreground print:hidden">
        {kind === "customer" ? "Debits are invoices and refunds; credits are payments and credit notes." : "Credits are bills; debits are payments and debit notes (returns)."} Entries before the books started are in the opening balance.
      </p>
    </div>
  );
}
