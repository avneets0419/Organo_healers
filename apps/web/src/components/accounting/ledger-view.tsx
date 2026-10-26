"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { balanceSide, fyRange, fyStartYear, VOUCHER_TYPE_LABEL } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fmtAmount, fmtBalance, useChart, type LedgerData } from "@/lib/accounting";
import { api } from "@/lib/api";
import { downloadCsv, toCsv } from "@/lib/csv";
import { fmtDate, isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { AccountPicker, CustomerPicker, VendorPicker, type CustomerOption, type VendorOption } from "./pickers";

const PAGE_SIZE = 100;

type Mode = "account" | "customer" | "vendor";

export function LedgerView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { data: chart } = useChart();
  const accountId = params.get("accountId");
  const customerId = params.get("customerId");
  const vendorId = params.get("vendorId");
  const today = isoDay();
  const fy = fyRange(fyStartYear(today));
  const from = params.get("from") ?? fy.from;
  const to = params.get("to") ?? today;
  const [mode, setMode] = useState<Mode>(customerId ? "customer" : vendorId ? "vendor" : "account");
  const [page, setPage] = useState(1);

  const setParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setPage(1);
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };

  const filter = { accountId: accountId ?? undefined, customerId: customerId ?? undefined, vendorId: vendorId ?? undefined, from, to };
  const query = useQuery({
    queryKey: ["accounting", "ledger", filter, page],
    queryFn: () => api.get<LedgerData>("/accounting/ledger", { ...filter, page, pageSize: PAGE_SIZE }),
    enabled: !!(accountId || customerId || vendorId),
    placeholderData: keepPreviousData,
  });
  const d = query.data;
  const customerValue: CustomerOption | null = customerId && d?.subject && !d.subject.code ? { id: d.subject.id, name: d.subject.name } : null;
  const vendorValue = (vendorId && d?.subject && !d.subject.code ? { id: d.subject.id, name: d.subject.name } : null) as VendorOption | null;

  async function exportCsv() {
    const rows: LedgerData["rows"] = [];
    let opening = "0";
    let closing = "0";
    for (let p = 1; p <= 20; p++) {
      const r = await api.get<LedgerData>("/accounting/ledger", { ...filter, page: p, pageSize: 500 });
      if (p === 1) opening = r.opening;
      closing = r.closing;
      rows.push(...r.rows);
      if (p * 500 >= r.total) break;
    }
    const side = (v: string) => balanceSide(v);
    const flat = [
      { date: from, voucher: "", type: "", particulars: "Opening balance", narration: "", debit: "", credit: "", balance: side(opening).amount.toFixed(2), side: side(opening).side ?? "" },
      ...rows.map((r) => ({
        date: r.date,
        voucher: r.number,
        type: r.reversal ? "Reversal" : VOUCHER_TYPE_LABEL[r.voucherType],
        particulars: r.particulars.join("; "),
        narration: r.narration ?? "",
        debit: Number(r.debit) ? r.debit : "",
        credit: Number(r.credit) ? r.credit : "",
        balance: side(r.balance).amount.toFixed(2),
        side: side(r.balance).side ?? "",
      })),
      { date: to, voucher: "", type: "", particulars: "Closing balance", narration: "", debit: "", credit: "", balance: side(closing).amount.toFixed(2), side: side(closing).side ?? "" },
    ];
    const name = (d?.subject?.name ?? "ledger").replace(/[^A-Za-z0-9]+/g, "-");
    downloadCsv(`ledger-${name}-${from}-to-${to}.csv`, toCsv(flat, ["date", "voucher", "type", "particulars", "narration", "debit", "credit", "balance", "side"]));
    toast.success(`Exported ${rows.length} lines`);
  }

  return (
    <PageBody>
      <PageHeader
        title={d?.subject ? (d.subject.code ? `${d.subject.name} ledger` : `${d.subject.name}: ${vendorId ? "vendor" : "customer"} ledger`) : "Ledger"}
        description="Every posted line with its running balance. Click a voucher to see the whole entry."
        actions={
          d && d.total > 0 ? (
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <Download /> Export CSV
            </Button>
          ) : null
        }
      />

      <div className="mt-5 flex flex-wrap items-end gap-3">
        <ToggleGroup value={[mode]} onValueChange={(v: string[]) => v[0] && setMode(v[0] as Mode)} variant="outline" size="sm">
          <ToggleGroupItem value="account">Account</ToggleGroupItem>
          <ToggleGroupItem value="customer">Customer</ToggleGroupItem>
          <ToggleGroupItem value="vendor">Vendor</ToggleGroupItem>
        </ToggleGroup>
        <div className="w-full sm:w-80">
          {mode === "account" ? (
            <AccountPicker accounts={chart?.accounts ?? []} value={accountId} onChange={(id) => setParams({ accountId: id, customerId: null, vendorId: null })} placeholder="Choose an account" />
          ) : mode === "customer" ? (
            <CustomerPicker value={customerValue} onChange={(c) => setParams({ customerId: c?.id ?? null, accountId: null, vendorId: null })} />
          ) : (
            <VendorPicker value={vendorValue} onChange={(v) => setParams({ vendorId: v?.id ?? null, accountId: null, customerId: null })} placeholder="Choose a vendor" />
          )}
        </div>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          From
          <Input type="date" size="sm" value={from} onChange={(e) => setParams({ from: e.target.value || null })} className="tabular" />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          To
          <Input type="date" size="sm" value={to} onChange={(e) => setParams({ to: e.target.value || null })} className="tabular" />
        </label>
      </div>

      {!accountId && !customerId && !vendorId ? (
        <Empty className="mt-6 rounded-xl border py-16">
          <EmptyHeader>
            <EmptyTitle>Choose an account, a customer or a vendor</EmptyTitle>
            <EmptyDescription>The ledger lists every posted line for it in date order, from the opening balance to the closing balance.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : query.error ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : !d ? (
        <Skeleton className="mt-4 h-72" />
      ) : (
        <>
          <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            <Figure label={`Opening, ${fmtDate(from)}`} value={fmtBalance(d.opening)} />
            <Figure label="Debits in period" value={fmtAmount(d.periodDebit) || "₹0.00"} />
            <Figure label="Credits in period" value={fmtAmount(d.periodCredit) || "₹0.00"} />
            <Figure label={`Closing, ${fmtDate(to)}`} value={fmtBalance(d.closing)} strong />
          </dl>

          <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
            <Table className="min-w-[820px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-28">Date</TableHead>
                  <TableHead className="w-36">Voucher</TableHead>
                  <TableHead>Particulars</TableHead>
                  <TableHead className="w-32 text-right">Debit</TableHead>
                  <TableHead className="w-32 text-right">Credit</TableHead>
                  <TableHead className="w-40 text-right">Balance</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {page === 1 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell className="tabular text-muted-foreground">{fmtDate(from)}</TableCell>
                    <TableCell />
                    <TableCell className="font-medium">Opening balance</TableCell>
                    <TableCell />
                    <TableCell />
                    <TableCell className="text-right font-medium tabular">{fmtBalance(d.opening)}</TableCell>
                  </TableRow>
                )}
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
                      <div className="truncate">{r.particulars.join(", ") || "-"}</div>
                      {r.narration && <div className="truncate text-xs text-muted-foreground">{r.narration}</div>}
                    </TableCell>
                    <TableCell className="text-right tabular">{fmtAmount(r.debit)}</TableCell>
                    <TableCell className="text-right tabular">{fmtAmount(r.credit)}</TableCell>
                    <TableCell className="text-right tabular">{fmtBalance(r.balance)}</TableCell>
                  </TableRow>
                ))}
                {d.rows.length === 0 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                      No posted entries between {fmtDate(from)} and {fmtDate(to)}.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
              {page * PAGE_SIZE >= d.total && (
                <TableFooter>
                  <TableRow className="hover:bg-transparent">
                    <TableCell className="tabular text-muted-foreground">{fmtDate(to)}</TableCell>
                    <TableCell />
                    <TableCell className="font-medium">Closing balance</TableCell>
                    <TableCell className="text-right font-medium tabular">{fmtAmount(d.periodDebit)}</TableCell>
                    <TableCell className="text-right font-medium tabular">{fmtAmount(d.periodCredit)}</TableCell>
                    <TableCell className="text-right font-semibold tabular">{fmtBalance(d.closing)}</TableCell>
                  </TableRow>
                </TableFooter>
              )}
            </Table>
          </div>
          <div className="mt-3">
            <PaginationBar meta={{ page, pageSize: PAGE_SIZE, total: d.total, pageCount: Math.max(1, Math.ceil(d.total / PAGE_SIZE)) }} onPage={setPage} />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Dr balance: owed to the business or an asset or expense. Cr balance: owed by the business, or income or capital.
            {customerId && " For a customer, Dr means they owe you and Cr means they have paid in advance."}
            {vendorId && " For a vendor, Cr means you owe them and Dr means you have paid in advance."}
          </p>
        </>
      )}
    </PageBody>
  );
}

function Figure({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("mt-0.5 tabular", strong ? "text-lg font-semibold" : "text-base font-medium")}>{value}</dd>
    </div>
  );
}
