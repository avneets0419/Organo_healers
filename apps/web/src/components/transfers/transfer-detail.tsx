"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Check, CircleDashed, PackageCheck, Truck, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { dec, MOVEMENT_TYPE_LABEL, type MovementType } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody } from "@/components/common/page-header";
import { SectionCard } from "@/components/common/section-card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan, useMe } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import type { TransferRow } from "@/lib/outlets";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { TransferStatusBadge } from "./transfer-status";

type Detail = TransferRow & { movements: Array<{ id: string; type: MovementType; quantity: string; createdAt: string; outlet: { name: string }; product: { name: string } }> };

export function TransferDetail({ id }: { id: string }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const canWrite = useCan("transfers:write");
  const canApprove = useCan("transfers:approve");
  const [cancelling, setCancelling] = useState(false);
  const { data: t, error, isLoading, refetch } = useQuery({ queryKey: ["transfers", "detail", id], queryFn: () => api.get<Detail>(`/stock-transfers/${id}`) });
  const act = useMutation({
    mutationFn: (step: "approve" | "dispatch" | "receive") => api.post<Detail>(`/stock-transfers/${id}/${step}`),
    onSuccess: (_d, step) => {
      for (const k of [["transfers"], ["products"], ["product"], ["movements"], ["inventory-summary"], ["dashboard"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(step === "approve" ? "Transfer approved" : step === "dispatch" ? "Dispatched: stock left the sending outlet" : "Received: stock added at this outlet");
    },
    onError: (e) => toast.error(e),
  });

  if (isLoading) return <PageBody><Skeleton className="h-72" /></PageBody>;
  if (error || !t) return <ErrorState error={error} onRetry={() => refetch()} title="Couldn't load this transfer" />;

  const mine = (outletId: string) => !!me && (me.allOutlets || me.outlets.some((o) => o.id === outletId));
  const atSource = mine(t.fromOutlet.id);
  const atDestination = mine(t.toOutlet.id);
  const steps = [
    { key: "created", label: "Requested", at: t.createdAt, by: t.createdBy?.name, done: true, icon: CircleDashed },
    { key: "approved", label: "Approved", at: t.approvedAt, by: t.approvedBy?.name, done: !!t.approvedAt, icon: Check },
    { key: "dispatched", label: "Dispatched", at: t.dispatchedAt, by: t.dispatchedBy?.name, done: !!t.dispatchedAt, icon: Truck },
    { key: "received", label: "Received", at: t.receivedAt, by: t.receivedBy?.name, done: !!t.receivedAt, icon: PackageCheck },
  ];

  return (
    <PageBody className="max-w-[1000px]">
      <Button size="sm" variant="ghost" render={<Link href="/inventory/transfers" />} className="-ml-2">
        <ArrowLeft /> Stock transfers
      </Button>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight tabular">{t.number}</h2>
            <TransferStatusBadge status={t.status} />
          </div>
          <p className="mt-1 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            {t.fromOutlet.name} <ArrowRight className="size-3.5" /> {t.toOutlet.name}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          {t.status === "PENDING" && canApprove && atSource && (
            <Button loading={act.isPending && act.variables === "approve"} onClick={() => act.mutate("approve")}>
              <Check /> Approve
            </Button>
          )}
          {t.status === "APPROVED" && canWrite && atSource && (
            <Button loading={act.isPending && act.variables === "dispatch"} onClick={() => act.mutate("dispatch")}>
              <Truck /> Dispatch
            </Button>
          )}
          {t.status === "DISPATCHED" && canWrite && atDestination && (
            <Button loading={act.isPending && act.variables === "receive"} onClick={() => act.mutate("receive")}>
              <PackageCheck /> Confirm received
            </Button>
          )}
          {["PENDING", "APPROVED", "DISPATCHED"].includes(t.status) && canWrite && (atSource || canApprove) && (
            <Button variant="outline" onClick={() => setCancelling(true)}>
              <X /> Cancel
            </Button>
          )}
        </div>
      </div>
      {t.status === "PENDING" && !canApprove && <p className="mt-3 text-sm text-muted-foreground">Waiting for someone who can approve transfers.</p>}
      {t.status === "DISPATCHED" && !atDestination && <p className="mt-3 text-sm text-muted-foreground">In transit. {t.toOutlet.name} confirms when the goods arrive.</p>}

      <ol className="mt-6 grid gap-3 sm:grid-cols-4" aria-label="Progress">
        {steps.map((s) => (
          <li key={s.key} className={cn("rounded-xl border p-3", s.done ? "bg-card" : "border-dashed text-muted-foreground")}>
            <div className="flex items-center gap-2 text-sm font-medium">
              <s.icon className={cn("size-4", s.done ? "text-primary" : "")} />
              {s.label}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">{s.done && s.at ? `${fmtDateTime(s.at)}${s.by ? ` · ${s.by}` : ""}` : "Not yet"}</div>
          </li>
        ))}
      </ol>
      {t.status === "CANCELLED" && (
        <p className="mt-3 rounded-lg border border-dashed px-3 py-2 text-sm">
          Cancelled {t.cancelledAt ? fmtDateTime(t.cancelledAt) : ""}
          {t.cancelledBy ? ` by ${t.cancelledBy.name}` : ""}: {t.cancelReason}
        </p>
      )}

      <div className="mt-6 grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <SectionCard title="Products">
          <div className="-mx-4 -my-2 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Product</TableHead>
                  <TableHead className="pr-4 text-right">Quantity</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {t.items.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell className="pl-4">
                      <Link href={`/inventory/${i.product.id}`} className="font-medium hover:underline">
                        {i.product.name}
                      </Link>
                      <div className="text-xs text-muted-foreground tabular">{i.product.sku}</div>
                    </TableCell>
                    <TableCell className="pr-4 text-right tabular">
                      {dec(i.quantity).toString()} {i.product.unit}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {t.notes && <p className="mt-4 border-t pt-3 text-sm text-muted-foreground">{t.notes}</p>}
        </SectionCard>
        <SectionCard title="Stock movements">
          {t.movements.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing has moved yet. Stock leaves {t.fromOutlet.name} on dispatch.</p>
          ) : (
            <ul className="grid gap-2 text-sm">
              {t.movements.map((m) => (
                <li key={m.id} className="flex justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block truncate">{m.product.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {MOVEMENT_TYPE_LABEL[m.type]} · {m.outlet.name}
                    </span>
                  </span>
                  <span className={cn("font-medium tabular", dec(m.quantity).isNegative() ? "text-destructive-foreground" : "text-success-foreground")}>
                    {dec(m.quantity).isPositive() ? "+" : ""}
                    {dec(m.quantity).toString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
      <Dialog open={cancelling} onOpenChange={setCancelling}>
        <DialogPopup className="max-w-md">{cancelling && <CancelForm transfer={t} onClose={() => setCancelling(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function CancelForm({ transfer, onClose }: { transfer: TransferRow; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => api.post(`/stock-transfers/${transfer.id}/cancel`, { reason }),
    onSuccess: () => {
      for (const k of [["transfers"], ["products"], ["product"], ["movements"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(`Transfer ${transfer.number} cancelled`);
      onClose();
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Cancel {transfer.number}?</DialogTitle>
        <DialogDescription>
          {transfer.status === "DISPATCHED" ? `The goods are on the way. Cancelling puts them back in ${transfer.fromOutlet.name}'s stock.` : "Nothing has moved yet, so no stock changes."}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-sm font-medium">
          Reason
          <Input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus placeholder="Order changed" />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Keep it</DialogClose>
        <Button variant="destructive" disabled={reason.trim().length < 3} loading={m.isPending} onClick={() => m.mutate()}>
          Cancel transfer
        </Button>
      </DialogFooter>
    </>
  );
}
