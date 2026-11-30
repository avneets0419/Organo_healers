"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Banknote, CalendarCheck, Pencil, Power, Trash2, Wallet } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ATTENDANCE_STATUSES, ATTENDANCE_STATUS_LABEL, dec, formatINR, formatPhone, LABOUR_PAY_FREQUENCY_LABEL, LABOUR_TYPE_LABEL, LABOUR_WAGE_TYPE_LABEL, PAYMENT_METHOD_LABEL, type AttendanceStatus, type PaymentMethod } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { SectionCard } from "@/components/common/section-card";
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { useCan } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDate, fmtDateTime, isoDay } from "@/lib/format";
import { jobHref, type LabourJob, type LabourPayment, type Payroll, type WorkerDetail } from "@/lib/labour";
import { toast } from "@/lib/toast";
import { AttendanceBadge, JobStatusBadge, PayStatusBadge, Stat } from "./labour-ui";
import { LabourPaymentDialog, type PayMode } from "./labour-payment-dialog";
import { VoidPaymentButton } from "./labour-payments-view";
import { WorkerFormSheet } from "./worker-form-sheet";

type Tab = "overview" | "attendance" | "jobs" | "wages" | "payments" | "activity";

export function WorkerProfile({ id }: { id: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const canWrite = useCan("labour:write");
  const canPay = useCan("labour:pay");
  const [tab, setTab] = useState<Tab>("overview");
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState<PayMode | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const q = useQuery({ queryKey: ["labour", "worker", id], queryFn: () => api.get<WorkerDetail>(`/labour/workers/${id}`) });
  const w = q.data;

  const toggle = useMutation({
    mutationFn: () => api.post(`/labour/workers/${id}/active`, { active: !w!.active }),
    onSuccess: () => (qc.invalidateQueries({ queryKey: ["labour"] }), toast.success(w!.active ? `${w!.name} deactivated` : `${w!.name} is active again`)),
    onError: (e) => toast.error(e),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/labour/workers/${id}`),
    onSuccess: () => (qc.invalidateQueries({ queryKey: ["labour"] }), toast.success("Worker deleted"), router.push("/labour/workers")),
    onError: (e) => (toast.error(e), setConfirmDelete(false)),
  });

  if (q.error) return <PageBody><ErrorState error={q.error} onRetry={() => q.refetch()} /></PageBody>;
  if (!w) return <PageBody><Skeleton className="h-40" /></PageBody>;
  const b = w.balance;

  return (
    <PageBody>
      <Link href="/labour/workers" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Workers
      </Link>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {w.name}
            <Badge variant={w.type === "REGULAR" ? "info" : "secondary"} size="sm">
              {LABOUR_TYPE_LABEL[w.type]}
            </Badge>
            {!w.active && <Badge variant="outline" size="sm">Inactive</Badge>}
          </span>
        }
        description={[w.code, w.designation, w.phone && formatPhone(w.phone), w.outlet.name].filter(Boolean).join(" · ")}
        actions={
          <>
            {canPay && (
              <>
                <Button size="sm" onClick={() => setPaying("WAGE")} disabled={dec(b.outstandingWages).lte(0)}>
                  <Banknote /> Pay wages
                </Button>
                <Button size="sm" variant="outline" onClick={() => setPaying("ADVANCE")}>
                  <Wallet /> Give advance
                </Button>
              </>
            )}
            {canWrite && w.type === "REGULAR" && w.active && (
              <Button size="sm" variant="outline" render={<Link href="/labour/attendance" />}>
                <CalendarCheck /> Register
              </Button>
            )}
            {canWrite && (
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Pencil /> Edit
              </Button>
            )}
          </>
        }
      />

      <div className="mt-5 grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Stat label="Wages earned" value={formatINR(b.earned)} hint="Approved payroll + completed jobs" />
        <Stat label="Wages paid" value={formatINR(dec(b.paidWages).plus(dec(b.advancesRecovered)).toFixed(2))} hint={dec(b.advancesRecovered).gt(0) ? `incl. ${formatINR(b.advancesRecovered)} from advances` : undefined} />
        <Stat label="Advance to recover" value={formatINR(b.advanceOutstanding)} hint={`${formatINR(b.advancesGiven)} given in all`} tone={dec(b.advanceOutstanding).gt(0) ? "warning" : undefined} />
        <Stat label={dec(b.net).lt(0) ? "Worker owes" : "Balance owed to worker"} value={formatINR(dec(b.net).abs().toFixed(2))} tone={dec(b.net).gt(0) ? "error" : dec(b.net).lt(0) ? "warning" : "success"} hint="After advances" />
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="mt-5">
        <TabsList className="max-w-full overflow-x-auto">
          <TabsTab value="overview">Overview</TabsTab>
          {w.type === "REGULAR" || dec(w.notInPayroll.amount).gt(0) ? <TabsTab value="attendance">Attendance</TabsTab> : null}
          <TabsTab value="jobs">Jobs</TabsTab>
          <TabsTab value="wages">Wage history</TabsTab>
          <TabsTab value="payments">Payments & advances</TabsTab>
          <TabsTab value="activity">Activity</TabsTab>
        </TabsList>
      </Tabs>

      <div className="mt-4">
        {tab === "overview" && (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <SectionCard title="How the balance is worked out">
              <dl className="grid gap-1.5 text-sm">
                <Line label="Wages earned (approved payroll and completed jobs)" value={formatINR(b.earned)} />
                <Line label="Less: wages paid" value={`-${formatINR(b.paidWages)}`} />
                <Line label="Less: advances recovered from wages" value={`-${formatINR(b.advancesRecovered)}`} />
                <Line label="Wages still owed" value={formatINR(b.outstandingWages)} strong />
                <Line label="Advances given" value={formatINR(b.advancesGiven)} muted />
                <Line label="Less: recovered" value={`-${formatINR(b.advancesRecovered)}`} muted />
                <Line label="Advance still to recover" value={formatINR(b.advanceOutstanding)} strong />
                <div className="mt-1 border-t pt-2">
                  <Line label={dec(b.net).lt(0) ? "Net: the worker owes" : "Net owed to the worker"} value={formatINR(dec(b.net).abs().toFixed(2))} strong />
                </div>
              </dl>
              <p className="mt-3 text-xs text-muted-foreground">Advances are money paid ahead: they are never counted as wages earned, and reduce what is owed only when recovered.</p>
              {dec(w.notInPayroll.amount).gt(0) && (
                <p className="mt-2 rounded-lg bg-info/8 px-3 py-2 text-xs">
                  {w.notInPayroll.days} attendance day{w.notInPayroll.days > 1 ? "s" : ""} ({fmtDate(w.notInPayroll.from)} to {fmtDate(w.notInPayroll.to)}) worth about {formatINR(w.notInPayroll.amount)} are not in a payroll yet. They become owed when payroll is approved.
                </p>
              )}
            </SectionCard>
            <div className="grid content-start gap-4">
              <SectionCard title="Owed now" action={canPay && w.advances.length > 0 && w.dues.length > 0 && <Button size="xs" variant="outline" onClick={() => setPaying("RECOVER")}>Recover advance</Button>}>
                {w.dues.length ? (
                  <ul className="grid gap-1.5 text-sm">
                    {w.dues.map((d) => (
                      <li key={d.id} className="flex justify-between gap-2">
                        <span>
                          <span className="font-medium tabular">{d.number}</span> <span className="text-muted-foreground">{d.label}</span>
                        </span>
                        <span className="tabular">{formatINR(d.outstanding)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">Nothing owed.</p>
                )}
              </SectionCard>
              <SectionCard title="Details">
                <dl className="grid gap-1.5 text-sm">
                  <Line label="Wage" value={dec(w.wageRate).gt(0) ? `${formatINR(w.wageRate)} ${w.type === "REGULAR" ? LABOUR_WAGE_TYPE_LABEL[w.wageType].toLowerCase() : "(usual rate)"}` : "-"} />
                  <Line label="Paid" value={LABOUR_PAY_FREQUENCY_LABEL[w.payFrequency]} />
                  {w.joiningDate && <Line label="Joined" value={fmtDate(w.joiningDate)} />}
                  {w.address && <Line label="Address" value={w.address} />}
                  {w.notes && <Line label="Notes" value={w.notes} />}
                </dl>
                {canWrite && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button size="xs" variant="outline" loading={toggle.isPending} onClick={() => toggle.mutate()}>
                      <Power /> {w.active ? "Deactivate" : "Reactivate"}
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(true)}>
                      <Trash2 /> Delete
                    </Button>
                  </div>
                )}
              </SectionCard>
            </div>
          </div>
        )}
        {tab === "attendance" && <AttendanceTab id={id} />}
        {tab === "jobs" && <JobsTab id={id} />}
        {tab === "wages" && <WagesTab id={id} />}
        {tab === "payments" && <PaymentsTab id={id} canPay={canPay} />}
        {tab === "activity" && <ActivityTab id={id} />}
      </div>

      <WorkerFormSheet open={editing} onOpenChange={setEditing} worker={w} />
      <LabourPaymentDialog open={!!paying} onOpenChange={(o) => !o && setPaying(null)} worker={w} mode={paying ?? "WAGE"} />
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {w.name}?</AlertDialogTitle>
            <AlertDialogDescription>Only a worker with no attendance, jobs or payments can be deleted. Anyone with history is deactivated instead, so the records stay.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>Keep</AlertDialogClose>
            <Button variant="destructive" loading={remove.isPending} onClick={() => remove.mutate()}>
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </PageBody>
  );
}

function Line({ label, value, strong, muted }: { label: string; value: React.ReactNode; strong?: boolean; muted?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 ${muted ? "text-muted-foreground" : ""}`}>
      <dt className={strong ? "font-medium" : "text-muted-foreground"}>{label}</dt>
      <dd className={`text-right tabular ${strong ? "font-semibold" : ""}`}>{value}</dd>
    </div>
  );
}

function monthStart(d = isoDay()) {
  return `${d.slice(0, 8)}01`;
}

function AttendanceTab({ id }: { id: string }) {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(isoDay());
  const q = useQuery({
    queryKey: ["labour", "worker", id, "attendance", from, to],
    queryFn: () => api.get<Array<{ id: string; date: string; status: AttendanceStatus; inTime: string | null; outTime: string | null; overtimeHours: string; wageAmount: string; remarks: string | null; outlet: { name: string }; payroll: { number: string } | null }>>(`/labour/workers/${id}/attendance`, { from, to }),
  });
  const rows = q.data ?? [];
  const counts = Object.fromEntries(ATTENDANCE_STATUSES.map((s) => [s, rows.filter((r) => r.status === s).length]));
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input type="date" nativeInput size="sm" className="w-40" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} aria-label="From" />
        <span className="text-sm text-muted-foreground">to</span>
        <Input type="date" nativeInput size="sm" className="w-40" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} aria-label="To" />
        <span className="text-sm text-muted-foreground">
          {ATTENDANCE_STATUSES.filter((s) => counts[s]).map((s) => `${ATTENDANCE_STATUS_LABEL[s]} ${counts[s]}`).join(" · ") || "No days marked"}
        </span>
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table className="min-w-[640px]">
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>In / out</TableHead>
              <TableHead className="text-right">OT hrs</TableHead>
              <TableHead className="text-right">Wage</TableHead>
              <TableHead>Outlet</TableHead>
              <TableHead>Payroll</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="tabular">{fmtDate(r.date)}</TableCell>
                <TableCell>
                  <AttendanceBadge status={r.status} />
                  {r.remarks && <div className="text-xs text-muted-foreground">{r.remarks}</div>}
                </TableCell>
                <TableCell className="tabular text-muted-foreground">{r.inTime || r.outTime ? `${r.inTime ?? "?"} – ${r.outTime ?? "?"}` : "-"}</TableCell>
                <TableCell className="text-right tabular">{dec(r.overtimeHours).gt(0) ? r.overtimeHours : "-"}</TableCell>
                <TableCell className="text-right tabular">{formatINR(r.wageAmount)}</TableCell>
                <TableCell className="text-muted-foreground">{r.outlet.name}</TableCell>
                <TableCell className="text-muted-foreground">{r.payroll?.number ?? "Not yet"}</TableCell>
              </TableRow>
            ))}
            {!rows.length && !q.isLoading && (
              <TableRow>
                <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                  No attendance in this period.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function JobsTab({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["labour", "jobs", { workerId: id }], queryFn: () => api.page<LabourJob>("/labour/jobs", { workerId: id, pageSize: 100 }) });
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[640px]">
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>Job</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Their wage</TableHead>
            <TableHead className="text-right">Paid</TableHead>
            <TableHead>Payment</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(q.data?.data ?? []).map((j) => {
            const mine = j.workers.find((x) => x.workerId === id);
            return (
              <TableRow key={j.id}>
                <TableCell className="tabular">{fmtDate(j.date)}</TableCell>
                <TableCell>
                  <Link href={jobHref(j.id)} className="font-medium hover:underline">
                    {j.title}
                  </Link>
                  <div className="text-xs text-muted-foreground">{j.number}{j.customer ? ` · ${j.customer.name}` : ""}</div>
                </TableCell>
                <TableCell>
                  <JobStatusBadge status={j.status} />
                </TableCell>
                <TableCell className="text-right tabular">{mine ? formatINR(mine.amount) : "-"}</TableCell>
                <TableCell className="text-right tabular">{mine ? formatINR(mine.paid) : "-"}</TableCell>
                <TableCell>{mine && j.status === "COMPLETED" ? <PayStatusBadge status={mine.paymentStatus} /> : <span className="text-xs text-muted-foreground">Owed when completed</span>}</TableCell>
              </TableRow>
            );
          })}
          {!q.data?.data.length && !q.isLoading && (
            <TableRow>
              <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                No jobs yet.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function WagesTab({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["labour", "payroll", { workerId: id }], queryFn: () => api.page<Payroll>("/labour/payroll", { workerId: id, pageSize: 100 }) });
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[720px]">
        <TableHeader>
          <TableRow>
            <TableHead>Payroll</TableHead>
            <TableHead>Period</TableHead>
            <TableHead className="text-right">Paid days</TableHead>
            <TableHead className="text-right">Basic</TableHead>
            <TableHead className="text-right">OT</TableHead>
            <TableHead className="text-right">+/- adj.</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Outstanding</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(q.data?.data ?? []).map((p) => (
            <TableRow key={p.id} className={p.status === "CANCELLED" ? "opacity-60" : undefined}>
              <TableCell>
                <span className="font-medium tabular">{p.number}</span>
                {p.status === "CANCELLED" && <div className="text-xs text-muted-foreground">Cancelled: {p.cancelReason}</div>}
              </TableCell>
              <TableCell className="tabular text-muted-foreground">
                {fmtDate(p.periodFrom)} – {fmtDate(p.periodTo)}
              </TableCell>
              <TableCell className="text-right tabular">{p.summary.paidDays}</TableCell>
              <TableCell className="text-right tabular">{formatINR(p.basic)}</TableCell>
              <TableCell className="text-right tabular">{formatINR(p.overtime)}</TableCell>
              <TableCell className="text-right tabular">{formatINR(dec(p.allowances).minus(dec(p.deductions)).toFixed(2))}</TableCell>
              <TableCell className="text-right font-medium tabular">{formatINR(p.total)}</TableCell>
              <TableCell className="text-right tabular">{p.status === "APPROVED" ? formatINR(p.outstanding) : "-"}</TableCell>
            </TableRow>
          ))}
          {!q.data?.data.length && !q.isLoading && (
            <TableRow>
              <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                No payroll yet.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function PaymentsTab({ id, canPay }: { id: string; canPay: boolean }) {
  const q = useQuery({ queryKey: ["labour", "payments", { workerId: id }], queryFn: () => api.page<LabourPayment>("/labour/payments", { workerId: id, pageSize: 100 }) });
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[720px]">
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>No.</TableHead>
            <TableHead>For</TableHead>
            <TableHead>Mode</TableHead>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {(q.data?.data ?? []).map((p) => (
            <TableRow key={p.id} className={p.voidedAt ? "opacity-60" : undefined}>
              <TableCell className="tabular">{fmtDate(p.paidAt)}</TableCell>
              <TableCell className="tabular">{p.number}</TableCell>
              <TableCell>
                {p.kind === "ADVANCE" ? (
                  <Badge variant="warning" size="sm">Advance</Badge>
                ) : (
                  <span className="text-sm">{p.allocations.map((a) => a.payroll?.number ?? a.jobWorker?.job.number).join(", ")}</span>
                )}
                {p.kind === "ADVANCE" && p.allocations.length > 0 && <div className="text-xs text-muted-foreground">Recovered against {p.allocations.map((a) => a.payroll?.number ?? a.jobWorker?.job.number).join(", ")}</div>}
                {p.voidedAt && <div className="text-xs text-destructive-foreground">Voided: {p.voidReason}</div>}
              </TableCell>
              <TableCell className="text-muted-foreground">
                {PAYMENT_METHOD_LABEL[p.method as PaymentMethod]}
                {p.reference ? ` · ${p.reference}` : ""}
              </TableCell>
              <TableCell className="text-right font-medium tabular">{formatINR(p.amount)}</TableCell>
              <TableCell className="text-right">{canPay && !p.voidedAt && <VoidPaymentButton payment={p} />}</TableCell>
            </TableRow>
          ))}
          {!q.data?.data.length && !q.isLoading && (
            <TableRow>
              <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                No payments yet.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

const ACTION_LABEL: Record<string, string> = {
  "labour.worker.created": "Worker added",
  "labour.worker.updated": "Details changed",
  "labour.worker.deactivated": "Deactivated",
  "labour.worker.reactivated": "Reactivated",
  "labour.attendance.corrected": "Attendance corrected",
  "labour.attendance.cleared": "Attendance mark removed",
  "labour.advance.recovered": "Advance recovered from wages",
};

function ActivityTab({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["labour", "worker", id, "activity"], queryFn: () => api.get<Array<{ id: string; action: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; createdAt: string; user: { name: string } | null }>>(`/labour/workers/${id}/activity`) });
  const rows = q.data ?? [];
  const describe = (r: (typeof rows)[number]) => {
    const b = r.before ?? {};
    const a = r.after ?? {};
    if (r.action === "labour.attendance.corrected")
      return `${fmtDate(String(a.date))}: ${ATTENDANCE_STATUS_LABEL[b.status as AttendanceStatus] ?? b.status} (${formatINR(String(b.wageAmount))}) → ${ATTENDANCE_STATUS_LABEL[a.status as AttendanceStatus] ?? a.status} (${formatINR(String(a.wageAmount))})${a.reason ? `. Reason: ${a.reason}` : ""}`;
    if (r.action === "labour.attendance.cleared") return `${fmtDate(String(b.date))}: ${ATTENDANCE_STATUS_LABEL[b.status as AttendanceStatus] ?? b.status} removed${a.reason ? `. Reason: ${a.reason}` : ""}`;
    if (r.action === "labour.worker.updated" && b.wageRate !== a.wageRate) return `Wage ${formatINR(String(b.wageRate))} → ${formatINR(String(a.wageRate))}${b.type !== a.type ? `; ${String(b.type).toLowerCase()} → ${String(a.type).toLowerCase()}` : ""}`;
    if (r.action === "labour.worker.updated" && b.type !== a.type) return `${String(b.type).toLowerCase()} → ${String(a.type).toLowerCase()}`;
    return "";
  };
  return (
    <SectionCard>
      {rows.length ? (
        <ul className="grid gap-3 text-sm">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap justify-between gap-2 border-b pb-2 last:border-0 last:pb-0">
              <span>
                <span className="font-medium">{ACTION_LABEL[r.action] ?? r.action}</span>
                {describe(r) && <span className="text-muted-foreground"> · {describe(r)}</span>}
              </span>
              <span className="text-xs text-muted-foreground">
                {fmtDateTime(r.createdAt)}
                {r.user ? ` · ${r.user.name}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{q.isLoading ? "Loading…" : "No changes recorded yet."}</p>
      )}
    </SectionCard>
  );
}
