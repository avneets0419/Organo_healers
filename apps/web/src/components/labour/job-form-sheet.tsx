"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";
import { D, dec, formatINR, jobWorkerAmount, LABOUR_JOB_UNIT_LABEL, LABOUR_JOB_WAGE_TYPE_LABEL, LABOUR_JOB_WAGE_TYPES, type LabourJobWageType } from "@organo/shared";
import { CustomerPicker } from "@/components/accounting/pickers";
import { OutletField, writeOutlet } from "@/components/common/outlet-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { isoDay } from "@/lib/format";
import type { LabourJob, LabourWorker } from "@/lib/labour";
import { toast } from "@/lib/toast";

interface Row {
  workerId: string;
  rate: string;
  units: string;
}

export function JobFormSheet({ open, onOpenChange, job, onSaved }: { open: boolean; onOpenChange: (o: boolean) => void; job?: LabourJob | null; onSaved?: (j: LabourJob) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="w-full max-w-2xl">
        {open && <JobForm job={job} onDone={(j) => (onSaved?.(j), onOpenChange(false))} onCancel={() => onOpenChange(false)} />}
      </SheetPopup>
    </Sheet>
  );
}

const amountOk = (v: string) => /^\d*\.?\d{0,2}$/.test(v);

function JobForm({ job, onDone, onCancel }: { job?: LabourJob | null; onDone: (j: LabourJob) => void; onCancel: () => void }) {
  const qc = useQueryClient();
  const { multi } = useOutlet();
  const [f, setF] = useState({
    date: job?.date ?? isoDay(),
    title: job?.title ?? "",
    description: job?.description ?? "",
    location: job?.location ?? "",
    wageType: (job?.wageType ?? "PER_PERSON") as LabourJobWageType,
    extraExpenses: job ? String(Number(job.extraExpenses)) : "",
    remarks: job?.remarks ?? "",
    status: (job?.status === "IN_PROGRESS" ? "IN_PROGRESS" : job?.status === "DRAFT" ? "DRAFT" : "ASSIGNED") as "DRAFT" | "ASSIGNED" | "IN_PROGRESS",
    outletId: job?.outlet.id ?? null,
    documentId: job?.document?.id ?? "",
  });
  const [customer, setCustomer] = useState(job?.customer ?? null);
  const [rows, setRows] = useState<Row[]>(job?.workers.map((w) => ({ workerId: w.workerId, rate: String(Number(w.rate)), units: String(Number(w.units)) })) ?? []);
  const [newName, setNewName] = useState("");
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const workers = useQuery({ queryKey: ["labour", "workers", "job-picker"], queryFn: () => api.page<LabourWorker>("/labour/workers", { active: "true", pageSize: 200 }) });
  const invoices = useQuery({
    queryKey: ["documents", "for-job", customer?.id],
    queryFn: () => api.page<{ id: string; number: string; type: string; grandTotal: string }>("/documents", { customerId: customer!.id, pageSize: 50 }),
    enabled: !!customer,
  });
  const perJob = f.wageType === "PER_JOB";
  // A new worker belongs to an outlet: the job's, once chosen.
  const needOutlet = multi && !job && !writeOutlet(f.outletId);
  const total = rows.reduce((s, r) => s.plus(r.rate ? jobWorkerAmount(r.rate, perJob ? "1" : r.units || "0") : 0), new D(0));
  const available = (workers.data?.data ?? []).filter((w) => !rows.some((r) => r.workerId === w.id));

  const addWorker = (w: LabourWorker) => setRows((r) => [...r, { workerId: w.id, rate: dec(w.wageRate).gt(0) ? String(Number(w.wageRate)) : "", units: "1" }]);
  const quickAdd = useMutation({
    mutationFn: () => api.post<LabourWorker>("/labour/workers", { name: newName.trim(), type: "OCCASIONAL", payFrequency: "PER_JOB", outletId: job ? job.outlet.id : writeOutlet(f.outletId) }),
    onSuccess: (w) => {
      qc.invalidateQueries({ queryKey: ["labour", "workers"] });
      addWorker(w);
      setNewName("");
      toast.success(`${w.name} added as occasional labour (${w.code})`);
    },
    onError: (e) => toast.error(e),
  });

  const m = useMutation({
    mutationFn: () => {
      const body = {
        date: f.date,
        title: f.title,
        description: f.description || null,
        location: f.location || null,
        wageType: f.wageType,
        extraExpenses: f.extraExpenses || "0",
        remarks: f.remarks || null,
        status: f.status,
        outletId: job ? job.outlet.id : writeOutlet(f.outletId),
        customerId: customer?.id ?? null,
        documentId: f.documentId || null,
        workers: rows.map((r) => ({ workerId: r.workerId, rate: r.rate || "0", units: perJob ? "1" : r.units || "1" })),
      };
      return job ? api.put<LabourJob>(`/labour/jobs/${job.id}`, body) : api.post<LabourJob>("/labour/jobs", body);
    },
    onSuccess: (j) => {
      qc.invalidateQueries({ queryKey: ["labour"] });
      toast.success(job ? `${j.number} updated` : `Job ${j.number} created`, `${j.workerCount} worker${j.workerCount === 1 ? "" : "s"}, ${formatINR(j.total)}`);
      onDone(j);
    },
    onError: (e) => toast.error(e),
  });
  const nameOf = (id: string) => workers.data?.data.find((w) => w.id === id) ?? job?.workers.find((w) => w.workerId === id)?.worker;

  return (
    <>
      <SheetHeader>
        <SheetTitle>{job ? `Edit ${job.number}` : "New occasional job"}</SheetTitle>
        <SheetDescription>One-off work (installation, loading, garden work). Each worker has their own wage; it becomes owed when you mark the job completed.</SheetDescription>
      </SheetHeader>
      <SheetPanel className="grid gap-4">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
          <label className="grid gap-1.5 text-sm font-medium">
            Work
            <Input value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder="e.g. Install 5 pots at customer's house" autoFocus={!job} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Date
            <Input type="date" nativeInput value={f.date} onChange={(e) => e.target.value && set({ date: e.target.value })} />
          </label>
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Description
          <Textarea value={f.description} onChange={(e) => set({ description: e.target.value })} rows={2} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5 text-sm font-medium">
            Customer (optional)
            <CustomerPicker value={customer} onChange={(c) => (setCustomer(c), set({ documentId: "" }))} />
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            Invoice / proforma (optional)
            <Select value={f.documentId} onValueChange={(v) => set({ documentId: (v as string) ?? "" })} disabled={!customer}>
              <SelectTrigger>
                <SelectValue>{(v: string) => invoices.data?.data.find((d) => d.id === v)?.number ?? (job?.document?.id === v ? job.document.number : customer ? "None" : "Choose a customer first")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">None</SelectItem>
                {(invoices.data?.data ?? []).map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.number} · {formatINR(d.grandTotal)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-medium">
            Location
            <Input value={f.location} onChange={(e) => set({ location: e.target.value })} placeholder="House / site address" />
          </label>
          {multi && !job && (
            <div className="grid gap-1.5 text-sm font-medium">
              Outlet responsible
              <OutletField value={f.outletId} onChange={(id) => set({ outletId: id })} size="default" className="w-full" />
            </div>
          )}
        </div>

        <div className="grid gap-2 rounded-xl border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">Workers and wages</span>
            <Select value={f.wageType} onValueChange={(v) => set({ wageType: v as LabourJobWageType })}>
              <SelectTrigger size="sm" className="w-36" aria-label="Wage basis">
                <SelectValue>{(v: string) => LABOUR_JOB_WAGE_TYPE_LABEL[v as LabourJobWageType]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {LABOUR_JOB_WAGE_TYPES.map((t) => (
                  <SelectItem key={t} value={t}>
                    {LABOUR_JOB_WAGE_TYPE_LABEL[t]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          {rows.length > 0 && (
            <div className="grid gap-2">
              <div className="grid grid-cols-[minmax(0,1fr)_6rem_5rem_6rem_2rem] gap-2 text-xs text-muted-foreground">
                <span>Worker</span>
                <span>Rate (₹)</span>
                <span>{perJob ? "" : LABOUR_JOB_UNIT_LABEL[f.wageType]}</span>
                <span className="text-right">Amount</span>
                <span />
              </div>
              {rows.map((r, i) => {
                const w = nameOf(r.workerId);
                return (
                  <div key={r.workerId} className="grid grid-cols-[minmax(0,1fr)_6rem_5rem_6rem_2rem] items-center gap-2 text-sm">
                    <span className="truncate">
                      {w?.name ?? "Worker"} <span className="text-xs text-muted-foreground">{w?.code}</span>
                    </span>
                    <Input size="sm" inputMode="decimal" className="tabular" value={r.rate} onChange={(e) => amountOk(e.target.value) && setRows((x) => x.map((y, j) => (j === i ? { ...y, rate: e.target.value } : y)))} aria-label={`Rate for ${w?.name}`} />
                    {perJob ? <span /> : <Input size="sm" inputMode="decimal" className="tabular" value={r.units} onChange={(e) => amountOk(e.target.value) && setRows((x) => x.map((y, j) => (j === i ? { ...y, units: e.target.value } : y)))} aria-label={`${LABOUR_JOB_UNIT_LABEL[f.wageType]} for ${w?.name}`} />}
                    <span className="text-right tabular">{r.rate ? formatINR(jobWorkerAmount(r.rate, perJob ? "1" : r.units || "0")) : "-"}</span>
                    <Button size="icon-sm" variant="ghost" aria-label={`Remove ${w?.name}`} onClick={() => setRows((x) => x.filter((_, j) => j !== i))}>
                      <Trash2 />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Select value="" onValueChange={(v) => { const w = available.find((x) => x.id === v); if (w) addWorker(w); }}>
              <SelectTrigger size="sm" className="w-56" aria-label="Add a worker">
                <Plus className="size-4 text-muted-foreground" />
                <SelectValue>{() => "Add a worker"}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {available.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name} ({w.code}){w.type === "REGULAR" ? " · regular" : ""}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <span className="text-xs text-muted-foreground">or new:</span>
            <Input size="sm" className="w-40" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Name" onKeyDown={(e) => e.key === "Enter" && newName.trim() && !needOutlet && quickAdd.mutate()} aria-label="New occasional worker's name" />
            <Button size="xs" variant="outline" disabled={!newName.trim() || needOutlet} loading={quickAdd.isPending} onClick={() => quickAdd.mutate()}>
              <UserPlus /> Add
            </Button>
            {needOutlet && <span className="text-xs text-warning-foreground">Choose the outlet responsible first</span>}
          </div>
          <div className="flex justify-between border-t pt-2 text-sm">
            <span>
              {rows.length} worker{rows.length === 1 ? "" : "s"}
            </span>
            <span className="font-semibold tabular">Labour {formatINR(total.toFixed(2))}</span>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-medium">
            Other costs (₹, optional)
            <Input value={f.extraExpenses} inputMode="decimal" className="tabular" onChange={(e) => amountOk(e.target.value) && set({ extraExpenses: e.target.value })} placeholder="Transport, materials" />
            <span className="text-xs font-normal text-muted-foreground">For job costing only. Record actual bills under Expenses.</span>
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Status
            <Select value={f.status} onValueChange={(v) => set({ status: v as typeof f.status })}>
              <SelectTrigger>
                <SelectValue>{(v: string) => ({ DRAFT: "Draft", ASSIGNED: "Assigned", IN_PROGRESS: "In progress" })[v as "DRAFT"]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="DRAFT">Draft</SelectItem>
                <SelectItem value="ASSIGNED">Assigned</SelectItem>
                <SelectItem value="IN_PROGRESS">In progress</SelectItem>
              </SelectPopup>
            </Select>
          </label>
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Remarks
          <Textarea value={f.remarks} onChange={(e) => set({ remarks: e.target.value })} rows={2} />
        </label>
      </SheetPanel>
      <SheetFooter>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button loading={m.isPending} disabled={!f.title.trim() || (multi && !job && !writeOutlet(f.outletId))} onClick={() => m.mutate()}>
          {job ? "Save job" : "Create job"}
        </Button>
      </SheetFooter>
    </>
  );
}
