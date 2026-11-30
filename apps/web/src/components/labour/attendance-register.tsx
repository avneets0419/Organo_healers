"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Lock, Save, Search, UserPlus } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ATTENDANCE_STATUS_LABEL, attendanceWage, dec, formatINR, type AttendanceStatus } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { useCan } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { isoDay } from "@/lib/format";
import { useWorkOutlet, workerHref, type Register, type RegisterRow } from "@/lib/labour";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { LabourTabs, Stat, WorkOutletSelect } from "./labour-ui";

interface Mark {
  status: AttendanceStatus | null;
  inTime: string;
  outTime: string;
  overtimeHours: string;
  remarks: string;
}

const fromRow = (r: RegisterRow): Mark => ({
  status: r.attendance?.status ?? null,
  inTime: r.attendance?.inTime ?? "",
  outTime: r.attendance?.outTime ?? "",
  overtimeHours: r.attendance && dec(r.attendance.overtimeHours).gt(0) ? dec(r.attendance.overtimeHours).toString() : "",
  remarks: r.attendance?.remarks ?? "",
});
const same = (a: Mark, b: Mark) => a.status === b.status && a.inTime === b.inTime && a.outTime === b.outTime && (a.overtimeHours || "0") === (b.overtimeHours || "0") && a.remarks.trim() === b.remarks.trim();

const shift = (d: string, days: number) => isoDay(new Date(new Date(`${d}T12:00:00+05:30`).getTime() + days * 86_400_000));
const QUICK: Array<{ status: AttendanceStatus; short: string; cls: string }> = [
  { status: "PRESENT", short: "P", cls: "data-[on=true]:bg-success data-[on=true]:text-white data-[on=true]:border-success" },
  { status: "ABSENT", short: "A", cls: "data-[on=true]:bg-destructive data-[on=true]:text-white data-[on=true]:border-destructive" },
  { status: "HALF_DAY", short: "½", cls: "data-[on=true]:bg-warning data-[on=true]:text-white data-[on=true]:border-warning" },
];
const MORE: AttendanceStatus[] = ["PAID_LEAVE", "UNPAID_LEAVE", "WEEKLY_OFF", "HOLIDAY"];

export function AttendanceRegister() {
  const qc = useQueryClient();
  const canWrite = useCan("labour:write");
  const today = isoDay();
  const [date, setDate] = useState(today);
  const { outletId, setOutletId, fixed, outlets } = useWorkOutlet();
  const [q, setQ] = useState("");
  const [edits, setEdits] = useState<Record<string, Mark>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [askReason, setAskReason] = useState(false);
  const [reason, setReason] = useState("");

  const reg = useQuery({
    queryKey: ["labour", "register", date, outletId],
    queryFn: () => api.get<Register>("/labour/attendance", { date, outletId: outletId! }),
    enabled: !!outletId,
  });
  // A different day or outlet starts with no unsaved marks.
  const key = `${date}|${outletId}`;
  const [editsKey, setEditsKey] = useState(key);
  if (editsKey !== key) {
    setEditsKey(key);
    setEdits({});
    setSelected([]);
  }

  const rows = useMemo(() => (reg.data?.rows ?? []).filter((r) => !q.trim() || `${r.worker.name} ${r.worker.code} ${r.worker.designation ?? ""}`.toLowerCase().includes(q.trim().toLowerCase())), [reg.data, q]);
  const markOf = (r: RegisterRow) => edits[r.worker.id] ?? fromRow(r);
  const changed = (reg.data?.rows ?? []).filter((r) => edits[r.worker.id] && edits[r.worker.id]!.status && !same(edits[r.worker.id]!, fromRow(r)));
  const corrections = changed.filter((r) => r.attendance);

  const set = (r: RegisterRow, patch: Partial<Mark>) => {
    if (r.attendance?.locked || !canWrite) return;
    setEdits((e) => ({ ...e, [r.worker.id]: { ...(e[r.worker.id] ?? fromRow(r)), ...patch } }));
  };
  const setMany = (ids: string[], status: AttendanceStatus) => {
    const next = { ...edits };
    for (const r of reg.data?.rows ?? []) if (ids.includes(r.worker.id) && !r.attendance?.locked) next[r.worker.id] = { ...(next[r.worker.id] ?? fromRow(r)), status };
    setEdits(next);
  };

  const save = useMutation({
    mutationFn: () =>
      api.post<{ created: number; changed: number }>("/labour/attendance", {
        date,
        outletId,
        reason: reason.trim() || null,
        entries: changed.map((r) => {
          const m = edits[r.worker.id]!;
          return { workerId: r.worker.id, status: m.status, inTime: m.inTime || null, outTime: m.outTime || null, overtimeHours: m.overtimeHours || null, remarks: m.remarks.trim() || null };
        }),
      }),
    onSuccess: (r) => {
      toast.success(`Attendance saved`, [r.created && `${r.created} marked`, r.changed && `${r.changed} corrected`].filter(Boolean).join(", ") || "No changes");
      setEdits({});
      setSelected([]);
      setAskReason(false);
      setReason("");
      qc.invalidateQueries({ queryKey: ["labour"] });
    },
    onError: (e) => toast.error(e),
  });

  const rules = reg.data?.rules;
  const live = useMemo(() => {
    const c = { PRESENT: 0, ABSENT: 0, HALF_DAY: 0, other: 0, unmarked: 0, wages: dec(0) };
    for (const r of reg.data?.rows ?? []) {
      const m = edits[r.worker.id] ?? fromRow(r);
      if (!m.status) c.unmarked++;
      else if (m.status === "PRESENT" || m.status === "ABSENT" || m.status === "HALF_DAY") c[m.status]++;
      else c.other++;
      if (m.status && rules) c.wages = c.wages.plus(attendanceWage({ status: m.status, date, wageType: "DAILY", wageRate: r.attendance?.dayRate ?? r.dayRate, overtimeHours: m.overtimeHours || "0" }, rules).wageAmount);
    }
    return c;
  }, [reg.data, edits, rules, date]);

  const unmarkedIds = (reg.data?.rows ?? []).filter((r) => !markOf(r).status).map((r) => r.worker.id);
  const allIds = rows.filter((r) => !r.attendance?.locked).map((r) => r.worker.id);

  return (
    <PageBody>
      <PageHeader
        title="Daily attendance"
        description="Regular workers only. Unmarked days stay unmarked (never counted as absent) until you mark them."
        actions={
          canWrite && (
            <Button size="sm" variant="outline" render={<Link href="/labour/workers?new=REGULAR" />}>
              <UserPlus /> Add worker
            </Button>
          )
        }
      />
      <LabourTabs />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <Button size="icon-sm" variant="outline" aria-label="Previous day" onClick={() => setDate(shift(date, -1))}>
            <ChevronLeft />
          </Button>
          <Input type="date" nativeInput size="sm" value={date} max={today} onChange={(e) => e.target.value && setDate(e.target.value)} className="w-40 tabular" aria-label="Date" />
          <Button size="icon-sm" variant="outline" aria-label="Next day" disabled={date >= today} onClick={() => setDate(shift(date, 1))}>
            <ChevronRight />
          </Button>
          {date !== today && (
            <Button size="sm" variant="ghost" onClick={() => setDate(today)}>
              Today
            </Button>
          )}
        </div>
        <WorkOutletSelect value={outletId} onChange={setOutletId} outlets={outlets} fixed={fixed} />
        <InputGroup className="w-full sm:ml-auto sm:w-60">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a worker" aria-label="Find a worker" />
        </InputGroup>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Regular workers" value={reg.data?.counts.total ?? "-"} />
        <Stat label="Present" value={live.PRESENT} tone="success" />
        <Stat label="Absent" value={live.ABSENT} tone={live.ABSENT ? "error" : undefined} />
        <Stat label="Half-day" value={live.HALF_DAY} />
        <Stat label="Not marked" value={live.unmarked} tone={live.unmarked ? "warning" : undefined} hint={live.other ? `${live.other} on leave / off` : undefined} />
        <Stat label="Wages for the day" value={formatINR(live.wages.toFixed(2))} hint="Incl. overtime" />
      </div>

      {canWrite && (reg.data?.rows.length ?? 0) > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border bg-sidebar/40 px-3 py-2 text-sm">
          {selected.length ? (
            <>
              <span className="font-medium">{selected.length} selected:</span>
              {(["PRESENT", "ABSENT", "HALF_DAY", ...MORE] as AttendanceStatus[]).map((s) => (
                <Button key={s} size="xs" variant="outline" onClick={() => setMany(selected, s)}>
                  {ATTENDANCE_STATUS_LABEL[s]}
                </Button>
              ))}
              <Button size="xs" variant="ghost" onClick={() => setSelected([])}>
                Clear selection
              </Button>
            </>
          ) : (
            <>
              <span className="text-muted-foreground">Quick:</span>
              <Button size="xs" variant="outline" disabled={!unmarkedIds.length} onClick={() => setMany(unmarkedIds, "PRESENT")}>
                Mark all unmarked present ({unmarkedIds.length})
              </Button>
              <Button size="xs" variant="outline" disabled={!unmarkedIds.length} onClick={() => setMany(unmarkedIds, "WEEKLY_OFF")}>
                Unmarked → weekly off
              </Button>
              <Button size="xs" variant="outline" disabled={!unmarkedIds.length} onClick={() => setMany(unmarkedIds, "HOLIDAY")}>
                Unmarked → holiday
              </Button>
              <span className="text-xs text-muted-foreground max-sm:hidden">Tick workers to mark several at once.</span>
            </>
          )}
        </div>
      )}

      <div className="mt-3 overflow-x-auto rounded-xl border bg-card">
        {reg.error ? (
          <ErrorState error={reg.error} onRetry={() => reg.refetch()} />
        ) : !outletId || reg.isLoading ? (
          <div className="grid gap-2 p-4">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </div>
        ) : !reg.data?.rows.length ? (
          <Empty className="py-14">
            <EmptyHeader>
              <EmptyTitle>No regular workers at this outlet</EmptyTitle>
              <EmptyDescription>Add regular workers (with this outlet as their outlet) to keep a daily register. Occasional labour is recorded under Occasional jobs.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table className="min-w-[980px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox
                    checked={allIds.length > 0 && allIds.every((id) => selected.includes(id))}
                    onCheckedChange={(v) => setSelected(v ? allIds : [])}
                    aria-label="Select all workers"
                    disabled={!canWrite}
                  />
                </TableHead>
                <TableHead>Worker</TableHead>
                <TableHead className="text-right">Day wage</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>In</TableHead>
                <TableHead>Out</TableHead>
                <TableHead>OT hrs</TableHead>
                <TableHead>Remarks</TableHead>
                <TableHead className="text-right">Wage</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const m = markOf(r);
                const locked = !!r.attendance?.locked;
                const elsewhere = r.attendance && r.attendance.outlet.id !== outletId;
                const dirty = !!edits[r.worker.id] && !same(edits[r.worker.id]!, fromRow(r));
                const wage = m.status && rules ? attendanceWage({ status: m.status, date, wageType: "DAILY", wageRate: r.attendance?.dayRate ?? r.dayRate, overtimeHours: m.overtimeHours || "0" }, rules).wageAmount : null;
                const worked = m.status === "PRESENT" || m.status === "HALF_DAY";
                return (
                  <TableRow key={r.worker.id} className={cn(dirty && "bg-brand-soft/40", !m.status && "bg-warning/4")}>
                    <TableCell>
                      <Checkbox
                        checked={selected.includes(r.worker.id)}
                        disabled={locked || !canWrite}
                        onCheckedChange={(v) => setSelected((s) => (v ? [...s, r.worker.id] : s.filter((x) => x !== r.worker.id)))}
                        aria-label={`Select ${r.worker.name}`}
                      />
                    </TableCell>
                    <TableCell>
                      <Link href={workerHref(r.worker.id)} className="font-medium hover:underline">
                        {r.worker.name}
                      </Link>
                      <div className="text-xs text-muted-foreground">
                        {r.worker.code}
                        {r.worker.designation ? ` · ${r.worker.designation}` : ""}
                        {elsewhere ? ` · marked at ${r.attendance!.outlet.name}` : ""}
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular text-muted-foreground">{formatINR(r.attendance?.dayRate ?? r.dayRate)}</TableCell>
                    <TableCell>
                      {locked ? (
                        <Tooltip>
                          <TooltipTrigger render={<span className="inline-flex items-center gap-1.5 text-sm" />}>
                            <Lock className="size-3.5 text-muted-foreground" /> {ATTENDANCE_STATUS_LABEL[m.status!]}
                          </TooltipTrigger>
                          <TooltipPopup>In approved payroll {r.attendance!.payrollNumber}. Cancel that payroll to correct this day.</TooltipPopup>
                        </Tooltip>
                      ) : (
                        <div className="flex items-center gap-1" role="group" aria-label={`Attendance for ${r.worker.name}`}>
                          {QUICK.map((qk) => (
                            <button
                              key={qk.status}
                              type="button"
                              data-on={m.status === qk.status}
                              disabled={!canWrite}
                              onClick={() => set(r, { status: qk.status })}
                              className={cn("size-8 rounded-md border text-sm font-semibold transition-colors hover:bg-accent disabled:opacity-60", qk.cls)}
                              aria-pressed={m.status === qk.status}
                              title={ATTENDANCE_STATUS_LABEL[qk.status]}
                            >
                              {qk.short}
                            </button>
                          ))}
                          <Menu>
                            <MenuTrigger
                              disabled={!canWrite}
                              render={
                                <button
                                  type="button"
                                  data-on={!!m.status && MORE.includes(m.status)}
                                  className="h-8 rounded-md border px-2 text-xs whitespace-nowrap hover:bg-accent data-[on=true]:border-info data-[on=true]:bg-info/10 data-[on=true]:font-semibold"
                                />
                              }
                            >
                              {m.status && MORE.includes(m.status) ? ATTENDANCE_STATUS_LABEL[m.status] : "More"}
                            </MenuTrigger>
                            <MenuPopup>
                              {MORE.map((s) => (
                                <MenuItem key={s} onClick={() => set(r, { status: s })}>
                                  {ATTENDANCE_STATUS_LABEL[s]}
                                </MenuItem>
                              ))}
                            </MenuPopup>
                          </Menu>
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <Input type="time" nativeInput size="sm" className="w-24" value={m.inTime} disabled={locked || !canWrite || !worked} onChange={(e) => set(r, { inTime: e.target.value })} aria-label={`In time for ${r.worker.name}`} />
                    </TableCell>
                    <TableCell>
                      <Input type="time" nativeInput size="sm" className="w-24" value={m.outTime} disabled={locked || !canWrite || !worked} onChange={(e) => set(r, { outTime: e.target.value })} aria-label={`Out time for ${r.worker.name}`} />
                    </TableCell>
                    <TableCell>
                      <Input
                        size="sm"
                        nativeInput
                        inputMode="decimal"
                        className="w-16 tabular"
                        placeholder="0"
                        value={m.overtimeHours}
                        disabled={locked || !canWrite || !worked}
                        onChange={(e) => /^\d{0,2}(\.\d{0,2})?$/.test(e.target.value) && set(r, { overtimeHours: e.target.value })}
                        aria-label={`Overtime hours for ${r.worker.name}`}
                      />
                    </TableCell>
                    <TableCell>
                      <Input size="sm" className="w-40" value={m.remarks} maxLength={300} disabled={locked || !canWrite || !m.status} onChange={(e) => set(r, { remarks: e.target.value })} aria-label={`Remarks for ${r.worker.name}`} />
                    </TableCell>
                    <TableCell className="text-right tabular">{wage === null ? <span className="text-xs text-warning-foreground">Not marked</span> : formatINR(wage)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>

      {canWrite && (
        <div className="sticky bottom-0 mt-3 flex flex-wrap items-center justify-end gap-2 border-t bg-background/95 py-3 backdrop-blur">
          <span className="mr-auto text-sm text-muted-foreground">
            {changed.length ? `${changed.length} unsaved${corrections.length ? ` (${corrections.length} correction${corrections.length > 1 ? "s" : ""})` : ""}` : "All marks saved"}
          </span>
          {changed.length > 0 && (
            <Button variant="ghost" onClick={() => setEdits({})}>
              Discard
            </Button>
          )}
          <Button disabled={!changed.length} loading={save.isPending && !askReason} onClick={() => (corrections.length ? setAskReason(true) : save.mutate())}>
            <Save /> Save attendance
          </Button>
        </div>
      )}

      <Dialog open={askReason} onOpenChange={setAskReason}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Correcting saved attendance</DialogTitle>
            <DialogDescription>
              {corrections.map((r) => r.worker.name).join(", ")} {corrections.length > 1 ? "were" : "was"} already marked for this day. The change is kept in each worker&apos;s history.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="grid gap-1.5 text-sm font-medium">
              Reason (optional)
              <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="e.g. Left early, marked by mistake" />
            </label>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Back</DialogClose>
            <Button loading={save.isPending} onClick={() => save.mutate()}>
              Save {changed.length} mark{changed.length > 1 ? "s" : ""}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </PageBody>
  );
}
