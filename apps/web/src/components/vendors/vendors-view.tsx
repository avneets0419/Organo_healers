"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { dec, formatPhone } from "@organo/shared";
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
import { fmtAmount } from "@/lib/accounting";
import { api } from "@/lib/api";
import { useVendorCategories, type Vendor } from "@/lib/books";
import { cn } from "@/lib/utils";
import { VendorFormSheet } from "./vendor-form-sheet";

export function VendorsView() {
  const router = useRouter();
  const canWrite = useCan("vendors:write");
  const { data: categories } = useVendorCategories();
  const [q, setQ] = useState("");
  const [categoryId, setCategoryId] = useState("ALL");
  const [active, setActive] = useState<"true" | "false">("true");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const dq = useDebounce(q.trim(), 250);
  const query = useQuery({
    queryKey: ["vendors", { dq, categoryId, active, page }],
    queryFn: () => api.page<Vendor>("/vendors", { q: dq || undefined, categoryId: categoryId === "ALL" ? undefined : categoryId, active, page, pageSize: 50 }),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.data ?? [];

  return (
    <PageBody>
      <PageHeader
        title="Vendors"
        description="Everyone you buy from. Open one to see every bill, payment and what you owe them."
        actions={
          canWrite && (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus /> New vendor
            </Button>
          )
        }
      />
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Tabs value="vendors" onValueChange={(v) => v === "customers" && router.push("/customers")}>
          <TabsList>
            <TabsTab value="vendors">Vendors</TabsTab>
            <TabsTab value="customers">Customers</TabsTab>
          </TabsList>
        </Tabs>
        <InputGroup className="w-full sm:w-72">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} placeholder="Name, GSTIN or phone" aria-label="Search vendors" />
        </InputGroup>
        <Select value={categoryId} onValueChange={(v) => (setCategoryId(v as string), setPage(1))}>
          <SelectTrigger className="w-48" aria-label="Category">
            <SelectValue>{(v: string) => (v === "ALL" ? "All categories" : (categories?.find((c) => c.id === v)?.name ?? ""))}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="ALL">All categories</SelectItem>
            {categories?.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select value={active} onValueChange={(v) => (setActive(v as "true" | "false"), setPage(1))}>
          <SelectTrigger className="w-32" aria-label="Status">
            <SelectValue>{(v: string) => (v === "true" ? "Active" : "Inactive")}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="true">Active</SelectItem>
            <SelectItem value="false">Inactive</SelectItem>
          </SelectPopup>
        </Select>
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
              <EmptyTitle>{dq ? "No vendor matches" : "No vendors yet"}</EmptyTitle>
              <EmptyDescription>{dq ? "Try a GSTIN or part of the name." : "Add the nurseries, pot makers and transporters you buy from, or scan one of their invoices and the vendor is filled in for you."}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[720px]">
            <TableHeader>
              <TableRow>
                <TableHead>Vendor</TableHead>
                <TableHead>GSTIN</TableHead>
                <TableHead>Phone</TableHead>
                <TableHead className="text-right">Overdue</TableHead>
                <TableHead className="text-right">You owe</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((v) => (
                <TableRow key={v.id} className="cursor-pointer" onClick={() => router.push(`/vendors/${v.id}`)}>
                  <TableCell>
                    <Link href={`/vendors/${v.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                      {v.name}
                    </Link>
                    {v.category && <div className="text-xs text-muted-foreground">{v.category.name}</div>}
                  </TableCell>
                  <TableCell className="tabular text-muted-foreground">{v.gstin ?? "-"}</TableCell>
                  <TableCell className="tabular text-muted-foreground">{v.phone ? formatPhone(v.phone) : "-"}</TableCell>
                  <TableCell className={cn("text-right tabular", dec(v.overdue ?? "0").gt(0) ? "text-destructive-foreground" : "text-muted-foreground")}>{fmtAmount(v.overdue) || "-"}</TableCell>
                  <TableCell className="text-right font-medium tabular">{dec(v.payable ?? "0").isZero() ? <span className="font-normal text-muted-foreground">-</span> : fmtAmount(dec(v.payable!).abs().toString()) + (dec(v.payable!).isNegative() ? " advance" : "")}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3">
        <PaginationBar meta={query.data?.meta} onPage={setPage} />
      </div>
      <VendorFormSheet open={creating} onOpenChange={setCreating} onSaved={(v) => router.push(`/vendors/${v.id}`)} />
    </PageBody>
  );
}
