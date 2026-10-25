"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { VOUCHER_TYPE_LABEL, VOUCHER_TYPES, type EntryStatus, type VoucherType } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { useDebounce } from "@/hooks/use-debounce";
import { useCan } from "@/hooks/use-me";
import { fmtAmount, type JournalListRow } from "@/lib/accounting";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { EntryStatusBadge } from "./status";

export function JournalsView() {
  const router = useRouter();
  const canWrite = useCan("accounting:write");
  const [status, setStatus] = useState<EntryStatus | "ALL">("ALL");
  const [type, setType] = useState<VoucherType | "ALL">("ALL");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const dq = useDebounce(q.trim(), 250);
  const filters = { status: status === "ALL" ? undefined : status, voucherType: type === "ALL" ? undefined : type, q: dq || undefined };
  const query = useQuery({
    queryKey: ["accounting", "journals", filters, page],
    queryFn: () => api.page<JournalListRow>("/accounting/journals", { ...filters, page, pageSize: 25 }),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.data ?? [];

  return (
    <PageBody>
      <PageHeader
        title="Journals"
        description="Every voucher in the books. Invoices, bills and payments post here on their own; use a journal for anything else."
        actions={
          canWrite && (
            <Button size="sm" render={<Link href="/accounting/journals/new" />}>
              <Plus /> New journal
            </Button>
          )
        }
      />
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Tabs value={status} onValueChange={(v) => (setStatus(v as EntryStatus | "ALL"), setPage(1))}>
          <TabsList>
            <TabsTab value="ALL">All</TabsTab>
            <TabsTab value="DRAFT">Drafts</TabsTab>
            <TabsTab value="POSTED">Posted</TabsTab>
            <TabsTab value="REVERSED">Reversed</TabsTab>
          </TabsList>
        </Tabs>
        <Select value={type} onValueChange={(v) => (setType(v as VoucherType | "ALL"), setPage(1))}>
          <SelectTrigger className="w-40" aria-label="Voucher type">
            <SelectValue>{(v: string) => (v === "ALL" ? "All vouchers" : VOUCHER_TYPE_LABEL[v as VoucherType])}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="ALL">All vouchers</SelectItem>
            {VOUCHER_TYPES.map((t) => (
              <SelectItem key={t} value={t}>
                {VOUCHER_TYPE_LABEL[t]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <InputGroup className="w-full sm:ml-auto sm:w-64">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} placeholder="Number, narration, reference" aria-label="Search journals" />
        </InputGroup>
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
        {query.error ? (
          <ErrorState error={query.error} onRetry={() => query.refetch()} />
        ) : query.isLoading ? (
          <div className="grid gap-2 p-4">
            {Array.from({ length: 8 }, (_, i) => (
              <Skeleton key={i} className="h-9" />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <Empty className="py-14">
            <EmptyHeader>
              <EmptyTitle>{status === "ALL" && type === "ALL" && !dq ? "Nothing in the books yet" : "No vouchers match"}</EmptyTitle>
              <EmptyDescription>
                {status === "ALL" && type === "ALL" && !dq
                  ? "Journals you post appear here. Invoices, bills and payments will post here automatically once those modules are switched on."
                  : "Try another status, type or search."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[760px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead className="w-40">Voucher</TableHead>
                <TableHead>Particulars</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead className="w-24 text-right">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id} className="cursor-pointer" onClick={() => router.push(`/accounting/journals/${r.id}`)}>
                  <TableCell className="tabular">{fmtDate(r.date)}</TableCell>
                  <TableCell>
                    <Link href={`/accounting/journals/${r.id}`} className="font-medium tabular hover:underline" onClick={(e) => e.stopPropagation()}>
                      {r.number ?? "Draft"}
                    </Link>
                    <div className="text-xs text-muted-foreground">{r.reversal ? "Reversal" : VOUCHER_TYPE_LABEL[r.voucherType]}</div>
                  </TableCell>
                  <TableCell className="max-w-0">
                    <div className="truncate">
                      <span className="text-muted-foreground">Dr</span> {r.debitAccounts.join(", ")}
                      <span className="ml-2 text-muted-foreground">Cr</span> {r.creditAccounts.join(", ")}
                    </div>
                    {r.narration && <div className="truncate text-xs text-muted-foreground">{r.narration}</div>}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular">{fmtAmount(r.total)}</TableCell>
                  <TableCell className="text-right">
                    <EntryStatusBadge status={r.status} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3">
        <PaginationBar meta={query.data?.meta} onPage={setPage} />
      </div>
    </PageBody>
  );
}
