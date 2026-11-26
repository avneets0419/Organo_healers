"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowLeft, ArrowUpRight, Ban } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { D, dec, formatINR, PAYMENT_METHOD_LABEL } from "@organo/shared";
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
import { usePageTitle } from "@/hooks/use-page-title";
import { useCan } from "@/hooks/use-me";
import { fmtAmount } from "@/lib/accounting";
import { api, errorMessage, type PageMeta } from "@/lib/api";
import type { MoneyRow, OpenItems } from "@/lib/books";
import { fmtDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { MoneyDialog } from "./money-dialog";
import { ReceiptStatus } from "./receipt-status";

export function PaymentsView() {
  const router = useRouter();
  const canPurchases = useCan("purchases:write");
  const [direction, setDirection] = useState<"ALL" | "RECEIVED" | "PAID">("ALL");
  const [page, setPage] = useState(1);
  const [dialog, setDialog] = useState<"RECEIVED" | "PAID" | null>(null);
  const query = useQuery({
    queryKey: ["payments", "list", direction, page],
    queryFn: () => api.page<MoneyRow, PageMeta & { sum: string }>("/payments", { direction: direction === "ALL" ? undefined : direction, page, pageSize: 30 }),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.data ?? [];

  return (
    <PageBody>
      <PageHeader
        title="Payments & receipts"
        description="Money received from customers and paid to vendors. One payment can settle several invoices or bills; what's left is an advance."
        actions={
          <>
            <Button size="sm" variant="outline" onClick={() => setDialog("RECEIVED")}>
              <ArrowDownLeft /> Receive payment
            </Button>
            {canPurchases && (
              <Button size="sm" onClick={() => setDialog("PAID")}>
                <ArrowUpRight /> Pay vendor
              </Button>
            )}
          </>
        }
      />
      <Tabs value={direction} onValueChange={(v) => (setDirection(v as typeof direction), setPage(1))} className="mt-5">
        <TabsList>
          <TabsTab value="ALL">All</TabsTab>
          <TabsTab value="RECEIVED">Received</TabsTab>
          <TabsTab value="PAID">Paid</TabsTab>
        </TabsList>
      </Tabs>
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
              <EmptyTitle>No payments yet</EmptyTitle>
              <EmptyDescription>Receipts recorded on invoices and payments to vendors appear here.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[820px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead>Payment</TableHead>
                <TableHead>From / to</TableHead>
                <TableHead>Settles</TableHead>
                <TableHead className="text-right">In</TableHead>
                <TableHead className="text-right">Out</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((p) => {
                const allocated = p.allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0));
                const advance = dec(p.amount).minus(allocated);
                const party = p.customer ?? p.vendor;
                return (
                  <TableRow key={p.id} className="cursor-pointer" onClick={() => router.push(`/payments/${p.id}`)}>
                    <TableCell className="tabular">{fmtDate(p.paidAt)}</TableCell>
                    <TableCell>
                      <Link href={`/payments/${p.id}`} className="font-medium tabular hover:underline" onClick={(e) => e.stopPropagation()}>
                        {p.number ?? "Payment"}
                      </Link>
                      <div className="text-xs text-muted-foreground">
                        {PAYMENT_METHOD_LABEL[p.method]}
                        {p.account && ` · ${p.account.name}`}
                        {p.reference && ` · ${p.reference}`}
                      </div>
                    </TableCell>
                    <TableCell>{party?.name ?? "-"}</TableCell>
                    <TableCell className="max-w-0">
                      <div className="truncate text-sm">
                        {p.allocations.map((a) => a.document?.number ?? a.purchaseBill?.vendorInvoiceNumber ?? a.purchaseBill?.number).join(", ")}
                        {advance.gt(0) && <span className="text-muted-foreground">{p.allocations.length ? " + " : ""}advance {formatINR(advance.toFixed(2))}</span>}
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular text-success-foreground">{p.direction === "RECEIVED" ? fmtAmount(p.amount) : ""}</TableCell>
                    <TableCell className="text-right tabular">{p.direction === "PAID" ? fmtAmount(p.amount) : ""}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
      <div className="mt-3">
        <PaginationBar meta={query.data?.meta} onPage={setPage} />
      </div>
      {dialog && <MoneyDialog open onOpenChange={(o) => !o && setDialog(null)} direction={dialog} onDone={(p) => router.push(`/payments/${p.id}`)} />}
    </PageBody>
  );
}

export function PaymentDetail({ id }: { id: string }) {
  const qc = useQueryClient();
  const canWrite = useCan("payments:write");
  const [voiding, setVoiding] = useState(false);
  const p = useQuery({ queryKey: ["payments", id], queryFn: () => api.get<MoneyRow & { posting: { id: string; number: string } | null }>(`/payments/${id}`) });
  usePageTitle(p.data?.number ?? "Payment");
  const party = p.data?.customer ?? p.data?.vendor ?? null;
  const open = useQuery({
    queryKey: ["payments", "open-items", p.data?.direction, party?.id],
    queryFn: () => api.get<OpenItems>("/payments/open-items", p.data!.customer ? { customerId: p.data!.customer.id } : { vendorId: p.data!.vendor!.id }),
    enabled: !!party && !p.data?.voidedAt,
  });
  const [apply, setApply] = useState<Record<string, string>>({});
  const allocate = useMutation({
    mutationFn: () =>
      api.post(`/payments/${id}/allocate`, {
        allocations: Object.entries(apply)
          .filter(([, v]) => dec(v || "0").gt(0))
          .map(([docId, amount]) => (p.data!.customer ? { documentId: docId, amount } : { purchaseBillId: docId, amount })),
      }),
    onSuccess: () => {
      for (const k of [["payments"], ["documents"], ["purchases"], ["customer"], ["vendor"]]) qc.invalidateQueries({ queryKey: k });
      setApply({});
      toast.success("Advance applied");
    },
    onError: (e) => toast.error(e),
  });

  if (p.error) return <PageBody><ErrorState error={p.error} onRetry={() => p.refetch()} /></PageBody>;
  if (!p.data) return <PageBody><Skeleton className="h-64" /></PageBody>;
  const pay = p.data;
  const allocated = pay.allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0));
  const unallocated = dec(pay.amount).minus(allocated);
  const applying = Object.values(apply).reduce((s, v) => s.plus(dec(v || "0")), new D(0));

  return (
    <PageBody className="max-w-[900px]">
      <Link href="/payments" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Payments & receipts
      </Link>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight tabular">{pay.number ?? "Payment"}</h2>
            {pay.voidedAt && <Badge variant="secondary">Voided</Badge>}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {pay.direction === "RECEIVED" ? "Received from " : "Paid to "}
            {party && (
              <Link href={pay.customer ? `/customers/${party.id}` : `/vendors/${party.id}`} className="font-medium text-foreground hover:underline">
                {party.name}
              </Link>
            )}{" "}
            · {fmtDate(pay.paidAt)} · {PAYMENT_METHOD_LABEL[pay.method]}
            {pay.account && ` · ${pay.direction === "RECEIVED" ? "into" : "from"} ${pay.account.name}`}
            {pay.reference && ` · ${pay.reference}`}
          </p>
        </div>
        {canWrite && !pay.voidedAt && (
          <Button size="sm" variant="ghost" onClick={() => setVoiding(true)}>
            <Ban /> Void
          </Button>
        )}
      </div>
      <p className="mt-4 text-3xl font-semibold tracking-tight tabular">{formatINR(pay.amount, { alwaysPaise: true })}</p>
      <p className="mt-1 text-sm text-muted-foreground">
        {pay.posting ? (
          <>
            In the books as{" "}
            <Link href={`/accounting/journals/${pay.posting.id}`} className="tabular hover:underline">
              {pay.posting.number}
            </Link>
          </>
        ) : pay.voidedAt ? (
          "Voided: its entry was reversed"
        ) : (
          "Before the books start: part of the opening balances"
        )}
        {pay.recordedBy && ` · recorded by ${pay.recordedBy.name}`}
      </p>

      <section className="mt-6">
        <h3 className="text-sm font-semibold">Settles</h3>
        <ul className="mt-2 grid divide-y rounded-lg border bg-card text-sm">
          {pay.allocations.map((a) => (
            <li key={a.id} className="flex justify-between gap-3 px-3 py-2">
              {a.document ? (
                <Link href={`/invoices/${a.document.id}`} className="tabular hover:underline">
                  {a.document.number}
                </Link>
              ) : a.purchaseBill ? (
                <Link href={`/purchases/${a.purchaseBill.id}`} className="tabular hover:underline">
                  {a.purchaseBill.vendorInvoiceNumber ?? a.purchaseBill.number}
                </Link>
              ) : null}
              <span className="tabular">{fmtAmount(a.amount)}</span>
            </li>
          ))}
          <li className={cn("flex justify-between gap-3 px-3 py-2", unallocated.gt(0) ? "font-medium" : "text-muted-foreground")}>
            <span>Advance (not yet applied)</span>
            <span className="tabular">{formatINR(unallocated.toFixed(2), { alwaysPaise: true })}</span>
          </li>
        </ul>
      </section>

      {canWrite && !pay.voidedAt && unallocated.gt(0) && (open.data?.items.length ?? 0) > 0 && (
        <section className="mt-6">
          <h3 className="text-sm font-semibold">Apply the advance</h3>
          <p className="mt-0.5 text-sm text-muted-foreground">Moves no money: it records which {pay.customer ? "invoices" : "bills"} the advance pays for.</p>
          <ul className="mt-2 grid divide-y rounded-lg border bg-card">
            {open.data!.items.map((it) => (
              <li key={it.id} className="grid grid-cols-[1fr_7rem] items-center gap-3 px-3 py-2 text-sm">
                <span>
                  <span className="font-medium tabular">{it.number}</span>{" "}
                  <span className="text-muted-foreground">
                    {fmtDate(it.date)} · {formatINR(it.balance)} open
                  </span>
                </span>
                <Input size="sm" nativeInput inputMode="decimal" value={apply[it.id] ?? ""} onChange={(e) => /^\d*\.?\d{0,2}$/.test(e.target.value) && setApply({ ...apply, [it.id]: e.target.value })} placeholder="0.00" className="text-right tabular" aria-label={`Apply to ${it.number}`} />
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center justify-end gap-3">
            {applying.gt(unallocated) && <span className="text-sm text-destructive-foreground">More than the advance</span>}
            <Button size="sm" disabled={applying.lte(0) || applying.gt(unallocated)} loading={allocate.isPending} onClick={() => allocate.mutate()}>
              Apply {formatINR(applying.toFixed(2))}
            </Button>
          </div>
        </section>
      )}
      {pay.direction === "RECEIVED" && pay.customer && (
        <section className="mt-6">
          <h3 className="text-sm font-semibold">Receipt to the customer</h3>
          <div className="mt-2 rounded-lg border bg-card px-3 py-3">
            <ReceiptStatus paymentId={pay.id} />
          </div>
        </section>
      )}
      {pay.notes && <p className="mt-6 whitespace-pre-line text-sm text-muted-foreground">{pay.notes}</p>}

      <Dialog open={voiding} onOpenChange={setVoiding}>
        <DialogPopup className="max-w-md">{voiding && <VoidForm id={id} onClose={() => setVoiding(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function VoidForm({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => api.post(`/payments/${id}/void`, { reason: reason.trim() }),
    onSuccess: () => {
      for (const k of [["payments"], ["documents"], ["document"], ["purchases"], ["accounting"], ["customer"], ["vendor"], ["banking"]]) qc.invalidateQueries({ queryKey: k });
      toast.success("Payment voided");
      onClose();
    },
    onError: (e) => toast.error("Not voided", errorMessage(e)),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Void this payment?</DialogTitle>
        <DialogDescription>Its entry is reversed and the invoices or bills it settled are open again. It stays on record, marked voided.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-sm font-medium">
          Reason
          <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Cheque bounced, entered twice…" autoFocus />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Keep it</DialogClose>
        <Button variant="destructive" disabled={!reason.trim()} loading={m.isPending} onClick={() => m.mutate()}>
          Void payment
        </Button>
      </DialogFooter>
    </>
  );
}
