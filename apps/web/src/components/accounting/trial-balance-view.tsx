"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";
import { ACCOUNT_NATURE_LABEL, ACCOUNT_NATURES, D, dec, formatINR } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtAmount, type TrialBalance } from "@/lib/accounting";
import { api } from "@/lib/api";
import { downloadCsv, toCsv } from "@/lib/csv";
import { fmtDate, isoDay } from "@/lib/format";
import { cn } from "@/lib/utils";

export function TrialBalanceView() {
  const [asOf, setAsOf] = useState(isoDay());
  const query = useQuery({
    queryKey: ["accounting", "trial-balance", asOf],
    queryFn: () => api.get<TrialBalance>("/accounting/trial-balance", { asOf }),
    placeholderData: keepPreviousData,
  });
  const tb = query.data;

  function exportCsv() {
    if (!tb) return;
    const rows = [
      ...tb.rows.map((r) => ({ code: r.account.code, account: r.account.name, group: r.group.name, debit: Number(r.debit) ? r.debit : "", credit: Number(r.credit) ? r.credit : "" })),
      { code: "", account: "Total", group: "", debit: tb.totalDebit, credit: tb.totalCredit },
    ];
    downloadCsv(`trial-balance-${asOf}.csv`, toCsv(rows, ["code", "account", "group", "debit", "credit"]));
  }

  return (
    <PageBody className="max-w-[1100px]">
      <PageHeader
        title="Trial balance"
        description="The closing balance of every account. Total debits always equal total credits; if they don't, something is wrong."
        actions={
          tb && tb.rows.length > 0 ? (
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <Download /> Export CSV
            </Button>
          ) : null
        }
      />
      <div className="mt-5 flex flex-wrap items-end gap-4">
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          As of
          <Input type="date" size="sm" value={asOf} onChange={(e) => e.target.value && setAsOf(e.target.value)} className="tabular" />
        </label>
        {tb && tb.rows.length > 0 && (
          <p className={cn("pb-1.5 text-sm font-medium", tb.balanced ? "text-success-foreground" : "text-destructive-foreground")}>
            {tb.balanced ? `Balanced at ${formatINR(tb.totalDebit, { alwaysPaise: true })}` : `Out of balance by ${formatINR(dec(tb.totalDebit).minus(tb.totalCredit).abs(), { alwaysPaise: true })}`}
          </p>
        )}
      </div>

      {query.error ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : !tb ? (
        <Skeleton className="mt-4 h-72" />
      ) : tb.rows.length === 0 ? (
        <Empty className="mt-6 rounded-xl border py-16">
          <EmptyHeader>
            <EmptyTitle>No balances on {fmtDate(asOf)}</EmptyTitle>
            <EmptyDescription>Accounts appear here once entries are posted to them.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
          <Table className="min-w-[600px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-20">Code</TableHead>
                <TableHead>Account</TableHead>
                <TableHead className="w-40 text-right">Debit</TableHead>
                <TableHead className="w-40 text-right">Credit</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ACCOUNT_NATURES.map((nature) => {
                const rows = tb.rows.filter((r) => r.account.nature === nature);
                if (!rows.length) return null;
                const dr = rows.reduce((s, r) => s.plus(dec(r.debit)), new D(0));
                const cr = rows.reduce((s, r) => s.plus(dec(r.credit)), new D(0));
                return (
                  <Fragment key={nature}>
                    <TableRow className="hover:bg-transparent">
                      <TableCell />
                      <TableCell className="pt-5 text-[15px] font-semibold">{ACCOUNT_NATURE_LABEL[nature]}</TableCell>
                      <TableCell className="pt-5 text-right font-semibold tabular">{fmtAmount(dr.toFixed(2))}</TableCell>
                      <TableCell className="pt-5 text-right font-semibold tabular">{fmtAmount(cr.toFixed(2))}</TableCell>
                    </TableRow>
                    {rows.map((r) => (
                      <TableRow key={r.account.id}>
                        <TableCell className="tabular text-muted-foreground">{r.account.code}</TableCell>
                        <TableCell className="pl-6">
                          <Link href={`/accounting/ledger?accountId=${r.account.id}&to=${asOf}`} className="hover:underline">
                            {r.account.name}
                          </Link>
                          {r.unusualSide && <span className="ml-2 text-xs text-warning-foreground">Unusual side for this account</span>}
                        </TableCell>
                        <TableCell className="text-right tabular">{fmtAmount(r.debit)}</TableCell>
                        <TableCell className="text-right tabular">{fmtAmount(r.credit)}</TableCell>
                      </TableRow>
                    ))}
                  </Fragment>
                );
              })}
            </TableBody>
            <TableFooter>
              <TableRow className="hover:bg-transparent">
                <TableCell />
                <TableCell className="font-semibold">Total</TableCell>
                <TableCell className="text-right font-semibold tabular">{formatINR(tb.totalDebit, { alwaysPaise: true })}</TableCell>
                <TableCell className="text-right font-semibold tabular">{formatINR(tb.totalCredit, { alwaysPaise: true })}</TableCell>
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      )}
    </PageBody>
  );
}
