"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2 } from "lucide-react";
import { useState } from "react";
import { D, dec, DOCUMENT_STATUS_LABEL, formatINR, PAYMENT_METHOD_LABEL, PAYMENT_METHODS, type DocumentStatus, type PaymentMethod } from "@organo/shared";
import { MoneyAccountSelect } from "@/components/accounting/money-account-select";
import { StatusBadge } from "@/components/documents/status-badge";
import { ReceiptStatus } from "@/components/payments/receipt-status";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, ApiClientError } from "@/lib/api";
import { defaultMoneyAccount, useMoneyAccounts, type MoneyRow } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { usePos } from "./pos-store";
import { usePreviousPending } from "./previous-pending";

/** The invoice being billed in the POS, as saved on the server. */
export interface CurrentInvoice {
  id: string;
  number: string;
  grandTotal: string;
  balanceDue: string;
  status: DocumentStatus;
  outletId: string | null;
}

interface Props {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** Null on a proforma: it isn't a bill yet, so only earlier invoices can be paid. */
  current: CurrentInvoice | null;
  customerId: string;
  customerName: string;
  /** Outlet of the sale, when there is no saved invoice to take it from. */
  outletId: string | null;
}

export function CollectPaymentDialog(props: Props) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {/* Mounted per opening: fresh balances and a fresh idempotency key each time. */}
      <DialogPopup className="max-w-xl">{props.open && <CollectForm {...props} />}</DialogPopup>
    </Dialog>
  );
}

const amountOk = (v: string) => /^\d*\.?\d{0,2}$/.test(v);
const amt = (v: string) => (v && v !== "." ? dec(v) : new D(0));

function CollectForm({ current, customerId, customerName, outletId, onOpenChange }: Props) {
  const qc = useQueryClient();
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  // Balances are re-read every time the dialog opens; the server checks them again on save.
  const pending = usePreviousPending({ fresh: true });
  const selected = usePos((s) => s.collectPrevious);
  const setSelected = usePos((s) => s.setCollectPrevious);

  const [includePrevious, setIncludePrevious] = useState(selected.length > 0);
  const [currentAmount, setCurrentAmount] = useState(current && dec(current.balanceDue).gt(0) ? dec(current.balanceDue).toString() : "");
  // Per previous invoice: included or not, and the amount (defaults to its full outstanding).
  const [prev, setPrev] = useState<Record<string, { on: boolean; amount: string | null }>>(() => Object.fromEntries(selected.map((id) => [id, { on: true, amount: null }])));
  const [method, setMethod] = useState<PaymentMethod>("UPI");
  const [reference, setReference] = useState("");
  const [paidAt, setPaidAt] = useState(isoDay());
  const [notify, setNotify] = useState(true);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [done, setDone] = useState<{ payment: MoneyRow; lines: Array<{ number: string; isCurrent: boolean; before: string; amount: string }> } | null>(null);

  const items = pending.items;
  const rows = items.map((i) => {
    const st = prev[i.id];
    const amount = st?.amount ?? dec(i.balance).toString();
    return { item: i, on: !!st?.on, amount };
  });

  // Money goes into the till or bank of the sale's outlet.
  const saleOutlet = current?.outletId ?? outletId ?? rows.find((r) => r.on)?.item.outletId ?? null;
  const accounts = useMoneyAccounts();
  const account = accountId ?? defaultMoneyAccount(accounts.data ?? [], method, saleOutlet)?.id ?? null;

  const lines: Array<{ documentId: string; number: string; isCurrent: boolean; outstanding: string; amount: string }> = [];
  if (current && dec(current.balanceDue).gt(0)) lines.push({ documentId: current.id, number: current.number, isCurrent: true, outstanding: current.balanceDue, amount: currentAmount });
  if (includePrevious) for (const r of rows) if (r.on) lines.push({ documentId: r.item.id, number: r.item.number, isCurrent: false, outstanding: r.item.balance, amount: r.amount });

  const errors = new Map<string, string>();
  for (const l of lines) {
    if (amt(l.amount).gt(dec(l.outstanding))) errors.set(l.documentId, `More than the ${formatINR(l.outstanding)} outstanding`);
  }
  const paying = lines.filter((l) => amt(l.amount).gt(0));
  const total = paying.reduce((s, l) => s.plus(amt(l.amount)), new D(0));
  const previousTotal = paying.filter((l) => !l.isCurrent).reduce((s, l) => s.plus(amt(l.amount)), new D(0));
  const currentPart = paying.find((l) => l.isCurrent);
  const problem = errors.size ? "Fix the highlighted amounts" : total.lte(0) ? "Enter an amount for at least one invoice" : !account ? "Choose the account the money went into" : null;

  const m = useMutation({
    mutationFn: () =>
      api.post<MoneyRow>(
        "/payments",
        {
          direction: "RECEIVED",
          customerId,
          ...(saleOutlet ? { outletId: saleOutlet } : {}),
          accountId: account,
          amount: total.toFixed(2),
          method,
          reference: reference.trim() || null,
          paidAt,
          // One payment, split invoice by invoice. Every rupee is allocated: nothing turns into an advance.
          allocations: paying.map((l) => ({ documentId: l.documentId, amount: amt(l.amount).toFixed(2) })),
          keepAdvance: false,
          notifyCustomer: notify,
        },
        { idempotencyKey },
      ),
    onSuccess: (payment) => {
      for (const k of [["documents"], ["document"], ["customers"], ["customer"], ["dashboard"], ["activities"], ["banking"], ["accounting"], ["payments"], ["reports"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(`${formatINR(total.toFixed(2))} recorded`, paying.length > 1 ? `Split across ${paying.length} invoices` : paying[0]?.number);
      // The earlier invoices are settled (or partly): the POS stops offering them for this sale.
      const paidPrev = new Set(paying.filter((l) => !l.isCurrent).map((l) => l.documentId));
      setSelected(usePos.getState().collectPrevious.filter((id) => !paidPrev.has(id)));
      setDone({ payment, lines: paying.map((l) => ({ number: l.number, isCurrent: l.isCurrent, before: l.outstanding, amount: amt(l.amount).toFixed(2) })) });
    },
    onError: (e) => {
      // Someone else may have taken a payment on one of these invoices meanwhile: show the new balances.
      if (e instanceof ApiClientError && e.status < 500) void pending.refetch();
      toast.error(e);
    },
  });

  if (done) return <Success done={done} onClose={() => onOpenChange(false)} />;

  const setRow = (id: string, patch: Partial<{ on: boolean; amount: string | null }>) => setPrev((p) => ({ ...p, [id]: { on: p[id]?.on ?? false, amount: p[id]?.amount ?? null, ...patch } }));

  return (
    <>
      <DialogHeader>
        <DialogTitle>Collect payment</DialogTitle>
        <DialogDescription>{customerName}. One payment, split across the invoices below.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <section className="grid gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Current invoice</h3>
          {current ? (
            <div className="grid gap-2 rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="flex items-center gap-2">
                  <span className="font-semibold tabular">{current.number}</span>
                  <StatusBadge status={current.status} size="sm" />
                </span>
                <span className="text-muted-foreground">
                  Total <span className="tabular text-foreground">{formatINR(current.grandTotal)}</span>
                  {dec(current.balanceDue).lt(dec(current.grandTotal)) && (
                    <>
                      {" "}
                      · Outstanding <span className="tabular text-foreground">{formatINR(current.balanceDue)}</span>
                    </>
                  )}
                </span>
              </div>
              {dec(current.balanceDue).gt(0) ? (
                <AmountField label="Amount received" value={currentAmount} onChange={setCurrentAmount} outstanding={current.balanceDue} error={errors.get(current.id)} />
              ) : (
                <p className="text-sm text-muted-foreground">Already fully paid.</p>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">A proforma isn&apos;t a bill, so it can&apos;t take a payment. Convert it to an invoice first; earlier invoices can still be paid here.</p>
          )}
        </section>

        {(items.length > 0 || pending.isLoading) && (
          <section className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Include previous pending payments?</h3>
              <ToggleGroup value={[includePrevious ? "yes" : "no"]} onValueChange={(v: string[]) => v[0] && setIncludePrevious(v[0] === "yes")} variant="outline" size="sm">
                <ToggleGroupItem value="yes" className="data-pressed:border-primary/60 data-pressed:bg-brand-soft data-pressed:text-primary">
                  Yes
                </ToggleGroupItem>
                <ToggleGroupItem value="no">No</ToggleGroupItem>
              </ToggleGroup>
            </div>
            {pending.isLoading ? (
              <Skeleton className="h-16" />
            ) : includePrevious ? (
              <ul className="grid gap-2">
                {rows.map(({ item, on, amount }) => (
                  <li key={item.id} className={cn("grid gap-2 rounded-lg border p-3", on ? "border-primary/40" : "opacity-80")}>
                    <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span className="flex items-center gap-2">
                        <Checkbox checked={on} onCheckedChange={(v) => setRow(item.id, { on: !!v })} />
                        <span className="font-medium tabular">{item.number}</span>
                        <span className="text-xs text-muted-foreground">{fmtDate(item.date)}</span>
                        {item.outletName && item.outletId !== saleOutlet && <span className="text-xs text-muted-foreground">· {item.outletName}</span>}
                      </span>
                      <span className="text-muted-foreground">
                        Outstanding <span className="font-medium tabular text-foreground">{formatINR(item.balance)}</span>
                      </span>
                    </label>
                    {on && <AmountField label="Amount received" value={amount} onChange={(v) => setRow(item.id, { amount: v })} outstanding={item.balance} error={errors.get(item.id)} />}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                {items.length} earlier invoice{items.length > 1 ? "s" : ""} with {formatINR(pending.total)} outstanding will stay as they are.
              </p>
            )}
          </section>
        )}

        <section className="grid gap-3 border-t pt-3">
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5 text-sm font-medium">
              Payment mode
              <Select value={method} onValueChange={(v) => (setMethod(v as PaymentMethod), setAccountId(null))}>
                <SelectTrigger>
                  <SelectValue>{(v: string) => PAYMENT_METHOD_LABEL[v as PaymentMethod]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {PAYMENT_METHODS.map((pm) => (
                    <SelectItem key={pm} value={pm}>
                      {PAYMENT_METHOD_LABEL[pm]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Reference
              <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder={method === "CASH" ? "Optional" : method === "CHEQUE" ? "Cheque no." : "UTR / txn id"} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Received into
              <MoneyAccountSelect value={account} onChange={setAccountId} outletId={saleOutlet ?? undefined} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Date
              <Input type="date" nativeInput value={paidAt} max={isoDay()} onChange={(e) => e.target.value && setPaidAt(e.target.value)} />
            </label>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={notify} onCheckedChange={(v) => setNotify(!!v)} className="mt-0.5" />
            <span>
              Send the customer one receipt on WhatsApp and email
              <span className="block text-xs text-muted-foreground">Lists each invoice and what&apos;s left on it. Sent after the payment is saved.</span>
            </span>
          </label>
        </section>

        <section className="grid gap-1 rounded-lg bg-muted/50 p-3 text-sm" aria-label="Allocation summary">
          {currentPart && (
            <div className="flex justify-between">
              <span>Current invoice {currentPart.number}</span>
              <span className="tabular">{formatINR(amt(currentPart.amount).toFixed(2))}</span>
            </div>
          )}
          {paying
            .filter((l) => !l.isCurrent)
            .map((l) => (
              <div key={l.documentId} className="flex justify-between">
                <span>Previous invoice {l.number}</span>
                <span className="tabular">{formatINR(amt(l.amount).toFixed(2))}</span>
              </div>
            ))}
          {previousTotal.gt(0) && currentPart && (
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>Previous invoices together</span>
              <span className="tabular">{formatINR(previousTotal.toFixed(2))}</span>
            </div>
          )}
          <div className="mt-1 flex justify-between border-t pt-1.5 font-semibold">
            <span>Total payment received</span>
            <span className="tabular">{formatINR(total.toFixed(2))}</span>
          </div>
        </section>
      </DialogPanel>
      <DialogFooter className="sm:items-center">
        {problem && total.gt(0) && <span className="mr-auto text-xs text-destructive-foreground">{problem}</span>}
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!!problem} loading={m.isPending} onClick={() => m.mutate()}>
          Record {total.gt(0) ? formatINR(total.toFixed(2)) : "payment"}
        </Button>
      </DialogFooter>
    </>
  );
}

function AmountField({ label, value, onChange, outstanding, error }: { label: string; value: string; onChange: (v: string) => void; outstanding: string; error?: string }) {
  const left = dec(outstanding).minus(amt(value));
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <span className="shrink-0 text-muted-foreground sm:w-32">
            <span className="sm:hidden">Amount</span>
            <span className="max-sm:hidden">{label}</span>
          </span>
          <Input
            nativeInput
            inputMode="decimal"
            value={value}
            placeholder="0"
            onChange={(e) => amountOk(e.target.value) && onChange(e.target.value)}
            aria-invalid={!!error || undefined}
            className="tabular"
          />
        </label>
        <Button size="xs" variant="ghost" onClick={() => onChange(dec(outstanding).toString())}>
          Full
        </Button>
        <Button size="xs" variant="ghost" onClick={() => onChange("")}>
          None
        </Button>
      </div>
      {error ? (
        <p className="text-xs text-destructive-foreground">{error}</p>
      ) : amt(value).gt(0) && left.gt(0) ? (
        <p className="text-xs text-muted-foreground">{formatINR(left.toFixed(2))} will remain due.</p>
      ) : null}
    </div>
  );
}

function Success({ done, onClose }: { done: { payment: MoneyRow; lines: Array<{ number: string; isCurrent: boolean; before: string; amount: string }> }; onClose: () => void }) {
  // Status and balance as the server saved them, not as this screen expected.
  const byNumber = new Map(done.payment.allocations.map((a) => [a.document?.number, a.document]));
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <CheckCircle2 className="size-5 text-success-foreground" /> Payment recorded
        </DialogTitle>
        <DialogDescription>
          {formatINR(done.payment.amount)} received{done.payment.number ? ` (${done.payment.number})` : ""}, as one payment.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[420px] text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Invoice</th>
                <th className="px-2 py-2 text-right font-medium">Before</th>
                <th className="px-2 py-2 text-right font-medium">Allocated</th>
                <th className="px-2 py-2 text-right font-medium">Still due</th>
                <th className="px-3 py-2 text-left font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {done.lines.map((l) => {
                const d = byNumber.get(l.number);
                const after = d?.balanceDue ?? dec(l.before).minus(l.amount).toFixed(2);
                const status = (d?.status ?? (dec(after).lte(0) ? "PAID" : "PARTIALLY_PAID")) as DocumentStatus;
                return (
                  <tr key={l.number} className="border-t">
                    <td className="px-3 py-2">
                      <div className="font-medium tabular">{l.number}</div>
                      <div className="text-xs text-muted-foreground">{l.isCurrent ? "Current invoice" : "Previous invoice"}</div>
                    </td>
                    <td className="px-2 py-2 text-right tabular text-muted-foreground">{formatINR(l.before)}</td>
                    <td className="px-2 py-2 text-right tabular">{formatINR(l.amount)}</td>
                    <td className="px-2 py-2 text-right tabular">{dec(after).lte(0) ? "-" : formatINR(after)}</td>
                    <td className="px-3 py-2">
                      <StatusBadge status={status} size="sm" />
                      <span className="sr-only">{DOCUMENT_STATUS_LABEL[status]}</span>
                    </td>
                  </tr>
                );
              })}
              <tr className="border-t bg-muted/30 font-semibold">
                <td className="px-3 py-2">Total received</td>
                <td />
                <td className="px-2 py-2 text-right tabular">{formatINR(done.payment.amount)}</td>
                <td colSpan={2} />
              </tr>
            </tbody>
          </table>
        </div>
        <div className="grid gap-2">
          <div className="text-sm font-medium">Receipt to the customer</div>
          <ReceiptStatus paymentId={done.payment.id} />
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button onClick={onClose}>Done</Button>
      </DialogFooter>
    </>
  );
}
