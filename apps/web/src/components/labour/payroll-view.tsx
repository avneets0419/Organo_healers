"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Banknote, Calculator, Plus, Settings2, Trash2, Undo2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ATTENDANCE_STATUS_LABEL, ATTENDANCE_STATUSES, D, dec, formatINR, type PayrollAdjustment } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { SectionCard } from "@/components/common/section-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan, useMe } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDate, isoDay } from "@/lib/format";
import { useWorkOutlet, workerHref, type LabourRules, type Payroll, type PayrollPreviewRow } from "@/lib/labour";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { LabourTabs, WorkOutletSelect } from "./labour-ui";
import { LabourPaymentDialog } from "./labour-payment-dialog";

type Preset = "thisMonth" | "lastMonth" | "lastWeek" | "custom";

function periodFor(p: Preset): { from: string; to: string } {
  const today = isoDay();
  const [y, m] = today.split("-").map(Number) as [number, number];
  if (p === "thisMonth") return { from: `${today.slice(0, 8)}01`, to: today };
  if (p === "lastMonth") {
    const first = new Date(Date.UTC(y, m - 2, 1));
    const last = new Date(Date.UTC(y, m - 1, 0));
    return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
  }
  const d = new Date(`${today}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  const lastMon = new Date(d.getTime() - (dow + 7) * 86_400_000);
  const lastSun = new Date(lastMon.getTime() + 6 * 86_400_000);
  return { from: lastMon.toISOString().slice(0, 10), to: lastSun.toISOString().slice(0, 10) };
}

export function PayrollView() {
  const qc = useQueryClient();
  const canPay = useCan("labour:pay");
  const { data: me } = useMe();
  const { outletId, setOutletId, fixed, outlets } = useWorkOutlet();
  const [preset, setPreset] = useState<Preset>("thisMonth");
  const [range, setRange] = useState(periodFor("thisMonth"));
  const [ran, setRan] = useState<{ outletId: string; from: string; to: string } | null>(null);
  const [adjust, setAdjust] = useState<Record<string, PayrollAdjustment[]>>({});
  const [chosen, setChosen] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);

  const preview = useQuery({
    queryKey: ["labour", "payroll-preview", ran],
    queryFn: () => api.post<PayrollPreviewRow[]>("/labour/payroll/preview", ran),
    enabled: !!ran,
  });
  const rows = (preview.data ?? []).map((r) => {
    const adj = adjust[r.worker.id] ?? [];
    // Re-total with the adjustments entered here (days come from the server's calculation).
    const base = r.calc;
    const allowances = adj.filter((a) => a.kind === "ALLOWANCE").reduce((s, a) => s.plus(dec(a.amount || "0")), new D(0));
    const deductions = adj.filter((a) => a.kind === "DEDUCTION").reduce((s, a) => s.plus(dec(a.amount || "0")), new D(0));
    const total = D.max(dec(base.basic).plus(dec(base.overtime)).plus(allowances).minus(deductions), 0).toFixed(2);
    return { ...r, adj, allowances: allowances.toFixed(2), deductions: deductions.toFixed(2), total, blocked: r.overlaps.length > 0 || (r.calc.daysMarked === 0 && adj.length === 0) };
  });
  const eligible = rows.filter((r) => !r.blocked);
  const picked = rows.filter((r) => chosen.includes(r.worker.id) && !r.blocked);
  const pickedTotal = picked.reduce((s, r) => s.plus(dec(r.total)), new D(0));

  const approve = useMutation({
    mutationFn: () =>
      api.post<Payroll[]>("/labour/payroll", {
        outletId: ran!.outletId,
        from: ran!.from,
        to: ran!.to,
        workers: picked.map((r) => ({ workerId: r.worker.id, adjustments: r.adj.filter((a) => a.label.trim() && dec(a.amount || "0").gt(0)) })),
      }),
    onSuccess: (r) => {
      toast.success(`${r.length} payroll${r.length > 1 ? "s" : ""} approved`, `${formatINR(pickedTotal.toFixed(2))} now owed`);
      setConfirm(false);
      setChosen([]);
      setAdjust({});
      qc.invalidateQueries({ queryKey: ["labour"] });
    },
    onError: (e) => toast.error(e),
  });

  const run = () => {
    if (!outletId) return;
    setRan({ outletId, from: range.from, to: range.to });
    setChosen([]);
    setAdjust({});
  };
  // Tick everyone eligible when a calculation arrives.
  const [tickedFor, setTickedFor] = useState<unknown>(null);
  if (preview.data && tickedFor !== preview.data) {
    setTickedFor(preview.data);
    setChosen(preview.data.filter((r) => r.overlaps.length === 0 && r.calc.daysMarked > 0).map((r) => r.worker.id));
  }

  return (
    <PageBody>
      <PageHeader
        title="Wage register"
        description="Turn attendance into wages for a period, review, add allowances or deductions, and approve. Approved payroll is frozen and its days locked."
        actions={
          me?.allOutlets &&
          canPay && (
            <Button size="sm" variant="outline" onClick={() => setRulesOpen(true)}>
              <Settings2 /> Wage rules
            </Button>
          )
        }
      />
      <LabourTabs />

      <SectionCard className="mt-4" title="Calculate wages from attendance">
        <div className="flex flex-wrap items-end gap-2">
          <WorkOutletSelect value={outletId} onChange={setOutletId} outlets={outlets} fixed={fixed} />
          <Select value={preset} onValueChange={(v) => { const p = v as Preset; setPreset(p); if (p !== "custom") setRange(periodFor(p)); }}>
            <SelectTrigger className="w-40" aria-label="Period">
              <SelectValue>{(v: string) => ({ thisMonth: "This month", lastMonth: "Last month", lastWeek: "Last week", custom: "Custom dates" })[v as Preset]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="thisMonth">This month</SelectItem>
              <SelectItem value="lastMonth">Last month</SelectItem>
              <SelectItem value="lastWeek">Last week</SelectItem>
              <SelectItem value="custom">Custom dates</SelectItem>
            </SelectPopup>
          </Select>
          <Input type="date" nativeInput className="w-40" value={range.from} max={range.to} onChange={(e) => e.target.value && (setRange((r) => ({ ...r, from: e.target.value })), setPreset("custom"))} aria-label="From" />
          <span className="pb-2 text-sm text-muted-foreground">to</span>
          <Input type="date" nativeInput className="w-40" value={range.to} max={isoDay()} onChange={(e) => e.target.value && (setRange((r) => ({ ...r, to: e.target.value })), setPreset("custom"))} aria-label="To" />
          <Button onClick={run} disabled={!outletId}>
            <Calculator /> Calculate
          </Button>
        </div>

        {ran && (
          <div className="mt-4">
            {preview.error ? (
              <ErrorState error={preview.error} onRetry={() => preview.refetch()} />
            ) : preview.isLoading ? (
              <Skeleton className="h-32" />
            ) : !rows.length ? (
              <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No regular workers or attendance at this outlet for {fmtDate(ran.from)} to {fmtDate(ran.to)}.</p>
            ) : (
              <>
                <div className="overflow-x-auto rounded-lg border">
                  <Table className="min-w-[980px]">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10">
                          <Checkbox checked={eligible.length > 0 && eligible.every((r) => chosen.includes(r.worker.id))} onCheckedChange={(v) => setChosen(v ? eligible.map((r) => r.worker.id) : [])} aria-label="Select all" />
                        </TableHead>
                        <TableHead>Worker</TableHead>
                        <TableHead>Days</TableHead>
                        <TableHead className="text-right">Basic</TableHead>
                        <TableHead className="text-right">Overtime</TableHead>
                        <TableHead>Adjustments</TableHead>
                        <TableHead className="text-right">Payable</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((r) => (
                        <TableRow key={r.worker.id} className={cn(r.blocked && "opacity-70")}>
                          <TableCell className="align-top">
                            <Checkbox checked={chosen.includes(r.worker.id)} disabled={r.blocked} onCheckedChange={(v) => setChosen((c) => (v ? [...c, r.worker.id] : c.filter((x) => x !== r.worker.id)))} aria-label={`Approve ${r.worker.name}`} />
                          </TableCell>
                          <TableCell className="align-top">
                            <Link href={workerHref(r.worker.id)} className="font-medium hover:underline">
                              {r.worker.name}
                            </Link>
                            <div className="text-xs text-muted-foreground">{r.worker.code}</div>
                            {r.overlaps.map((o) => (
                              <div key={o.number} className="mt-1 flex items-center gap-1 text-xs text-destructive-foreground">
                                <AlertTriangle className="size-3.5" /> Already in {o.number} ({fmtDate(o.from)}–{fmtDate(o.to)})
                              </div>
                            ))}
                            {r.unmarkedDays > 0 && <div className="mt-1 text-xs text-warning-foreground">{r.unmarkedDays} day{r.unmarkedDays > 1 ? "s" : ""} not marked (not paid)</div>}
                            {r.alreadyPaidDays > 0 && <div className="text-xs text-muted-foreground">{r.alreadyPaidDays} day{r.alreadyPaidDays > 1 ? "s" : ""} already in an earlier payroll</div>}
                          </TableCell>
                          <TableCell className="align-top text-xs text-muted-foreground">
                            {ATTENDANCE_STATUSES.filter((s) => r.calc.counts[s]).map((s) => `${ATTENDANCE_STATUS_LABEL[s]} ${r.calc.counts[s]}`).join(" · ") || "None"}
                            <div className="text-foreground">{r.calc.paidDays} paid days</div>
                          </TableCell>
                          <TableCell className="text-right align-top tabular">{formatINR(r.calc.basic)}</TableCell>
                          <TableCell className="text-right align-top tabular">
                            {formatINR(r.calc.overtime)}
                            {dec(r.calc.overtimeHours).gt(0) && <div className="text-xs text-muted-foreground">{r.calc.overtimeHours} h</div>}
                          </TableCell>
                          <TableCell className="align-top">
                            <Adjustments value={r.adj} disabled={r.overlaps.length > 0} onChange={(adj) => setAdjust((a) => ({ ...a, [r.worker.id]: adj }))} />
                          </TableCell>
                          <TableCell className="text-right align-top font-semibold tabular">{formatINR(r.total)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                  <span className="mr-auto text-sm text-muted-foreground">
                    {picked.length} of {rows.length} selected · {formatINR(pickedTotal.toFixed(2))}
                  </span>
                  {canPay ? (
                    <Button disabled={!picked.length} onClick={() => setConfirm(true)}>
                      Approve {picked.length || ""} payroll{picked.length === 1 ? "" : "s"}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">Approving payroll needs the labour payments permission.</span>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </SectionCard>

      <ApprovedPayrolls />

      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Approve payroll?</DialogTitle>
            <DialogDescription>
              {picked.length} worker{picked.length > 1 ? "s" : ""}, {ran && `${fmtDate(ran.from)} to ${fmtDate(ran.to)}`}. {formatINR(pickedTotal.toFixed(2))} becomes owed and is booked as wages. Their attendance in this period is locked; to change it later, cancel the payroll (if unpaid) or add an adjustment to the next one.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <ul className="grid gap-1 text-sm">
              {picked.map((r) => (
                <li key={r.worker.id} className="flex justify-between">
                  <span>{r.worker.name}</span>
                  <span className="tabular">{formatINR(r.total)}</span>
                </li>
              ))}
            </ul>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Back</DialogClose>
            <Button loading={approve.isPending} onClick={() => approve.mutate()}>
              Approve {formatINR(pickedTotal.toFixed(2))}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <RulesSheet open={rulesOpen} onOpenChange={setRulesOpen} />
    </PageBody>
  );
}

function Adjustments({ value, onChange, disabled }: { value: PayrollAdjustment[]; onChange: (v: PayrollAdjustment[]) => void; disabled?: boolean }) {
  return (
    <div className="grid gap-1.5">
      {value.map((a, i) => (
        <div key={i} className="flex items-center gap-1">
          <Select value={a.kind} onValueChange={(v) => onChange(value.map((x, j) => (j === i ? { ...x, kind: v as PayrollAdjustment["kind"] } : x)))}>
            <SelectTrigger size="sm" className="w-20" aria-label="Allowance or deduction">
              <SelectValue>{(v: string) => (v === "ALLOWANCE" ? "+ Add" : "− Less")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="ALLOWANCE">+ Allowance</SelectItem>
              <SelectItem value="DEDUCTION">− Deduction</SelectItem>
            </SelectPopup>
          </Select>
          <Input size="sm" className="w-32" placeholder="What for" value={a.label} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} aria-label="Adjustment reason" />
          <Input size="sm" className="w-20 tabular" inputMode="decimal" placeholder="₹" value={a.amount} onChange={(e) => /^\d*\.?\d{0,2}$/.test(e.target.value) && onChange(value.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} aria-label="Adjustment amount" />
          <Button size="icon-sm" variant="ghost" aria-label="Remove adjustment" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <Trash2 />
          </Button>
        </div>
      ))}
      <Button size="xs" variant="ghost" className="justify-self-start" disabled={disabled} onClick={() => onChange([...value, { kind: "ALLOWANCE", label: "", amount: "" }])}>
        <Plus /> Allowance / deduction
      </Button>
    </div>
  );
}

function ApprovedPayrolls() {
  const qc = useQueryClient();
  const canPay = useCan("labour:pay");
  const [page, setPage] = useState(1);
  const [paying, setPaying] = useState<Payroll | null>(null);
  const [cancelling, setCancelling] = useState<Payroll | null>(null);
  const [reason, setReason] = useState("");
  const q = useQuery({ queryKey: ["labour", "payroll", { page }], queryFn: () => api.page<Payroll>("/labour/payroll", { page, pageSize: 25 }), placeholderData: keepPreviousData });
  const cancel = useMutation({
    mutationFn: () => api.post(`/labour/payroll/${cancelling!.id}/cancel`, { reason }),
    onSuccess: () => {
      toast.success(`${cancelling!.number} cancelled`, "Its days are unlocked: correct the attendance and approve again.");
      setCancelling(null);
      setReason("");
      qc.invalidateQueries({ queryKey: ["labour"] });
    },
    onError: (e) => toast.error(e),
  });
  const rows = q.data?.data ?? [];
  return (
    <SectionCard className="mt-4" title="Approved payroll">
      {!rows.length ? (
        <p className="text-sm text-muted-foreground">{q.isLoading ? "Loading…" : "No payroll approved yet."}</p>
      ) : (
        <div className="-mx-4 overflow-x-auto">
          <Table className="min-w-[860px]">
            <TableHeader>
              <TableRow>
                <TableHead>Payroll</TableHead>
                <TableHead>Worker</TableHead>
                <TableHead>Period</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Paid</TableHead>
                <TableHead className="text-right">Outstanding</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((p) => (
                <TableRow key={p.id} className={p.status === "CANCELLED" ? "opacity-60" : undefined}>
                  <TableCell>
                    <span className="font-medium tabular">{p.number}</span>
                    {p.status === "CANCELLED" && (
                      <div>
                        <Badge variant="outline" size="sm">Cancelled</Badge> <span className="text-xs text-muted-foreground">{p.cancelReason}</span>
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <Link href={workerHref(p.worker.id)} className="hover:underline">
                      {p.worker.name}
                    </Link>
                    <div className="text-xs text-muted-foreground">{p.outlet.name}</div>
                  </TableCell>
                  <TableCell className="tabular text-muted-foreground">
                    {fmtDate(p.periodFrom)} – {fmtDate(p.periodTo)}
                  </TableCell>
                  <TableCell className="text-right tabular">{formatINR(p.total)}</TableCell>
                  <TableCell className="text-right tabular">{formatINR(p.paid)}</TableCell>
                  <TableCell className="text-right font-medium tabular">{p.status === "APPROVED" && dec(p.outstanding).gt(0) ? formatINR(p.outstanding) : "-"}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {canPay && p.status === "APPROVED" && dec(p.outstanding).gt(0) && (
                      <Button size="xs" variant="outline" onClick={() => setPaying(p)}>
                        <Banknote /> Pay
                      </Button>
                    )}
                    {canPay && p.status === "APPROVED" && dec(p.paid).isZero() && (
                      <Button size="xs" variant="ghost" onClick={() => setCancelling(p)}>
                        <Undo2 /> Revise
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <div className="mt-3">
        <PaginationBar meta={q.data?.meta} onPage={setPage} />
      </div>
      {paying && <LabourPaymentDialog open onOpenChange={(o) => !o && setPaying(null)} worker={{ id: paying.worker.id, name: paying.worker.name, code: paying.worker.code, outletId: paying.outlet.id }} mode="WAGE" preselect={[paying.id]} />}
      <Dialog open={!!cancelling} onOpenChange={(o) => !o && setCancelling(null)}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Revise {cancelling?.number}?</DialogTitle>
            <DialogDescription>The payroll is cancelled (kept on record), its wages are reversed in the books, and its attendance days unlock so you can correct them and approve again.</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="grid gap-1.5 text-sm font-medium">
              Reason
              <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="e.g. 3 Dec was a full day, not half" />
            </label>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Back</DialogClose>
            <Button variant="destructive" disabled={!reason.trim()} loading={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel payroll
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SectionCard>
  );
}

function RulesSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="w-full max-w-md">
        {open && <RulesForm onDone={() => onOpenChange(false)} />}
      </SheetPopup>
    </Sheet>
  );
}

function RulesForm({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["labour", "rules"], queryFn: () => api.get<LabourRules>("/labour/settings") });
  const [f, setF] = useState<LabourRules | null>(null);
  if (q.data && !f) setF({ ...q.data, standardHours: dec(q.data.standardHours).toString(), halfDayMultiplier: dec(q.data.halfDayMultiplier).toString(), overtimeMultiplier: dec(q.data.overtimeMultiplier).toString() });
  const save = useMutation({
    mutationFn: () => api.put("/labour/settings", f),
    onSuccess: () => {
      toast.success("Wage rules saved", "They apply to days marked from now on.");
      qc.invalidateQueries({ queryKey: ["labour"] });
      onDone();
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <SheetHeader>
        <SheetTitle>Wage rules</SheetTitle>
        <SheetDescription>How attendance turns into wages. Changes apply to days marked from now on; saved days and approved payroll keep the rules they were calculated with.</SheetDescription>
      </SheetHeader>
      <SheetPanel className="grid gap-4">
        {!f ? (
          <Skeleton className="h-40" />
        ) : (
          <>
            <label className="grid gap-1.5 text-sm font-medium">
              Standard working hours a day
              <Input value={f.standardHours} inputMode="decimal" onChange={(e) => setF({ ...f, standardHours: e.target.value })} />
              <span className="text-xs font-normal text-muted-foreground">Overtime per hour = day wage ÷ these hours × the overtime multiplier.</span>
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Half-day pays (share of a day)
              <Input value={f.halfDayMultiplier} inputMode="decimal" onChange={(e) => setF({ ...f, halfDayMultiplier: e.target.value })} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Overtime multiplier
              <Input value={f.overtimeMultiplier} inputMode="decimal" onChange={(e) => setF({ ...f, overtimeMultiplier: e.target.value })} />
              <span className="text-xs font-normal text-muted-foreground">1 = the normal hourly rate, 1.5 = time and a half.</span>
            </label>
            <label className="flex items-center justify-between gap-3 text-sm font-medium">
              Weekly off is paid
              <Switch checked={f.weeklyOffPaid} onCheckedChange={(v) => setF({ ...f, weeklyOffPaid: v })} />
            </label>
            <label className="flex items-center justify-between gap-3 text-sm font-medium">
              Holidays are paid
              <Switch checked={f.holidayPaid} onCheckedChange={(v) => setF({ ...f, holidayPaid: v })} />
            </label>
            <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">Present and paid leave earn a full day; absent and unpaid leave earn nothing.</p>
          </>
        )}
      </SheetPanel>
      <SheetFooter>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button loading={save.isPending} disabled={!f} onClick={() => save.mutate()}>
          Save rules
        </Button>
      </SheetFooter>
    </>
  );
}
