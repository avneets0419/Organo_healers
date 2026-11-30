"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { dec, formatINR, LABOUR_JOB_STATUS_LABEL, LABOUR_JOB_STATUSES, type LabourJobStatus } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan } from "@/hooks/use-me";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { jobHref, type LabourJob } from "@/lib/labour";
import { JobFormSheet } from "./job-form-sheet";
import { JobStatusBadge, LabourTabs } from "./labour-ui";

export function JobsView() {
  const router = useRouter();
  const canWrite = useCan("labour:write");
  const { multi } = useOutlet();
  const [status, setStatus] = useState<"ALL" | LabourJobStatus>("ALL");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const q = useQuery({
    queryKey: ["labour", "jobs", { status, from, to, page }],
    queryFn: () => api.page<LabourJob>("/labour/jobs", { status: status === "ALL" ? undefined : status, from: from || undefined, to: to || undefined, page, pageSize: 50 }),
    placeholderData: keepPreviousData,
  });
  const rows = q.data?.data ?? [];
  return (
    <PageBody>
      <PageHeader
        title="Occasional jobs"
        description="One-off work with one or more workers. No daily attendance: the job records who worked and what each is owed."
        actions={
          canWrite && (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus /> New job
            </Button>
          )
        }
      />
      <LabourTabs />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={(v) => (setStatus(v as typeof status), setPage(1))}>
          <SelectTrigger className="w-40" aria-label="Status">
            <SelectValue>{(v: string) => (v === "ALL" ? "All statuses" : LABOUR_JOB_STATUS_LABEL[v as LabourJobStatus])}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="ALL">All statuses</SelectItem>
            {LABOUR_JOB_STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {LABOUR_JOB_STATUS_LABEL[s]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Input type="date" nativeInput size="sm" className="w-40" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} aria-label="From" />
        <span className="text-sm text-muted-foreground">to</span>
        <Input type="date" nativeInput size="sm" className="w-40" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} aria-label="To" />
      </div>
      <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
        {q.error ? (
          <ErrorState error={q.error} onRetry={() => q.refetch()} />
        ) : q.isLoading ? (
          <div className="grid gap-2 p-4">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : !rows.length ? (
          <Empty className="py-14">
            <EmptyHeader>
              <EmptyTitle>No jobs yet</EmptyTitle>
              <EmptyDescription>Create a job when you hire labour for one-off work, like installing pots at a customer&apos;s house or unloading a truck.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[860px]">
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Job</TableHead>
                <TableHead>Workers</TableHead>
                {multi && <TableHead>Outlet</TableHead>}
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Labour</TableHead>
                <TableHead className="text-right">Paid</TableHead>
                <TableHead className="text-right">Pending</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((j) => (
                <TableRow key={j.id} className="cursor-pointer" onClick={() => router.push(jobHref(j.id))}>
                  <TableCell className="tabular">{fmtDate(j.date)}</TableCell>
                  <TableCell>
                    <Link href={jobHref(j.id)} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                      {j.title}
                    </Link>
                    <div className="text-xs text-muted-foreground">
                      {j.number}
                      {j.customer ? ` · ${j.customer.name}` : ""}
                    </div>
                  </TableCell>
                  <TableCell className="max-w-56 truncate text-muted-foreground">{j.workers.map((w) => w.worker.name).join(", ") || "-"}</TableCell>
                  {multi && <TableCell className="text-muted-foreground">{j.outlet.name}</TableCell>}
                  <TableCell>
                    <JobStatusBadge status={j.status} />
                  </TableCell>
                  <TableCell className="text-right tabular">{formatINR(j.total)}</TableCell>
                  <TableCell className="text-right tabular text-muted-foreground">{dec(j.paid).gt(0) ? formatINR(j.paid) : "-"}</TableCell>
                  <TableCell className="text-right font-medium tabular">{j.status === "COMPLETED" && dec(j.pending).gt(0) ? formatINR(j.pending) : <span className="font-normal text-muted-foreground">-</span>}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3">
        <PaginationBar meta={q.data?.meta} onPage={setPage} />
      </div>
      <JobFormSheet open={creating} onOpenChange={setCreating} onSaved={(j) => router.push(jobHref(j.id))} />
    </PageBody>
  );
}
