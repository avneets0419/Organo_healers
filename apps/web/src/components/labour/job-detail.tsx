"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Banknote, CheckCircle2, Pencil, RotateCcw, XCircle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { dec, formatINR, LABOUR_JOB_UNIT_LABEL, LABOUR_JOB_WAGE_TYPE_LABEL } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { SectionCard } from "@/components/common/section-card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { workerHref, type JobWorker, type LabourJob } from "@/lib/labour";
import { toast } from "@/lib/toast";
import { JobFormSheet } from "./job-form-sheet";
import { JobStatusBadge, PayStatusBadge, Stat } from "./labour-ui";
import { LabourPaymentDialog } from "./labour-payment-dialog";

export function JobDetail({ id }: { id: string }) {
  const qc = useQueryClient();
  const canWrite = useCan("labour:write");
  const canPay = useCan("labour:pay");
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<null | "COMPLETED" | "CANCELLED" | "IN_PROGRESS">(null);
  const [reason, setReason] = useState("");
  const [paying, setPaying] = useState<JobWorker | null>(null);
  const q = useQuery({ queryKey: ["labour", "job", id], queryFn: () => api.get<LabourJob>(`/labour/jobs/${id}`) });
  const j = q.data;
  const status = useMutation({
    mutationFn: (s: "COMPLETED" | "CANCELLED" | "IN_PROGRESS") => api.post<LabourJob>(`/labour/jobs/${id}/status`, { status: s, reason: reason || undefined }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["labour"] });
      toast.success(r.status === "COMPLETED" ? `${r.number} completed: ${formatINR(r.total)} now owed to the workers` : r.status === "CANCELLED" ? `${r.number} cancelled` : `${r.number} reopened`);
      setConfirm(null);
      setReason("");
    },
    onError: (e) => toast.error(e),
  });

  if (q.error) return <PageBody><ErrorState error={q.error} onRetry={() => q.refetch()} /></PageBody>;
  if (!j) return <PageBody><Skeleton className="h-40" /></PageBody>;
  const open = j.status !== "COMPLETED" && j.status !== "CANCELLED";
  const anyPaid = j.workers.some((w) => dec(w.paid).gt(0));

  return (
    <PageBody>
      <Link href="/labour/jobs" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Occasional jobs
      </Link>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {j.title} <JobStatusBadge status={j.status} />
          </span>
        }
        description={[j.number, fmtDate(j.date), j.outlet.name, j.customer?.name, j.location].filter(Boolean).join(" · ")}
        actions={
          canWrite && (
            <>
              {open && (
                <Button size="sm" onClick={() => setConfirm("COMPLETED")} disabled={!j.workers.length}>
                  <CheckCircle2 /> Mark completed
                </Button>
              )}
              {open && (
                <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                  <Pencil /> Edit
                </Button>
              )}
              {j.status === "COMPLETED" && !anyPaid && (
                <Button size="sm" variant="outline" onClick={() => setConfirm("IN_PROGRESS")}>
                  <RotateCcw /> Reopen
                </Button>
              )}
              {j.status !== "CANCELLED" && !anyPaid && (
                <Button size="sm" variant="ghost" onClick={() => setConfirm("CANCELLED")}>
                  <XCircle /> Cancel job
                </Button>
              )}
            </>
          )
        }
      />
      <div className="mt-5 grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Stat label="Labour" value={formatINR(j.total)} hint={`${j.workerCount} worker${j.workerCount === 1 ? "" : "s"} · ${LABOUR_JOB_WAGE_TYPE_LABEL[j.wageType].toLowerCase()}`} />
        <Stat label="Paid" value={formatINR(j.paid)} />
        <Stat label="Pending" value={j.status === "COMPLETED" ? formatINR(j.pending) : "-"} hint={j.status === "COMPLETED" ? undefined : "Owed once completed"} tone={j.status === "COMPLETED" && dec(j.pending).gt(0) ? "warning" : undefined} />
        <Stat label="Job cost" value={formatINR(j.cost)} hint={dec(j.extraExpenses).gt(0) ? `incl. ${formatINR(j.extraExpenses)} other costs` : undefined} />
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
        <Table className="min-w-[720px]">
          <TableHeader>
            <TableRow>
              <TableHead>Worker</TableHead>
              <TableHead className="text-right">Rate</TableHead>
              {j.wageType !== "PER_JOB" && <TableHead className="text-right">{LABOUR_JOB_UNIT_LABEL[j.wageType]}</TableHead>}
              <TableHead className="text-right">Wage</TableHead>
              <TableHead className="text-right">Paid</TableHead>
              <TableHead className="text-right">Pending</TableHead>
              <TableHead>Payment</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {j.workers.map((w) => (
              <TableRow key={w.id}>
                <TableCell>
                  <Link href={workerHref(w.worker.id)} className="font-medium hover:underline">
                    {w.worker.name}
                  </Link>
                  <div className="text-xs text-muted-foreground">{w.worker.code}</div>
                </TableCell>
                <TableCell className="text-right tabular">{formatINR(w.rate)}</TableCell>
                {j.wageType !== "PER_JOB" && <TableCell className="text-right tabular">{dec(w.units).toString()}</TableCell>}
                <TableCell className="text-right font-medium tabular">{formatINR(w.amount)}</TableCell>
                <TableCell className="text-right tabular">{formatINR(w.paid)}</TableCell>
                <TableCell className="text-right tabular">{j.status === "COMPLETED" ? formatINR(w.pending) : "-"}</TableCell>
                <TableCell>{j.status === "COMPLETED" ? <PayStatusBadge status={w.paymentStatus} /> : <span className="text-xs text-muted-foreground">-</span>}</TableCell>
                <TableCell className="text-right">
                  {canPay && j.status === "COMPLETED" && dec(w.pending).gt(0) && (
                    <Button size="xs" variant="outline" onClick={() => setPaying(w)}>
                      <Banknote /> Pay
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {!j.workers.length && (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                  No workers on this job yet. Edit it to add them.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {(j.description || j.remarks || j.document) && (
        <SectionCard className="mt-4" title="Details">
          <div className="grid gap-2 text-sm">
            {j.description && <p className="whitespace-pre-line">{j.description}</p>}
            {j.document && (
              <p>
                Linked to{" "}
                <Link className="font-medium hover:underline" href={`/${j.document.type === "INVOICE" ? "invoices" : "proformas"}/${j.document.id}`}>
                  {j.document.number}
                </Link>
              </p>
            )}
            {j.remarks && <p className="text-muted-foreground">{j.remarks}</p>}
          </div>
        </SectionCard>
      )}

      <JobFormSheet open={editing} onOpenChange={setEditing} job={j} />
      {paying && <LabourPaymentDialog open onOpenChange={(o) => !o && setPaying(null)} worker={{ id: paying.worker.id, name: paying.worker.name, code: paying.worker.code, outletId: j.outlet.id }} mode="WAGE" preselect={[paying.id]} />}
      <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{confirm === "COMPLETED" ? "Mark the job completed?" : confirm === "CANCELLED" ? "Cancel this job?" : "Reopen this job?"}</DialogTitle>
            <DialogDescription>
              {confirm === "COMPLETED"
                ? `${formatINR(j.total)} becomes owed to ${j.workerCount} worker${j.workerCount === 1 ? "" : "s"} and is booked as contract labour for ${j.outlet.name}.`
                : confirm === "CANCELLED"
                  ? "Nothing will be owed for it, and anything booked for it is reversed. The job stays on record as cancelled."
                  : "It becomes editable again and its wages stop being owed (the books are reversed) until you complete it again."}
            </DialogDescription>
          </DialogHeader>
          {confirm !== "COMPLETED" && (
            <DialogPanel>
              <label className="grid gap-1.5 text-sm font-medium">
                Reason (optional)
                <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
              </label>
            </DialogPanel>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Back</DialogClose>
            <Button variant={confirm === "CANCELLED" ? "destructive" : "default"} loading={status.isPending} onClick={() => confirm && status.mutate(confirm)}>
              {confirm === "COMPLETED" ? "Complete" : confirm === "CANCELLED" ? "Cancel job" : "Reopen"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </PageBody>
  );
}
