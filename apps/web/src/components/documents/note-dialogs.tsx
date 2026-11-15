"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { dec, formatINR, GST_RATES } from "@organo/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import type { DocumentDetail } from "@/lib/types";

function useNoteMutation(doc: DocumentDetail, kind: "credit-note" | "debit-note", onDone: () => void) {
  const qc = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: (body: object) => api.post<DocumentDetail>(`/documents/${doc.id}/${kind}`, body),
    onSuccess: (note) => {
      for (const k of [["document"], ["documents"], ["customer"], ["customers"], ["dashboard"], ["activities"], ["accounting"], ["inventory"], ["products"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(`${note.number} issued against ${doc.number}`);
      onDone();
      router.push(`/invoices/${note.id}`);
    },
    onError: (e) => toast.error(e),
  });
}

/** Credit note: pick how many of each line came back or are being credited. */
export function CreditNoteDialog({ doc, open, onOpenChange }: { doc: DocumentDetail; open: boolean; onOpenChange: (v: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">{open && <CreditNoteForm doc={doc} onClose={() => onOpenChange(false)} />}</DialogPopup>
    </Dialog>
  );
}

function CreditNoteForm({ doc, onClose }: { doc: DocumentDetail; onClose: () => void }) {
  const items = doc.groups.flatMap((g) => g.items);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(isoDay());
  const m = useNoteMutation(doc, "credit-note", onClose);
  const lines = items
    .map((it) => ({ itemId: it.id, quantity: qty[it.id] ?? "" }))
    .filter((l) => l.quantity && dec(l.quantity).gt(0));
  const over = items.some((it) => qty[it.id] && dec(qty[it.id]!).gt(it.quantity));
  const estimate = items.reduce((s, it) => {
    const q = qty[it.id];
    if (!q || dec(it.quantity).isZero()) return s;
    return s.plus(dec(it.total).div(it.quantity).mul(q));
  }, dec(0));
  return (
    <>
      <DialogHeader>
        <DialogTitle>Credit note for {doc.number}</DialogTitle>
        <DialogDescription>For goods returned or an overcharge. Returned stock comes back, and the books reverse the sale and its tax for these lines.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <div className="grid gap-2">
          <div className="grid grid-cols-[1fr_5rem_6rem] gap-2 text-xs font-medium text-muted-foreground">
            <span>Item</span>
            <span className="text-right">Billed</span>
            <span className="text-right">Credit qty</span>
          </div>
          {items.map((it) => (
            <div key={it.id} className="grid grid-cols-[1fr_5rem_6rem] items-center gap-2 text-sm">
              <span className="min-w-0 truncate">{it.name}</span>
              <span className="text-right tabular text-muted-foreground">
                {dec(it.quantity).toString()} {it.unit ?? ""}
              </span>
              <Input
                nativeInput
                inputMode="decimal"
                value={qty[it.id] ?? ""}
                placeholder="0"
                aria-label={`Credit quantity for ${it.name}`}
                aria-invalid={(qty[it.id] && dec(qty[it.id]!).gt(it.quantity)) || undefined}
                onChange={(e) => /^\d*\.?\d{0,3}$/.test(e.target.value) && setQty((p) => ({ ...p, [it.id]: e.target.value }))}
                className="text-right tabular"
              />
            </div>
          ))}
          <Button
            size="xs"
            variant="ghost"
            className="justify-self-start"
            onClick={() => setQty(Object.fromEntries(items.map((it) => [it.id, dec(it.quantity).toString()])))}
          >
            Credit everything
          </Button>
        </div>
        <div className="grid grid-cols-[10rem_1fr] gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Date
            <Input type="date" nativeInput value={date} max={isoDay()} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Reason
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Damaged in transit" />
          </label>
        </div>
        {lines.length > 0 && !over && <p className="text-sm text-muted-foreground">About {formatINR(estimate.toFixed(2))} will be credited (final figure includes discounts and tax).</p>}
        {over && <p className="text-xs text-destructive-foreground">You can&apos;t credit more than was billed.</p>}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button
          disabled={!lines.length || over || reason.trim().length < 3}
          loading={m.isPending}
          onClick={() => m.mutate({ date: new Date(`${date}T12:00:00+05:30`), reason: reason.trim(), lines })}
        >
          Issue credit note
        </Button>
      </DialogFooter>
    </>
  );
}

/** Debit note: an extra charge billed after the invoice (freight, a price revision). */
export function DebitNoteDialog({ doc, open, onOpenChange }: { doc: DocumentDetail; open: boolean; onOpenChange: (v: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">{open && <DebitNoteForm doc={doc} onClose={() => onOpenChange(false)} />}</DialogPopup>
    </Dialog>
  );
}

function DebitNoteForm({ doc, onClose }: { doc: DocumentDetail; onClose: () => void }) {
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [taxRate, setTaxRate] = useState("18");
  const [date, setDate] = useState(isoDay());
  const [reason, setReason] = useState("");
  const m = useNoteMutation(doc, "debit-note", onClose);
  const valid = description.trim() && amount && dec(amount).gt(0);
  const total = valid ? dec(amount).mul(dec(taxRate).div(100).plus(1)) : null;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Debit note for {doc.number}</DialogTitle>
        <DialogDescription>Bill the customer for something extra after the invoice. It is due like an invoice.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <label className="grid gap-1.5 text-sm font-medium">
          What for
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Freight charges" autoFocus />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Amount before tax (₹)
            <Input nativeInput inputMode="decimal" value={amount} onChange={(e) => /^\d*\.?\d{0,2}$/.test(e.target.value) && setAmount(e.target.value)} className="tabular" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            GST
            <Select value={taxRate} onValueChange={(v) => setTaxRate(v as string)}>
              <SelectTrigger>
                <SelectValue>{(v: string) => `${v}%`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {GST_RATES.map((r) => (
                  <SelectItem key={r} value={String(r)}>
                    {r}%
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Date
          <Input type="date" nativeInput value={date} max={isoDay()} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Note (optional)
          <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        {total && <p className="text-sm text-muted-foreground">Total with tax: <span className="font-medium text-foreground tabular">{formatINR(total.toFixed(2))}</span></p>}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button
          disabled={!valid}
          loading={m.isPending}
          onClick={() => m.mutate({ date: new Date(`${date}T12:00:00+05:30`), description: description.trim(), amount, taxRate, reason: reason.trim() || null })}
        >
          Issue debit note
        </Button>
      </DialogFooter>
    </>
  );
}
