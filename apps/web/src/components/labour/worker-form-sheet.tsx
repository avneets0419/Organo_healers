"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LABOUR_PAY_FREQUENCIES, LABOUR_PAY_FREQUENCY_LABEL, LABOUR_TYPE_LABEL, LABOUR_WAGE_TYPE_LABEL, type LabourPayFrequency, type LabourType, type LabourWageType } from "@organo/shared";
import { OutletField, writeOutlet } from "@/components/common/outlet-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { isoDay } from "@/lib/format";
import type { LabourWorker } from "@/lib/labour";
import { toast } from "@/lib/toast";

export function WorkerFormSheet({ open, onOpenChange, worker, type, onSaved }: { open: boolean; onOpenChange: (o: boolean) => void; worker?: LabourWorker | null; type?: LabourType; onSaved?: (w: LabourWorker) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="w-full max-w-lg">
        {open && <WorkerForm worker={worker} type={type} onDone={(w) => (onSaved?.(w), onOpenChange(false))} onCancel={() => onOpenChange(false)} />}
      </SheetPopup>
    </Sheet>
  );
}

function WorkerForm({ worker, type: initialType, onDone, onCancel }: { worker?: LabourWorker | null; type?: LabourType; onDone: (w: LabourWorker) => void; onCancel: () => void }) {
  const qc = useQueryClient();
  const { outlets, multi } = useOutlet();
  const [f, setF] = useState({
    name: worker?.name ?? "",
    phone: worker?.phone ?? "",
    address: worker?.address ?? "",
    type: (worker?.type ?? initialType ?? "REGULAR") as LabourType,
    designation: worker?.designation ?? "",
    joiningDate: worker?.joiningDate?.slice(0, 10) ?? (worker ? "" : isoDay()),
    wageType: (worker?.wageType ?? "DAILY") as LabourWageType,
    wageRate: worker ? String(Number(worker.wageRate)) : "",
    payFrequency: (worker?.payFrequency ?? (initialType === "OCCASIONAL" ? "PER_JOB" : "MONTHLY")) as LabourPayFrequency,
    outletId: worker?.outletId ?? null,
    notes: worker?.notes ?? "",
  });
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const regular = f.type === "REGULAR";
  const outletId = worker ? f.outletId : writeOutlet(f.outletId);

  const m = useMutation({
    mutationFn: () => {
      const body = {
        name: f.name,
        phone: f.phone || null,
        address: f.address || null,
        type: f.type,
        designation: f.designation || null,
        joiningDate: f.joiningDate || null,
        wageType: regular ? f.wageType : "DAILY",
        wageRate: f.wageRate || "0",
        payFrequency: f.payFrequency,
        outletId,
        notes: f.notes || null,
      };
      return worker ? api.put<LabourWorker>(`/labour/workers/${worker.id}`, body) : api.post<LabourWorker>("/labour/workers", body);
    },
    onSuccess: (w) => {
      qc.invalidateQueries({ queryKey: ["labour"] });
      toast.success(worker ? `${w.name} updated` : `${w.name} added (${w.code})`);
      onDone(w);
    },
    onError: (e) => toast.error(e),
  });

  return (
    <>
      <SheetHeader>
        <SheetTitle>{worker ? `Edit ${worker.name}` : "Add worker"}</SheetTitle>
        <SheetDescription>{worker ? `${worker.code}. A new wage applies to days marked from now on; saved days keep theirs.` : "Regular workers get a daily register; occasional workers are paid per job."}</SheetDescription>
      </SheetHeader>
      <SheetPanel className="grid gap-4">
        <div className="grid gap-1.5 text-sm font-medium">
          Type
          <ToggleGroup value={[f.type]} onValueChange={(v: string[]) => v[0] && set({ type: v[0] as LabourType, payFrequency: v[0] === "OCCASIONAL" ? "PER_JOB" : f.payFrequency === "PER_JOB" ? "MONTHLY" : f.payFrequency })} variant="outline" className="w-full *:flex-1">
            {(["REGULAR", "OCCASIONAL"] as const).map((t) => (
              <ToggleGroupItem key={t} value={t} className="data-pressed:border-primary/60 data-pressed:bg-brand-soft data-pressed:font-semibold data-pressed:text-primary">
                {LABOUR_TYPE_LABEL[t]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {worker?.type === "OCCASIONAL" && f.type === "REGULAR" && <span className="text-xs font-normal text-muted-foreground">Their past jobs and payments stay as they are; from now on they appear in the daily register.</span>}
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Full name
          <Input value={f.name} onChange={(e) => set({ name: e.target.value })} autoFocus={!worker} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-medium">
            Mobile
            <Input value={f.phone} inputMode="tel" onChange={(e) => set({ phone: e.target.value })} placeholder="98765 43210" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Work / designation
            <Input value={f.designation} onChange={(e) => set({ designation: e.target.value })} placeholder="Gardener, helper, driver…" />
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-medium">
            {regular ? "Wage" : "Usual rate (per job / day)"}
            <Input value={f.wageRate} inputMode="decimal" className="tabular" onChange={(e) => /^\d*\.?\d{0,2}$/.test(e.target.value) && set({ wageRate: e.target.value })} placeholder="500" />
          </label>
          {regular && (
            <label className="grid gap-1.5 text-sm font-medium">
              Wage is
              <Select value={f.wageType} onValueChange={(v) => set({ wageType: v as LabourWageType })}>
                <SelectTrigger>
                  <SelectValue>{(v: string) => LABOUR_WAGE_TYPE_LABEL[v as LabourWageType]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(["DAILY", "MONTHLY"] as const).map((t) => (
                    <SelectItem key={t} value={t}>
                      {LABOUR_WAGE_TYPE_LABEL[t]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
          )}
        </div>
        {regular && f.wageType === "MONTHLY" && <p className="-mt-2 text-xs text-muted-foreground">A day is the monthly wage ÷ the days in that month.</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          {regular && (
            <label className="grid gap-1.5 text-sm font-medium">
              Joining date
              <Input type="date" nativeInput value={f.joiningDate} onChange={(e) => set({ joiningDate: e.target.value })} />
            </label>
          )}
          <label className="grid gap-1.5 text-sm font-medium">
            Paid
            <Select value={f.payFrequency} onValueChange={(v) => set({ payFrequency: v as LabourPayFrequency })}>
              <SelectTrigger>
                <SelectValue>{(v: string) => LABOUR_PAY_FREQUENCY_LABEL[v as LabourPayFrequency]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {LABOUR_PAY_FREQUENCIES.map((p) => (
                  <SelectItem key={p} value={p}>
                    {LABOUR_PAY_FREQUENCY_LABEL[p]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        </div>
        {multi && (
          <label className="grid gap-1.5 text-sm font-medium">
            Outlet
            {worker ? (
              <Select value={f.outletId ?? ""} onValueChange={(v) => set({ outletId: v as string })}>
                <SelectTrigger>
                  <SelectValue>{(v: string) => outlets.find((o) => o.id === v)?.name ?? "Choose outlet"}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {outlets.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : (
              <OutletField value={f.outletId} onChange={(id) => set({ outletId: id })} size="default" className="w-full" />
            )}
            {worker && f.outletId !== worker.outletId && <span className="text-xs font-normal text-muted-foreground">Past attendance stays with the outlet it was marked at.</span>}
          </label>
        )}
        <label className="grid gap-1.5 text-sm font-medium">
          Address
          <Textarea value={f.address} onChange={(e) => set({ address: e.target.value })} rows={2} />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Notes
          <Textarea value={f.notes} onChange={(e) => set({ notes: e.target.value })} rows={2} />
        </label>
      </SheetPanel>
      <SheetFooter>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button loading={m.isPending} disabled={!f.name.trim() || (multi && !outletId)} onClick={() => m.mutate()}>
          {worker ? "Save changes" : "Add worker"}
        </Button>
      </SheetFooter>
    </>
  );
}
