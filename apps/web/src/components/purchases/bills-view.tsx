"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, ScanLine, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { BILL_KIND_LABEL, formatINR, type BillKind } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { useDebounce } from "@/hooks/use-debounce";
import { useCan } from "@/hooks/use-me";
import { fmtAmount } from "@/lib/accounting";
import { api, type PageMeta } from "@/lib/api";
import { billStatusLabel, type BillListRow } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import { cn } from "@/lib/utils";

type StatusTab = "ALL" | "DRAFT" | "UNPAID" | "OVERDUE" | "PAID" | "CANCELLED";

interface Summary {
  drafts: number;
  needsReview: number;
  unpaid: { amount: string; count: number };
  overdue: { amount: string; count: number };
  dueToday: { amount: string; count: number };
  dueThisWeek: { amount: string; count: number };
}

export function BillsView({ mode }: { mode: "purchases" | "expenses" }) {
  const router = useRouter();
  const canWrite = useCan("purchases:write");
  const canScan = useCan("ocr:upload");
  const [status, setStatus] = useState<StatusTab>("ALL");
  const [kind, setKind] = useState<BillKind | "ALL">(mode === "expenses" ? "EXPENSE" : "PURCHASE");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const dq = useDebounce(q.trim(), 250);
  const filters = { kind: mode === "expenses" ? "EXPENSE" : kind === "ALL" ? undefined : kind, status: status === "ALL" ? undefined : status, q: dq || undefined };
  const query = useQuery({
    queryKey: ["purchases", "list", filters, page],
    queryFn: () => api.page<BillListRow, PageMeta & { sumTotal: string; sumBalance: string }>("/purchases", { ...filters, page, pageSize: 25 }),
    placeholderData: keepPreviousData,
  });
  const summary = useQuery({ queryKey: ["purchases", "summary"], queryFn: () => api.get<Summary>("/purchases/summary"), enabled: mode === "purchases" });
  const rows = query.data?.data ?? [];
  const today = isoDay();
  const s = summary.data;

  return (
    <PageBody>
      <PageHeader
        title={mode === "expenses" ? "Expenses" : "Purchase bills"}
        description={mode === "expenses" ? "Rent, transport, labour, electricity and every other cost, paid on the spot or on credit." : "Bills from your vendors. Approving one posts the payable, GST input and stock."}
        actions={
          <>
            {canScan && (
              <Button size="sm" variant="outline" render={<Link href="/purchases/scan" />}>
                <ScanLine /> Scan invoice
              </Button>
            )}
            {canWrite && (
              <Button size="sm" render={<Link href={mode === "expenses" ? "/expenses/new" : "/purchases/new"} />}>
                <Plus /> {mode === "expenses" ? "Record expense" : "New bill"}
              </Button>
            )}
          </>
        }
      />
      {mode === "purchases" && (
        <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-4">
          <Fig label="Unpaid" value={s ? formatINR(s.unpaid.amount) : null} hint={s ? `${s.unpaid.count} bills` : undefined} strong />
          <Fig label="Overdue" value={s ? formatINR(s.overdue.amount) : null} hint={s ? `${s.overdue.count} bills` : undefined} bad={!!s && s.overdue.count > 0} />
          <Fig label="Due this week" value={s ? formatINR(s.dueThisWeek.amount) : null} hint={s ? `${formatINR(s.dueToday.amount)} today` : undefined} />
          <Fig
            label="Waiting for you"
            value={s ? `${s.drafts} draft${s.drafts === 1 ? "" : "s"}` : null}
            hint={s && s.needsReview ? `${s.needsReview} scan${s.needsReview === 1 ? "" : "s"} to review` : undefined}
          />
        </dl>
      )}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Tabs value={status} onValueChange={(v) => (setStatus(v as StatusTab), setPage(1))} className="max-w-full overflow-x-auto">
          <TabsList>
            <TabsTab value="ALL">All</TabsTab>
            <TabsTab value="DRAFT">Drafts</TabsTab>
            <TabsTab value="UNPAID">Unpaid</TabsTab>
            <TabsTab value="OVERDUE">Overdue</TabsTab>
            <TabsTab value="PAID">Paid</TabsTab>
            <TabsTab value="CANCELLED">Cancelled</TabsTab>
          </TabsList>
        </Tabs>
        {mode === "purchases" && (
          <Select value={kind} onValueChange={(v) => (setKind(v as BillKind | "ALL"), setPage(1))}>
            <SelectTrigger className="w-40" aria-label="Type">
              <SelectValue>{(v: string) => (v === "ALL" ? "Bills and returns" : v === "DEBIT_NOTE" ? "Debit notes" : "Purchase bills")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="PURCHASE">Purchase bills</SelectItem>
              <SelectItem value="DEBIT_NOTE">Debit notes</SelectItem>
              <SelectItem value="ALL">Bills and returns</SelectItem>
            </SelectPopup>
          </Select>
        )}
        <InputGroup className="w-full sm:ml-auto sm:w-72">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} placeholder="Vendor, invoice no., our ref." aria-label="Search bills" />
        </InputGroup>
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
        {query.error ? (
          <ErrorState error={query.error} onRetry={() => query.refetch()} />
        ) : query.isLoading ? (
          <div className="grid gap-2 p-4">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <Empty className="py-14">
            <EmptyHeader>
              <EmptyTitle>{status === "ALL" && !dq ? (mode === "expenses" ? "No expenses yet" : "No bills yet") : "Nothing matches"}</EmptyTitle>
              <EmptyDescription>
                {status === "ALL" && !dq ? (mode === "expenses" ? "Record rent, transport or labour as you pay it." : "Scan a vendor's invoice to fill a bill in for you, or enter one by hand.") : "Try another tab or search."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[820px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead>{mode === "expenses" ? "Expense" : "Bill"}</TableHead>
                <TableHead>{mode === "expenses" ? "Paid to" : "Vendor"}</TableHead>
                <TableHead className="w-28">Due</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Balance</TableHead>
                <TableHead className="w-32 text-right">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((b) => {
                const st = billStatusLabel(b, today);
                return (
                  <TableRow key={b.id} className="cursor-pointer" onClick={() => router.push(`/purchases/${b.id}`)}>
                    <TableCell className="tabular">{fmtDate(b.billDate)}</TableCell>
                    <TableCell className="max-w-0">
                      <Link href={`/purchases/${b.id}`} className="block truncate font-medium tabular hover:underline" onClick={(e) => e.stopPropagation()}>
                        {mode === "expenses" ? (b.items[0]?.account?.name ?? b.items[0]?.name ?? b.number) : (b.vendorInvoiceNumber ?? b.number)}
                      </Link>
                      <div className="truncate text-xs text-muted-foreground tabular">
                        {b.number}
                        {b.kind === "DEBIT_NOTE" && ` · ${BILL_KIND_LABEL[b.kind]}`}
                        {b._count.items > 1 && ` · ${b._count.items} lines`}
                        {b.ocrDocument && " · scanned"}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-0 truncate">{b.vendor?.name ?? <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell className={cn("tabular", b.dueDate && b.dueDate < today && b.status !== "PAID" && b.status !== "CANCELLED" ? "text-destructive-foreground" : "text-muted-foreground")}>{b.dueDate ? fmtDate(b.dueDate) : "-"}</TableCell>
                    <TableCell className="text-right tabular">{fmtAmount(b.grandTotal)}</TableCell>
                    <TableCell className="text-right tabular">{b.status === "DRAFT" || b.status === "CANCELLED" ? "-" : fmtAmount(b.balanceDue) || "-"}</TableCell>
                    <TableCell className="text-right">
                      <Badge variant={b.ocrDocument?.status === "NEEDS_REVIEW" && b.status === "DRAFT" ? "warning" : st.tone} size="sm">
                        {b.ocrDocument?.status === "NEEDS_REVIEW" && b.status === "DRAFT" ? "Check scan" : st.label}
                      </Badge>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <PaginationBar meta={query.data?.meta} onPage={setPage} />
        {query.data && (
          <p className="text-xs text-muted-foreground tabular">
            Total {formatINR(query.data.meta.sumTotal)} · balance {formatINR(query.data.meta.sumBalance)}
          </p>
        )}
      </div>
    </PageBody>
  );
}

function Fig({ label, value, hint, strong, bad }: { label: string; value: string | null; hint?: string; strong?: boolean; bad?: boolean }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      {value === null ? <Skeleton className="mt-1 h-6 w-24" /> : <dd className={cn("mt-0.5 tabular", strong ? "text-lg font-semibold" : "text-base font-medium", bad && "text-destructive-foreground")}>{value}</dd>}
      {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
    </div>
  );
}
