"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Check, History } from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { D, dec, formatINR } from "@organo/shared";
import { StatusBadge } from "@/components/documents/status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import type { OpenItem, OpenItems } from "@/lib/books";
import { fmtDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { DocumentStatus, PreviousDue } from "@organo/shared";
import { usePos } from "./pos-store";

/**
 * This customer's earlier invoices that still have money owed, from the server
 * (never computed here). Issued invoices and debit notes only: proformas,
 * quotations, unfinalised drafts and cancelled invoices are not receivables.
 * The invoice being billed now is left out. Covers every outlet the user may see.
 */
export function usePreviousPending(opts: { fresh?: boolean } = {}) {
  const { customerId, documentId } = usePos(useShallow((s) => ({ customerId: s.customer.id, documentId: s.documentId })));
  const q = useQuery({
    queryKey: ["payments", "open-items", "RECEIVED", customerId, { exclude: documentId }],
    queryFn: () => api.get<OpenItems>("/payments/open-items", { customerId: customerId!, ...(documentId ? { excludeDocumentId: documentId } : {}), outletId: "all" }),
    enabled: !!customerId,
    staleTime: opts.fresh ? 0 : 15_000,
    refetchOnMount: opts.fresh ? "always" : true,
    // Saving the bill changes the key (it's excluded from then on): keep showing the last list meanwhile.
    // Never another customer's list, though.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[3] === customerId ? keepPreviousData(prev) : undefined),
  });
  const items = (q.data?.items ?? []).filter((i) => i.kind === "document" && dec(i.balance).gt(0));
  const total = items.reduce((s, i) => s.plus(dec(i.balance)), new D(0)).toFixed(2);
  // Only a real answer for this customer and bill may drop invoices from the selection.
  const settled = q.isSuccess && !q.isPlaceholderData && !q.isFetching;
  return { ...q, customerId, items, total, settled };
}

/**
 * "Previous pending ₹5,000 | Add to this invoice?" next to Customise. Off by
 * default; turning it on asks which invoices to add, nothing is added without
 * that choice. Added invoices print on the bill as "previous outstanding" and
 * are offered when collecting payment.
 */
export function PreviousPendingToggle() {
  const { items, total, customerId } = usePreviousPending();
  const { rows, setRows, locked } = usePos(useShallow((s) => ({ rows: s.previousDues, setRows: s.setPreviousDues, locked: s.status === "CONVERTED" || s.status === "CANCELLED" })));
  const [picking, setPicking] = useState(false);
  const selected = rows.map((r) => r.documentId);

  // Shown while the customer owes something, or while the bill still lists earlier invoices (to remove them).
  if (!customerId || (items.length === 0 && rows.length === 0)) return null;
  const on = rows.length > 0;
  const chosen = items.filter((i) => selected.includes(i.id));
  const chosenTotal = chosen.reduce((s, i) => s.plus(dec(i.balance)), new D(0)).toFixed(2);

  const apply = (ids: string[]) => {
    // Invoices already on the bill keep the balance they were added with; new ones take today's.
    const next: PreviousDue[] = [];
    for (const id of ids) {
      const had = rows.find((r) => r.documentId === id);
      const it = items.find((i) => i.id === id);
      if (had) next.push(it ? { ...had, balanceNow: dec(it.balance).toFixed(2) } : had);
      else if (it) next.push({ documentId: it.id, number: it.number, date: it.date, balance: dec(it.balance).toFixed(2), balanceNow: dec(it.balance).toFixed(2) });
    }
    // Already collected ones stay on the bill (not listed in the picker any more).
    for (const r of rows) if (!items.some((i) => i.id === r.documentId) && !next.some((n) => n.documentId === r.documentId) && ids.length) next.push(r);
    setRows(next);
    setPicking(false);
  };

  return (
    <>
      <div
        className={cn(
          "flex h-8 items-center gap-2 rounded-lg border pr-1.5 pl-2.5 text-xs transition-colors",
          on ? "border-primary/50 bg-brand-soft text-primary" : "border-warning/50 bg-warning/8",
        )}
      >
        <button type="button" disabled={locked || items.length === 0} className="flex min-w-0 items-center gap-1.5 text-left" onClick={() => setPicking(true)} title="Choose which earlier invoices to add to this bill">
          <History className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap">
            Previous pending <span className="font-semibold tabular">{formatINR(total)}</span>
          </span>
          <span className="text-muted-foreground max-sm:hidden">|</span>
          <span className={cn("whitespace-nowrap max-sm:hidden", on ? "font-medium" : "text-muted-foreground")}>
            {on ? (
              <span className="inline-flex items-center gap-1">
                <Check className="size-3.5" /> {chosen.length === 0 ? "On this bill" : chosen.length === items.length ? `Added (${formatINR(chosenTotal)})` : `${chosen.length} of ${items.length} added (${formatINR(chosenTotal)})`}
              </span>
            ) : (
              "Add to this invoice?"
            )}
          </span>
        </button>
        <Switch
          checked={on}
          disabled={locked || (!on && items.length === 0)}
          aria-label={on ? "Remove previous pending invoices from this bill" : "Add previous pending invoices to this bill"}
          onCheckedChange={(v) => (v ? setPicking(true) : setRows([]))}
        />
      </div>
      <Dialog open={picking} onOpenChange={setPicking}>
        <DialogPopup className="max-w-2xl">{picking && <PendingPicker items={items} initial={on ? selected : items.map((i) => i.id)} onDone={apply} />}</DialogPopup>
      </Dialog>
    </>
  );
}

function PendingPicker({ items, initial, onDone }: { items: OpenItem[]; initial: string[]; onDone: (ids: string[]) => void }) {
  const [ids, setIds] = useState<string[]>(initial);
  const toggle = (id: string, v: boolean) => setIds((cur) => (v ? [...cur, id] : cur.filter((x) => x !== id)));
  const sum = items.filter((i) => ids.includes(i.id)).reduce((s, i) => s.plus(dec(i.balance)), new D(0)).toFixed(2);
  const outlets = new Set(items.map((i) => i.outletName).filter(Boolean));
  return (
    <>
      <DialogHeader>
        <DialogTitle>Previous pending invoices</DialogTitle>
        <DialogDescription>Tick the invoices to add to this bill. They print under its total as previous outstanding; you enter how much goes to each one when you collect the payment.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[520px] text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="w-10 px-3 py-2" />
                <th className="px-2 py-2 text-left font-medium">Invoice</th>
                <th className="px-2 py-2 text-left font-medium">Date</th>
                <th className="px-2 py-2 text-right font-medium">Amount</th>
                <th className="px-2 py-2 text-right font-medium">Paid</th>
                <th className="px-3 py-2 text-right font-medium">Outstanding</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => {
                const checked = ids.includes(i.id);
                const settled = dec(i.paid ?? "0").plus(dec(i.credited ?? "0"));
                return (
                  <tr key={i.id} className={cn("border-t", checked && "bg-brand-soft/50")}>
                    <td className="px-3 py-2">
                      <Checkbox checked={checked} onCheckedChange={(v) => toggle(i.id, !!v)} aria-label={`Include ${i.number}`} />
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium tabular">{i.number}</span>
                        <StatusBadge status={i.status as DocumentStatus} size="sm" />
                      </div>
                      {outlets.size > 1 && i.outletName && <div className="text-xs text-muted-foreground">{i.outletName}</div>}
                    </td>
                    <td className="px-2 py-2 whitespace-nowrap text-muted-foreground">{fmtDate(i.date)}</td>
                    <td className="px-2 py-2 text-right tabular">{formatINR(i.total)}</td>
                    <td className="px-2 py-2 text-right tabular text-muted-foreground">{settled.gt(0) ? formatINR(settled.toFixed(2)) : "-"}</td>
                    <td className="px-3 py-2 text-right font-medium tabular">{formatINR(i.balance)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Fully paid, cancelled and proforma documents aren&apos;t listed: they have nothing to collect.</p>
      </DialogPanel>
      <DialogFooter className="sm:items-center">
        <span className="mr-auto text-sm">
          Selected: <span className="font-semibold tabular">{formatINR(sum)}</span>
        </span>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button onClick={() => onDone(ids)}>{ids.length ? `Add ${ids.length} invoice${ids.length > 1 ? "s" : ""}` : "Don't add any"}</Button>
      </DialogFooter>
    </>
  );
}
