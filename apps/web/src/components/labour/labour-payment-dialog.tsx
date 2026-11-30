"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { D, dec, formatINR, LABOUR_PAYMENT_METHODS, PAYMENT_METHOD_LABEL, type PaymentMethod } from "@organo/shared";
import { MoneyAccountSelect } from "@/components/accounting/money-account-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { defaultMoneyAccount, useMoneyAccounts } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import type { Due, LabourWorker, OpenAdvance } from "@/lib/labour";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

export type PayMode = "WAGE" | "ADVANCE" | "RECOVER";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Fixed worker (profile, job), or null to choose one here. */
  worker: Pick<LabourWorker, "id" | "name" | "code" | "outletId"> | null;
  mode?: PayMode;
  /** Pre-tick these dues (payroll or job-line ids). */
  preselect?: string[];
}

export function LabourPaymentDialog(props: Props) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl">{props.open && <PaymentForm {...props} />}</DialogPopup>
    </Dialog>
  );
}

const amountOk = (v: string) => /^\d*\.?\d{0,2}$/.test(v);
const amt = (v: string) => (v && v !== "." ? dec(v) : new D(0));

function PaymentForm({ worker: fixed, mode: initialMode = "WAGE", preselect = [], onOpenChange }: Props) {
  const qc = useQueryClient();
  const { current } = useOutlet();
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [mode, setMode] = useState<PayMode>(initialMode);
  const [workerId, setWorkerId] = useState<string | null>(fixed?.id ?? null);
  const workers = useQuery({
    queryKey: ["labour", "workers", "picker"],
    queryFn: () => api.page<LabourWorker>("/labour/workers", { active: "all", pageSize: 200 }),
    enabled: !fixed,
  });
  const worker = fixed ?? workers.data?.data.find((w) => w.id === workerId) ?? null;
  const dues = useQuery({
    queryKey: ["labour", "dues", workerId],
    queryFn: () => api.get<{ dues: Due[]; advances: OpenAdvance[] }>(`/labour/workers/${workerId}/dues`),
    enabled: !!workerId,
  });
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);
  // First load: tick the preselected dues (or all of them) at their full outstanding.
  if (dues.data && !touched && mode !== "ADVANCE") {
    const wanted = preselect.length ? dues.data.dues.filter((d) => preselect.includes(d.id)) : dues.data.dues;
    setPicked(Object.fromEntries(wanted.map((d) => [d.id, dec(d.outstanding).toString()])));
    setTouched(true);
  }
  const [advance, setAdvance] = useState("");
  const [method, setMethod] = useState<PaymentMethod>("CASH");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [paidAt, setPaidAt] = useState(isoDay());
  const [accountId, setAccountId] = useState<string | null>(null);
  const outletId = current?.id ?? worker?.outletId ?? null;
  const accounts = useMoneyAccounts();
  const account = accountId ?? defaultMoneyAccount(accounts.data ?? [], method, outletId)?.id ?? null;

  const lines = (dues.data?.dues ?? []).filter((d) => picked[d.id] !== undefined);
  const total = mode === "ADVANCE" ? amt(advance) : lines.reduce((s, d) => s.plus(amt(picked[d.id]!)), new D(0));
  const over = lines.find((d) => amt(picked[d.id]!).gt(dec(d.outstanding)));
  const advanceOpen = (dues.data?.advances ?? []).reduce((s, a) => s.plus(dec(a.outstanding)), new D(0));
  const problem = !worker
    ? "Choose the worker"
    : over
      ? `More than the ${formatINR(over.outstanding)} owed on ${over.number}`
      : total.lte(0)
        ? mode === "ADVANCE"
          ? "Enter the advance"
          : "Tick the wages being settled"
        : mode === "RECOVER" && total.gt(advanceOpen)
          ? `Only ${formatINR(advanceOpen.toFixed(2))} of advances is still to be recovered`
          : mode !== "RECOVER" && !account
            ? "Choose the cash or bank account"
            : null;

  const allocations = lines.filter((d) => amt(picked[d.id]!).gt(0)).map((d) => ({ [d.kind === "payroll" ? "payrollId" : "jobWorkerId"]: d.id, amount: amt(picked[d.id]!).toFixed(2) }));
  const m = useMutation({
    mutationFn: () =>
      mode === "RECOVER"
        ? api.post(`/labour/workers/${worker!.id}/recover-advance`, { allocations })
        : api.post(
            "/labour/payments",
            { kind: mode, workerId: worker!.id, outletId, accountId: account, amount: total.toFixed(2), method, reference: reference.trim() || null, notes: notes.trim() || null, paidAt, allocations: mode === "WAGE" ? allocations : [] },
            { idempotencyKey },
          ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["labour"] });
      qc.invalidateQueries({ queryKey: ["banking"] });
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(mode === "RECOVER" ? `${formatINR(total.toFixed(2))} of advance recovered from wages` : mode === "ADVANCE" ? `Advance of ${formatINR(total.toFixed(2))} recorded` : `${formatINR(total.toFixed(2))} paid to ${worker!.name}`);
      onOpenChange(false);
    },
    onError: (e) => toast.error(e),
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{mode === "RECOVER" ? "Recover advance from wages" : mode === "ADVANCE" ? "Give an advance" : "Pay wages"}</DialogTitle>
        <DialogDescription>
          {mode === "RECOVER"
            ? "No money changes hands: the advance already paid is set against wages now owed."
            : mode === "ADVANCE"
              ? "Money paid ahead of wages. It is not counted as wages; recover it from wages later."
              : "Pay against approved payroll or completed jobs. Part-payments are fine."}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <ToggleGroup value={[mode]} onValueChange={(v: string[]) => v[0] && (setMode(v[0] as PayMode), setTouched(false))} variant="outline" className="w-full *:flex-1">
          <ToggleGroupItem value="WAGE" className="data-pressed:border-primary/60 data-pressed:bg-brand-soft data-pressed:font-semibold data-pressed:text-primary">
            Pay wages
          </ToggleGroupItem>
          <ToggleGroupItem value="ADVANCE" className="data-pressed:border-primary/60 data-pressed:bg-brand-soft data-pressed:font-semibold data-pressed:text-primary">
            Advance
          </ToggleGroupItem>
          <ToggleGroupItem value="RECOVER" disabled={!!dues.data && advanceOpen.lte(0)} className="data-pressed:border-primary/60 data-pressed:bg-brand-soft data-pressed:font-semibold data-pressed:text-primary">
            Recover advance
          </ToggleGroupItem>
        </ToggleGroup>

        {!fixed && (
          <label className="grid gap-1.5 text-sm font-medium">
            Worker
            <Select value={workerId ?? ""} onValueChange={(v) => (setWorkerId(v as string), setTouched(false), setPicked({}))}>
              <SelectTrigger>
                <SelectValue>{(v: string) => {
                  const w = workers.data?.data.find((x) => x.id === v);
                  return w ? `${w.name} (${w.code})` : "Choose a worker";
                }}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {(workers.data?.data ?? []).map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name} ({w.code}){dec(w.balance.outstandingWages).gt(0) ? ` · owed ${formatINR(w.balance.outstandingWages)}` : ""}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        )}

        {mode === "ADVANCE" ? (
          <label className="grid gap-1.5 text-sm font-medium">
            Advance amount (₹)
            <Input value={advance} inputMode="decimal" className="tabular" onChange={(e) => amountOk(e.target.value) && setAdvance(e.target.value)} placeholder="0" />
            {advanceOpen.gt(0) && <span className="text-xs font-normal text-muted-foreground">{formatINR(advanceOpen.toFixed(2))} from earlier advances is still to be recovered.</span>}
          </label>
        ) : !workerId ? null : dues.isLoading ? (
          <Skeleton className="h-24" />
        ) : !dues.data?.dues.length ? (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">Nothing is owed to {worker?.name} right now. Wages become owed when payroll is approved or a job is completed.</p>
        ) : (
          <div className="grid gap-2">
            <div className="text-sm font-medium">{mode === "RECOVER" ? "Set the advance against" : "Wages being paid"}</div>
            <ul className="grid gap-2">
              {dues.data.dues.map((d) => {
                const on = picked[d.id] !== undefined;
                return (
                  <li key={d.id} className={cn("grid gap-2 rounded-lg border p-3 text-sm", on && "border-primary/40")}>
                    <label className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-2">
                        <Checkbox checked={on} onCheckedChange={(v) => setPicked((p) => (v ? { ...p, [d.id]: dec(d.outstanding).toString() } : Object.fromEntries(Object.entries(p).filter(([k]) => k !== d.id))))} />
                        <span className="font-medium tabular">{d.number}</span>
                        <span className="text-muted-foreground">{d.label}</span>
                      </span>
                      <span className="text-muted-foreground">
                        Owed <span className="font-medium tabular text-foreground">{formatINR(d.outstanding)}</span>
                        {dec(d.paid).gt(0) && <span className="text-xs"> of {formatINR(d.amount)}</span>}
                      </span>
                    </label>
                    {on && (
                      <div className="flex items-center gap-2">
                        <span className="w-20 shrink-0 text-muted-foreground">Amount</span>
                        <Input value={picked[d.id]} inputMode="decimal" className="tabular" onChange={(e) => amountOk(e.target.value) && setPicked((p) => ({ ...p, [d.id]: e.target.value }))} aria-invalid={amt(picked[d.id]!).gt(dec(d.outstanding)) || undefined} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {mode === "RECOVER" && <p className="text-xs text-muted-foreground">Advance still to recover: {formatINR(advanceOpen.toFixed(2))}</p>}
          </div>
        )}

        {mode !== "RECOVER" && (
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5 text-sm font-medium">
              Payment mode
              <Select value={method} onValueChange={(v) => (setMethod(v as PaymentMethod), setAccountId(null))}>
                <SelectTrigger>
                  <SelectValue>{(v: string) => PAYMENT_METHOD_LABEL[v as PaymentMethod]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {LABOUR_PAYMENT_METHODS.map((pm) => (
                    <SelectItem key={pm} value={pm}>
                      {PAYMENT_METHOD_LABEL[pm]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Paid from
              <MoneyAccountSelect value={account} onChange={setAccountId} outletId={outletId} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Date
              <Input type="date" nativeInput value={paidAt} max={isoDay()} onChange={(e) => e.target.value && setPaidAt(e.target.value)} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Reference
              <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder={method === "CASH" ? "Optional" : "UTR / txn id"} />
            </label>
            <label className="col-span-2 grid gap-1.5 text-sm font-medium">
              Remarks
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
            </label>
          </div>
        )}

        <div className="flex items-center justify-between rounded-lg bg-muted/50 px-3 py-2 text-sm">
          <span>{mode === "RECOVER" ? "Recovering" : mode === "ADVANCE" ? "Advance" : "Total paid"}</span>
          <span className="font-semibold tabular">{formatINR(total.toFixed(2))}</span>
        </div>
        {mode === "WAGE" && worker && <p className="-mt-2 text-xs text-muted-foreground">Paid on {fmtDate(paidAt)} to {worker.name} ({worker.code}).</p>}
      </DialogPanel>
      <DialogFooter className="sm:items-center">
        {problem && total.gt(0) && <span className="mr-auto text-xs text-destructive-foreground">{problem}</span>}
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!!problem} loading={m.isPending} onClick={() => m.mutate()}>
          {mode === "RECOVER" ? "Recover" : mode === "ADVANCE" ? "Record advance" : "Record payment"} {total.gt(0) ? formatINR(total.toFixed(2)) : ""}
        </Button>
      </DialogFooter>
    </>
  );
}
