"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Banknote, Undo2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { formatINR, PAYMENT_METHOD_LABEL, type PaymentMethod } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { useCan } from "@/hooks/use-me";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { workerHref, type LabourPayment } from "@/lib/labour";
import { toast } from "@/lib/toast";
import { LabourTabs } from "./labour-ui";
import { LabourPaymentDialog } from "./labour-payment-dialog";

export function LabourPaymentsView() {
  const canPay = useCan("labour:pay");
  const { multi } = useOutlet();
  const [kind, setKind] = useState<"ALL" | "WAGE" | "ADVANCE">("ALL");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [paying, setPaying] = useState(false);
  const q = useQuery({
    queryKey: ["labour", "payments", { kind, from, to, page }],
    queryFn: () => api.page<LabourPayment, { page: number; pageSize: number; total: number; pageCount: number; sum: string }>("/labour/payments", { kind: kind === "ALL" ? undefined : kind, from: from || undefined, to: to || undefined, page, pageSize: 50 }),
    placeholderData: keepPreviousData,
  });
  const rows = q.data?.data ?? [];
  return (
    <PageBody>
      <PageHeader
        title="Labour payments"
        description="Wages paid and advances given. A wrong payment is voided (and reversed in the books), never deleted."
        actions={
          canPay && (
            <Button size="sm" onClick={() => setPaying(true)}>
              <Banknote /> Pay or advance
            </Button>
          )
        }
      />
      <LabourTabs />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Tabs value={kind} onValueChange={(v) => (setKind(v as typeof kind), setPage(1))}>
          <TabsList>
            <TabsTab value="ALL">All</TabsTab>
            <TabsTab value="WAGE">Wages</TabsTab>
            <TabsTab value="ADVANCE">Advances</TabsTab>
          </TabsList>
        </Tabs>
        <Input type="date" nativeInput size="sm" className="w-40" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} aria-label="From" />
        <span className="text-sm text-muted-foreground">to</span>
        <Input type="date" nativeInput size="sm" className="w-40" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} aria-label="To" />
        {q.data && <span className="ml-auto text-sm text-muted-foreground">Total {formatINR(q.data.meta.sum ?? "0")}</span>}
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
              <EmptyTitle>No payments yet</EmptyTitle>
              <EmptyDescription>Approve payroll or complete a job, then pay the wages here or from the worker&apos;s page.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[860px]">
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>No.</TableHead>
                <TableHead>Worker</TableHead>
                <TableHead>For</TableHead>
                <TableHead>Mode</TableHead>
                {multi && <TableHead>Outlet</TableHead>}
                <TableHead className="text-right">Amount</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((p) => (
                <TableRow key={p.id} className={p.voidedAt ? "opacity-60" : undefined}>
                  <TableCell className="tabular">{fmtDate(p.paidAt)}</TableCell>
                  <TableCell className="tabular">{p.number}</TableCell>
                  <TableCell>
                    <Link href={workerHref(p.worker.id)} className="font-medium hover:underline">
                      {p.worker.name}
                    </Link>
                    <div className="text-xs text-muted-foreground">{p.worker.code}</div>
                  </TableCell>
                  <TableCell>
                    {p.kind === "ADVANCE" ? <Badge variant="warning" size="sm">Advance</Badge> : <span className="text-sm">{p.allocations.map((a) => a.payroll?.number ?? a.jobWorker?.job.number).join(", ")}</span>}
                    {p.voidedAt && <div className="text-xs text-destructive-foreground">Voided: {p.voidReason}</div>}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {PAYMENT_METHOD_LABEL[p.method as PaymentMethod]} · {p.account.name}
                    {p.reference ? <div className="text-xs">{p.reference}</div> : null}
                  </TableCell>
                  {multi && <TableCell className="text-muted-foreground">{p.outlet.name}</TableCell>}
                  <TableCell className="text-right font-medium tabular">{formatINR(p.amount)}</TableCell>
                  <TableCell className="text-right">{canPay && !p.voidedAt && <VoidPaymentButton payment={p} />}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3">
        <PaginationBar meta={q.data?.meta} onPage={setPage} />
      </div>
      <LabourPaymentDialog open={paying} onOpenChange={setPaying} worker={null} />
    </PageBody>
  );
}

export function VoidPaymentButton({ payment }: { payment: LabourPayment }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => api.post(`/labour/payments/${payment.id}/void`, { reason }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["labour"] });
      qc.invalidateQueries({ queryKey: ["banking"] });
      toast.success(`${payment.number} voided`);
      setOpen(false);
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <Undo2 /> Void
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Void {payment.number}?</DialogTitle>
            <DialogDescription>
              {formatINR(payment.amount)} to {payment.worker.name}. The payment stays on record as voided, its entry in the books is reversed, and the wages {payment.kind === "ADVANCE" ? "it recovered" : "it paid"} become owed again.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="grid gap-1.5 text-sm font-medium">
              Reason
              <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="e.g. Entered twice, wrong worker" />
            </label>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Keep</DialogClose>
            <Button variant="destructive" disabled={!reason.trim()} loading={m.isPending} onClick={() => m.mutate()}>
              Void payment
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
