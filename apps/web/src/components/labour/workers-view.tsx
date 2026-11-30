"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { dec, formatINR, formatPhone, LABOUR_TYPE_LABEL, LABOUR_WAGE_TYPE_LABEL, type LabourType } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { useDebounce } from "@/hooks/use-debounce";
import { useCan } from "@/hooks/use-me";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { workerHref, type LabourWorker } from "@/lib/labour";
import { cn } from "@/lib/utils";
import { LabourTabs } from "./labour-ui";
import { WorkerFormSheet } from "./worker-form-sheet";

export function WorkersView() {
  const router = useRouter();
  const params = useSearchParams();
  const canWrite = useCan("labour:write");
  const { multi } = useOutlet();
  const [q, setQ] = useState("");
  const [type, setType] = useState<"ALL" | LabourType>("ALL");
  const [active, setActive] = useState<"true" | "false">("true");
  const [page, setPage] = useState(1);
  const wantNew = params.get("new");
  const [creating, setCreating] = useState<LabourType | null>(wantNew === "REGULAR" || wantNew === "OCCASIONAL" ? wantNew : null);
  const dq = useDebounce(q.trim(), 250);
  const query = useQuery({
    queryKey: ["labour", "workers", { dq, type, active, page }],
    queryFn: () => api.page<LabourWorker>("/labour/workers", { q: dq || undefined, type: type === "ALL" ? undefined : type, active, page, pageSize: 50 }),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.data ?? [];

  return (
    <PageBody>
      <PageHeader
        title="Workers"
        description="Everyone who works for Organo Healers, regular and occasional. Open one for attendance, jobs, wages and payments."
        actions={
          canWrite && (
            <Button size="sm" onClick={() => setCreating(type === "OCCASIONAL" ? "OCCASIONAL" : "REGULAR")}>
              <Plus /> Add worker
            </Button>
          )
        }
      />
      <LabourTabs />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Tabs value={type} onValueChange={(v) => (setType(v as typeof type), setPage(1))}>
          <TabsList>
            <TabsTab value="ALL">All</TabsTab>
            <TabsTab value="REGULAR">Regular</TabsTab>
            <TabsTab value="OCCASIONAL">Occasional</TabsTab>
          </TabsList>
        </Tabs>
        <InputGroup className="w-full sm:w-72">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} placeholder="Name, ID, phone or work" aria-label="Search workers" />
        </InputGroup>
        <Tabs value={active} onValueChange={(v) => (setActive(v as typeof active), setPage(1))}>
          <TabsList>
            <TabsTab value="true">Active</TabsTab>
            <TabsTab value="false">Inactive</TabsTab>
          </TabsList>
        </Tabs>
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
              <EmptyTitle>{dq ? "No worker matches" : active === "false" ? "No inactive workers" : "No workers yet"}</EmptyTitle>
              <EmptyDescription>{dq ? "Try part of the name, the W- number or the phone." : "Add your regular workers for the daily register, and occasional workers as you hire them for jobs."}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[760px]">
            <TableHeader>
              <TableRow>
                <TableHead>Worker</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Phone</TableHead>
                <TableHead className="text-right">Wage</TableHead>
                {multi && <TableHead>Outlet</TableHead>}
                <TableHead className="text-right">Owed to them</TableHead>
                <TableHead className="text-right">Advance to recover</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((w) => (
                <TableRow key={w.id} className="cursor-pointer" onClick={() => router.push(workerHref(w.id))}>
                  <TableCell>
                    <Link href={workerHref(w.id)} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                      {w.name}
                    </Link>
                    <div className="text-xs text-muted-foreground">
                      {w.code}
                      {w.designation ? ` · ${w.designation}` : ""}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={w.type === "REGULAR" ? "info" : "secondary"} size="sm">
                      {LABOUR_TYPE_LABEL[w.type]}
                    </Badge>
                    {!w.active && (
                      <Badge variant="outline" size="sm" className="ml-1">
                        Inactive
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="tabular text-muted-foreground">{w.phone ? formatPhone(w.phone) : "-"}</TableCell>
                  <TableCell className="text-right tabular">
                    {dec(w.wageRate).gt(0) ? formatINR(w.wageRate) : "-"}
                    <div className="text-xs text-muted-foreground">{w.type === "REGULAR" ? LABOUR_WAGE_TYPE_LABEL[w.wageType].toLowerCase() : "usual rate"}</div>
                  </TableCell>
                  {multi && <TableCell className="text-muted-foreground">{w.outlet.name}</TableCell>}
                  <TableCell className={cn("text-right font-medium tabular", dec(w.balance.outstandingWages).lte(0) && "font-normal text-muted-foreground")}>{dec(w.balance.outstandingWages).gt(0) ? formatINR(w.balance.outstandingWages) : "-"}</TableCell>
                  <TableCell className="text-right tabular text-muted-foreground">{dec(w.balance.advanceOutstanding).gt(0) ? formatINR(w.balance.advanceOutstanding) : "-"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3">
        <PaginationBar meta={query.data?.meta} onPage={setPage} />
      </div>
      <WorkerFormSheet open={!!creating} type={creating ?? undefined} onOpenChange={(o) => !o && setCreating(null)} onSaved={(w) => router.push(workerHref(w.id))} />
    </PageBody>
  );
}
