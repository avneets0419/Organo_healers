"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { D, dec, formatINR, PAYMENT_METHOD_LABEL, PAYMENT_METHODS, type PaymentMethod } from "@organo/shared";
import { CustomerPicker, VendorPicker, type CustomerOption, type VendorOption } from "@/components/accounting/pickers";
import { MoneyAccountSelect } from "@/components/accounting/money-account-select";
import { OutletField, useNeedsOutletChoice, writeOutlet } from "@/components/common/outlet-field";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, errorMessage } from "@/lib/api";
import { defaultMoneyAccount, useMoneyAccounts, type MoneyRow, type OpenItems } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { ReceiptStatus } from "./receipt-status";

export interface MoneyDialogProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** RECEIVED: from a customer. PAID: to a vendor. */
  direction: "RECEIVED" | "PAID";
  customer?: CustomerOption | null;
  vendor?: VendorOption | null;
  /** Pre-select these documents/bills (e.g. "Pay this bill"). */
  preselect?: string[];
  /** Starting amount, e.g. the balance of the bill being paid. */
  amount?: string;
  onDone?: (p: MoneyRow) => void;
}

export function MoneyDialog(props: MoneyDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-2xl">{props.open && <MoneyForm {...props} />}</DialogPopup>
    </Dialog>
  );
}

const AMOUNT_RE = /^\d*\.?\d{0,2}$/;

function MoneyForm({ direction, customer: c0, vendor: v0, preselect, amount: a0, onOpenChange, onDone }: MoneyDialogProps) {
  const qc = useQueryClient();
  const { data: accounts } = useMoneyAccounts();
  const [customer, setCustomer] = useState<CustomerOption | null>(c0 ?? null);
  const [vendor, setVendor] = useState<VendorOption | null>(v0 ?? null);
  const [method, setMethod] = useState<PaymentMethod>("BANK_TRANSFER");
  const [accountId, setAccountId] = useState<string | null>(null);
  const [amount, setAmount] = useState(a0 && dec(a0).gt(0) ? dec(a0).toFixed(2) : "");
  const [date, setDate] = useState(isoDay());
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  // One key per form: a double click or a retried request records the payment once.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [notify, setNotify] = useState(true);
  const [recorded, setRecorded] = useState<MoneyRow | null>(null);
  const [touchedAlloc, setTouchedAlloc] = useState(false);

  const party = direction === "RECEIVED" ? customer : vendor;
  const open = useQuery({
    queryKey: ["payments", "open-items", direction, party?.id],
    queryFn: () => api.get<OpenItems>("/payments/open-items", direction === "RECEIVED" ? { customerId: party!.id } : { vendorId: party!.id }),
    enabled: !!party,
  });
  const items = useMemo(() => open.data?.items ?? [], [open.data]);

  // Default account follows the method: cash to the cash account, everything else to the main bank.
  // Which outlet's till or bank: the one in view, or the one picked here.
  const [outletPick, setOutletPick] = useState<string | null>(null);
  const needsOutlet = useNeedsOutletChoice();
  const outletId = writeOutlet(outletPick);
  const defaultAccount = useMemo(() => defaultMoneyAccount(accounts ?? [], method, outletId), [accounts, method, outletId]);
  const account = accountId ?? defaultAccount?.id ?? null;

  // Until someone edits allocations by hand, they follow the amount: oldest first (or the preselected ones).
  const autoAlloc = useMemo(() => {
    let left = dec(amount || "0");
    const out: Record<string, string> = {};
    const ordered = preselect?.length ? [...items.filter((i) => preselect.includes(i.id)), ...items.filter((i) => !preselect.includes(i.id))] : items;
    for (const it of ordered) {
      if (left.lte(0)) break;
      const take = D.min(left, dec(it.balance));
      out[it.id] = take.toFixed(2);
      left = left.minus(take);
    }
    return out;
  }, [amount, items, preselect]);
  const allocations = touchedAlloc ? alloc : autoAlloc;
  const allocated = Object.values(allocations).reduce((s, v) => s.plus(dec(v || "0")), new D(0));
  const advance = dec(amount || "0").minus(allocated);

  const setOne = (id: string, v: string) => {
    if (!AMOUNT_RE.test(v)) return;
    setTouchedAlloc(true);
    setAlloc({ ...allocations, [id]: v });
  };
  const toggle = (id: string, balance: string, on: boolean) => {
    setTouchedAlloc(true);
    const next = { ...allocations };
    if (on) next[id] = D.min(dec(balance), D.max(dec(amount || "0").minus(allocated), 0)).toFixed(2);
    else delete next[id];
    setAlloc(next);
  };

  const over = items.some((i) => dec(allocations[i.id] || "0").gt(dec(i.balance)));
  const valid = !!party && !!account && dec(amount || "0").gt(0) && advance.gte(0) && !over && !!date && (!needsOutlet || !!outletId);

  const save = useMutation({
    mutationFn: () =>
      api.post<MoneyRow>("/payments", {
        direction,
        ...(outletId ? { outletId } : {}),
        customerId: direction === "RECEIVED" ? customer?.id : null,
        vendorId: direction === "PAID" ? vendor?.id : null,
        accountId: account,
        amount,
        method,
        reference: reference.trim() || null,
        notes: notes.trim() || null,
        paidAt: date,
        allocations: Object.entries(allocations)
          .filter(([, v]) => dec(v || "0").gt(0))
          .map(([id, v]) => (direction === "RECEIVED" ? { documentId: id, amount: v } : { purchaseBillId: id, amount: v })),
        notifyCustomer: direction === "RECEIVED" && notify,
      }, { idempotencyKey }),
    onSuccess: (p) => {
      for (const k of [["payments"], ["accounting"], ["banking"], ["purchases"], ["documents"], ["vendors"], ["vendor"], ["customer"], ["customers"], ["dashboard"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(`${direction === "RECEIVED" ? "Receipt" : "Payment"} ${p.number} recorded`, advance.gt(0) ? `${formatINR(advance.toFixed(2))} kept as advance` : undefined);
      onDone?.(p);
      if (direction === "RECEIVED" && notify) setRecorded(p);
      else onOpenChange(false);
    },
    onError: (e) => toast.error("Not recorded", errorMessage(e)),
  });

  if (recorded) {
    return (
      <>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle2 className="size-5 text-success-foreground" /> Receipt {recorded.number} recorded
          </DialogTitle>
          <DialogDescription>
            {formatINR(recorded.amount)} from {recorded.customer?.name}
            {advance.gt(0) ? `, ${formatINR(advance.toFixed(2))} kept as advance` : ""}.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="grid gap-2">
          <div className="text-sm font-medium">Receipt to the customer</div>
          <ReceiptStatus paymentId={recorded.id} />
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button />}>Done</DialogClose>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{direction === "RECEIVED" ? "Receive payment" : "Pay vendor"}</DialogTitle>
        <DialogDescription>
          {direction === "RECEIVED" ? "Money in from a customer. Settle one or more invoices; anything left over is kept as an advance." : "Money out to a vendor. Settle one or more bills; anything left over is an advance you can use later."}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        {needsOutlet && (
          <label className="grid gap-1.5 text-sm font-medium">
            Outlet
            <OutletField
              value={outletPick}
              onChange={(id) => {
                setOutletPick(id);
                setAccountId(null);
              }}
              size="default"
              className="w-full"
            />
          </label>
        )}
        {!(direction === "RECEIVED" ? c0 : v0) && (
          <div className="grid gap-1.5 text-sm font-medium">
            {direction === "RECEIVED" ? "Customer" : "Vendor"}
            {direction === "RECEIVED" ? (
              <CustomerPicker value={customer} onChange={(c) => (setCustomer(c), setTouchedAlloc(false), setAlloc({}))} />
            ) : (
              <VendorPicker value={vendor} onChange={(v) => (setVendor(v), setTouchedAlloc(false), setAlloc({}))} />
            )}
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Amount
            <Input nativeInput inputMode="decimal" value={amount} onChange={(e) => AMOUNT_RE.test(e.target.value) && setAmount(e.target.value)} className="text-right tabular" autoFocus placeholder="0.00" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Date
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="tabular" />
          </label>
          <div className="grid gap-1.5 text-sm font-medium">
            Method
            <Select value={method} onValueChange={(v) => setMethod(v as PaymentMethod)}>
              <SelectTrigger aria-label="Method">
                <SelectValue>{(v: string) => PAYMENT_METHOD_LABEL[v as PaymentMethod]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {PAYMENT_METHODS.map((m) => (
                  <SelectItem key={m} value={m}>
                    {PAYMENT_METHOD_LABEL[m]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5 text-sm font-medium">
            {direction === "RECEIVED" ? "Into" : "From"}
            <MoneyAccountSelect value={account} onChange={setAccountId} outletId={outletId} />
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            Reference
            <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="UTR, cheque or UPI ref." />
          </label>
        </div>

        {party && (
          <div className="grid gap-2">
            <div className="flex items-baseline justify-between">
              <h4 className="text-sm font-semibold">{direction === "RECEIVED" ? "Invoices it settles" : "Bills it settles"}</h4>
              {touchedAlloc && (
                <Button size="xs" variant="ghost" onClick={() => setTouchedAlloc(false)}>
                  Oldest first
                </Button>
              )}
            </div>
            {open.isLoading ? (
              <Skeleton className="h-16" />
            ) : items.length === 0 ? (
              <p className="rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">Nothing outstanding. The whole amount is kept as an advance.</p>
            ) : (
              <ul className="grid divide-y rounded-lg border">
                {items.map((it) => {
                  const on = allocations[it.id] !== undefined;
                  return (
                    <li key={it.id} className="grid grid-cols-[auto_1fr_auto] items-center gap-3 px-3 py-2">
                      <Checkbox checked={on} onCheckedChange={(v) => toggle(it.id, it.balance, !!v)} aria-label={`Settle ${it.number}`} />
                      <div className="min-w-0 text-sm">
                        <div className="truncate font-medium tabular">{it.number}</div>
                        <div className="text-xs text-muted-foreground">
                          {fmtDate(it.date)}
                          {it.dueDate && <> · due {fmtDate(it.dueDate)}</>} · {formatINR(it.balance, { alwaysPaise: true })} open
                        </div>
                      </div>
                      <Input
                        size="sm"
                        nativeInput
                        inputMode="decimal"
                        value={allocations[it.id] ?? ""}
                        onChange={(e) => setOne(it.id, e.target.value)}
                        className="w-28 text-right tabular"
                        aria-label={`Amount for ${it.number}`}
                        aria-invalid={dec(allocations[it.id] || "0").gt(dec(it.balance)) || undefined}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
            {(open.data?.advances.length ?? 0) > 0 && (
              <p className="text-xs text-muted-foreground">
                Earlier advance on file: {formatINR(open.data!.advances.reduce((s, a) => s.plus(dec(a.unallocated)), new D(0)).toFixed(2))}. Apply it from the payment&apos;s page.
              </p>
            )}
            <p className="text-right text-sm tabular">
              Settles {formatINR(allocated.toFixed(2), { alwaysPaise: true })}
              {advance.gt(0) && <span className="text-muted-foreground"> · {formatINR(advance.toFixed(2), { alwaysPaise: true })} advance</span>}
              {advance.lt(0) && <span className="text-destructive-foreground"> · {formatINR(advance.abs().toFixed(2), { alwaysPaise: true })} more than the amount</span>}
            </p>
          </div>
        )}

        <label className="grid gap-1.5 text-sm font-medium">
          Note
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
        </label>
        {direction === "RECEIVED" && (
          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={notify} onCheckedChange={(v) => setNotify(!!v)} className="mt-0.5" />
            <span>
              Send the customer a receipt on WhatsApp and email
              <span className="block text-xs text-muted-foreground">One receipt listing each invoice this payment settles. Untick for internal or test entries.</span>
            </span>
          </label>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>
          {direction === "RECEIVED" ? "Record receipt" : "Record payment"}
        </Button>
      </DialogFooter>
    </>
  );
}

export function MoneyDirectionToggle({ value, onChange }: { value: "RECEIVED" | "PAID"; onChange: (v: "RECEIVED" | "PAID") => void }) {
  return (
    <ToggleGroup value={[value]} onValueChange={(v: string[]) => v[0] && onChange(v[0] as "RECEIVED" | "PAID")} variant="outline" size="sm">
      <ToggleGroupItem value="RECEIVED">Received</ToggleGroupItem>
      <ToggleGroupItem value="PAID">Paid</ToggleGroupItem>
    </ToggleGroup>
  );
}
