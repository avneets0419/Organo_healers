import { Prisma } from "@prisma/client";
import { ATTENDANCE_STATUS_LABEL, ATTENDANCE_STATUSES, D, dec, LABOUR_JOB_STATUS_LABEL, LABOUR_TYPE_LABEL, PAYMENT_METHOD_LABEL, type AttendanceStatus, type PaymentMethod } from "@organo/shared";
import { ApiError } from "../../lib/http";
import type { OutletScope } from "../../lib/outlets";
import { prisma } from "../../lib/prisma";
import { fromDbDate, toDbDate } from "../accounting/engine";
import { balancesFor, openAdvances, openDues } from "./labour.service";

/**
 * Labour reports, all in one shape (columns + rows + summary) so the web table
 * and CSV export are shared. Amounts are strings, never floats. Outlet scope:
 * the outlets the user may see (owner: everything, consolidated).
 */

type ColType = "date" | "money" | "count" | "text" | "status" | "link";
interface Column {
  key: string;
  label: string;
  type?: ColType;
}
type Row = Record<string, string | number | null> & { id: string; href?: string };
export interface LabourReport {
  columns: Column[];
  rows: Row[];
  summary: Array<{ label: string; value: string; type: "money" | "count" }>;
  truncated?: boolean;
}

export const LABOUR_REPORTS = ["daily-attendance", "monthly-attendance", "worker-attendance", "wage-register", "payments", "outstanding", "advances", "jobs", "outlet-cost", "customer-cost"] as const;
export type LabourReportKey = (typeof LABOUR_REPORTS)[number];

interface Filters {
  from: string;
  to: string;
  workerId?: string;
  type?: "REGULAR" | "OCCASIONAL";
  jobStatus?: string;
}

const LIMIT = 2000;
const sum = (rows: Row[], key: string) => rows.reduce((s, r) => s.plus(dec(String(r[key] ?? 0))), new D(0)).toFixed(2);
const scoped = (scope: OutletScope) => (scope ? { outletId: { in: scope } } : {});
const range = (f: Filters) => ({ gte: toDbDate(f.from), lte: toDbDate(f.to) });

export async function labourReport(key: LabourReportKey, f: Filters, scope: OutletScope): Promise<LabourReport> {
  if (f.from > f.to) throw ApiError.badRequest("The period ends before it starts");
  switch (key) {
    case "daily-attendance":
    case "worker-attendance":
      return attendanceList(key, f, scope);
    case "monthly-attendance":
      return attendanceSummary(f, scope);
    case "wage-register":
      return wageRegister(f, scope);
    case "payments":
      return payments(f, scope);
    case "outstanding":
      return outstanding(f, scope);
    case "advances":
      return advances(f, scope);
    case "jobs":
      return jobs(f, scope);
    case "outlet-cost":
      return outletCost(f, scope);
    case "customer-cost":
      return customerCost(f, scope);
  }
}

/** 1 / 3. Day-by-day marks (daily: one date or a range; worker-wise: filter by worker). */
async function attendanceList(key: LabourReportKey, f: Filters, scope: OutletScope): Promise<LabourReport> {
  if (key === "worker-attendance" && !f.workerId) throw ApiError.badRequest("Choose a worker");
  const rows = await prisma.labourAttendance.findMany({
    where: { ...scoped(scope), date: range(f), ...(f.workerId ? { workerId: f.workerId } : {}) },
    include: { worker: { select: { id: true, code: true, name: true } }, outlet: { select: { name: true } }, payroll: { select: { number: true } } },
    orderBy: [{ date: "asc" }, { worker: { name: "asc" } }],
    take: LIMIT + 1,
  });
  const out: Row[] = rows.slice(0, LIMIT).map((a) => ({
    id: a.id,
    href: `/labour/workers/${a.worker.id}`,
    date: fromDbDate(a.date),
    worker: `${a.worker.name} (${a.worker.code})`,
    outlet: a.outlet.name,
    status: ATTENDANCE_STATUS_LABEL[a.status as AttendanceStatus],
    inTime: a.inTime ?? "",
    outTime: a.outTime ?? "",
    overtimeHours: a.overtimeHours.toString(),
    wage: a.wageAmount.toFixed(2),
    payroll: a.payroll?.number ?? "Not yet",
    remarks: a.remarks ?? "",
  }));
  const present = rows.filter((r) => r.status === "PRESENT").length;
  return {
    columns: [
      { key: "date", label: "Date", type: "date" },
      { key: "worker", label: "Worker", type: "link" },
      { key: "outlet", label: "Outlet" },
      { key: "status", label: "Status", type: "status" },
      { key: "inTime", label: "In" },
      { key: "outTime", label: "Out" },
      { key: "overtimeHours", label: "OT hours", type: "count" },
      { key: "wage", label: "Wage", type: "money" },
      { key: "payroll", label: "Payroll" },
      { key: "remarks", label: "Remarks" },
    ],
    rows: out,
    summary: [
      { label: "Days marked", value: String(rows.length), type: "count" },
      { label: "Present", value: String(present), type: "count" },
      { label: "Wages", value: sum(out, "wage"), type: "money" },
    ],
    truncated: rows.length > LIMIT,
  };
}

/** 2. Per worker for the period: days by status and the wages they come to. */
async function attendanceSummary(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const groups = await prisma.labourAttendance.groupBy({ by: ["workerId", "status"], where: { ...scoped(scope), date: range(f), ...(f.workerId ? { workerId: f.workerId } : {}) }, _count: true, _sum: { wageAmount: true, overtimeAmount: true, overtimeHours: true } });
  const workers = await prisma.labourWorker.findMany({ where: { id: { in: [...new Set(groups.map((g) => g.workerId))] } }, select: { id: true, code: true, name: true }, orderBy: { name: "asc" } });
  const rows: Row[] = workers.map((w) => {
    const mine = groups.filter((g) => g.workerId === w.id);
    const c = (s: AttendanceStatus) => mine.find((g) => g.status === s)?._count ?? 0;
    const wages = mine.reduce((s, g) => s.plus(dec(g._sum.wageAmount?.toString())), new D(0));
    const ot = mine.reduce((s, g) => s.plus(dec(g._sum.overtimeAmount?.toString())), new D(0));
    return {
      id: w.id,
      href: `/labour/workers/${w.id}`,
      worker: `${w.name} (${w.code})`,
      ...Object.fromEntries(ATTENDANCE_STATUSES.map((s) => [s, c(s)])),
      marked: mine.reduce((n, g) => n + g._count, 0),
      overtime: ot.toFixed(2),
      wages: wages.toFixed(2),
    };
  });
  return {
    columns: [
      { key: "worker", label: "Worker", type: "link" },
      ...ATTENDANCE_STATUSES.map((s) => ({ key: s, label: ATTENDANCE_STATUS_LABEL[s], type: "count" as const })),
      { key: "marked", label: "Days marked", type: "count" },
      { key: "overtime", label: "Overtime", type: "money" },
      { key: "wages", label: "Wages (incl. OT)", type: "money" },
    ],
    rows,
    summary: [
      { label: "Workers", value: String(rows.length), type: "count" },
      { label: "Wages", value: sum(rows, "wages"), type: "money" },
    ],
  };
}

/** 4. Wage register: earned in the period (attendance and jobs), paid, advances, owed today. */
async function wageRegister(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const workers = await prisma.labourWorker.findMany({ where: { ...scoped(scope), ...(f.type ? { type: f.type } : {}), ...(f.workerId ? { id: f.workerId } : {}) }, orderBy: { name: "asc" }, take: LIMIT });
  const ids = workers.map((w) => w.id);
  const [att, jobs, pay, bal] = await Promise.all([
    prisma.labourAttendance.groupBy({ by: ["workerId"], where: { workerId: { in: ids }, ...scoped(scope), date: range(f) }, _sum: { wageAmount: true, overtimeAmount: true } }),
    prisma.labourJobWorker.groupBy({ by: ["workerId"], where: { workerId: { in: ids }, job: { ...scoped(scope), status: "COMPLETED", date: range(f) } }, _sum: { amount: true } }),
    prisma.labourPayment.groupBy({ by: ["workerId", "kind"], where: { workerId: { in: ids }, ...scoped(scope), voidedAt: null, paidAt: range(f) }, _sum: { amount: true } }),
    balancesFor(ids),
  ]);
  const rows: Row[] = workers
    .map((w) => {
      const a = att.find((x) => x.workerId === w.id);
      const j = jobs.find((x) => x.workerId === w.id);
      const total = dec(a?._sum.wageAmount?.toString());
      const ot = dec(a?._sum.overtimeAmount?.toString());
      const b = bal.get(w.id)!;
      return {
        id: w.id,
        href: `/labour/workers/${w.id}`,
        worker: `${w.name} (${w.code})`,
        type: LABOUR_TYPE_LABEL[w.type],
        basic: total.minus(ot).toFixed(2),
        overtime: ot.toFixed(2),
        jobs: dec(j?._sum.amount?.toString()).toFixed(2),
        earned: total.plus(dec(j?._sum.amount?.toString())).toFixed(2),
        paid: dec(pay.find((p) => p.workerId === w.id && p.kind === "WAGE")?._sum.amount?.toString()).toFixed(2),
        advances: dec(pay.find((p) => p.workerId === w.id && p.kind === "ADVANCE")?._sum.amount?.toString()).toFixed(2),
        owedNow: b.outstandingWages,
        advanceOpen: b.advanceOutstanding,
      };
    })
    .filter((r) => [r.earned, r.paid, r.advances, r.owedNow, r.advanceOpen].some((v) => !dec(v).isZero()));
  return {
    columns: [
      { key: "worker", label: "Worker", type: "link" },
      { key: "type", label: "Type" },
      { key: "basic", label: "Attendance wages", type: "money" },
      { key: "overtime", label: "Overtime", type: "money" },
      { key: "jobs", label: "Job wages", type: "money" },
      { key: "earned", label: "Earned in period", type: "money" },
      { key: "paid", label: "Wages paid", type: "money" },
      { key: "advances", label: "Advances given", type: "money" },
      { key: "owedNow", label: "Owed now (approved)", type: "money" },
      { key: "advanceOpen", label: "Advance to recover", type: "money" },
    ],
    rows,
    summary: [
      { label: "Earned in period", value: sum(rows, "earned"), type: "money" },
      { label: "Wages paid", value: sum(rows, "paid"), type: "money" },
      { label: "Advances given", value: sum(rows, "advances"), type: "money" },
      { label: "Owed now", value: sum(rows, "owedNow"), type: "money" },
    ],
  };
}

/** 5. Payments and advances paid in the period. */
async function payments(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const rows = await prisma.labourPayment.findMany({
    where: { ...scoped(scope), paidAt: range(f), ...(f.workerId ? { workerId: f.workerId } : {}) },
    include: { worker: { select: { id: true, code: true, name: true } }, outlet: { select: { name: true } }, account: { select: { name: true } } },
    orderBy: [{ paidAt: "asc" }, { createdAt: "asc" }],
    take: LIMIT,
  });
  const out: Row[] = rows.map((p) => ({
    id: p.id,
    href: `/labour/workers/${p.worker.id}`,
    date: fromDbDate(p.paidAt),
    number: p.number,
    worker: `${p.worker.name} (${p.worker.code})`,
    kind: p.kind === "ADVANCE" ? "Advance" : "Wages",
    method: PAYMENT_METHOD_LABEL[p.method as PaymentMethod],
    account: p.account.name,
    outlet: p.outlet.name,
    reference: p.reference ?? "",
    amount: p.voidedAt ? "0.00" : p.amount.toFixed(2),
    status: p.voidedAt ? "Voided" : "Paid",
  }));
  const by = (method: string) => out.filter((r) => r.method === method).reduce((s, r) => s.plus(dec(String(r.amount))), new D(0)).toFixed(2);
  return {
    columns: [
      { key: "date", label: "Date", type: "date" },
      { key: "number", label: "No." },
      { key: "worker", label: "Worker", type: "link" },
      { key: "kind", label: "For" },
      { key: "method", label: "Mode" },
      { key: "account", label: "From" },
      { key: "outlet", label: "Outlet" },
      { key: "reference", label: "Reference" },
      { key: "amount", label: "Amount", type: "money" },
      { key: "status", label: "Status", type: "status" },
    ],
    rows: out,
    summary: [
      { label: "Total paid", value: sum(out, "amount"), type: "money" },
      { label: "Cash", value: by("Cash"), type: "money" },
      { label: "UPI", value: by("UPI"), type: "money" },
      { label: "Bank transfer", value: by("Bank transfer"), type: "money" },
    ],
  };
}

/** 6. Wages owed today, payroll by payroll and job by job. */
async function outstanding(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const workers = await prisma.labourWorker.findMany({ where: { ...(f.workerId ? { id: f.workerId } : {}), ...(f.type ? { type: f.type } : {}) }, select: { id: true, code: true, name: true }, orderBy: { name: "asc" } });
  const outlets = new Map((await prisma.outlet.findMany({ select: { id: true, name: true } })).map((o) => [o.id, o.name]));
  const rows: Row[] = [];
  for (const w of workers) {
    for (const d of await openDues(w.id)) {
      if (scope && !scope.includes(d.outletId)) continue;
      rows.push({ id: `${d.kind}-${d.id}`, href: `/labour/workers/${w.id}`, worker: `${w.name} (${w.code})`, number: d.number, for: d.label, date: d.date, outlet: outlets.get(d.outletId) ?? "", amount: d.amount, paid: d.paid, outstanding: d.outstanding });
    }
  }
  return {
    columns: [
      { key: "worker", label: "Worker", type: "link" },
      { key: "number", label: "Payroll / job" },
      { key: "for", label: "For" },
      { key: "date", label: "Date", type: "date" },
      { key: "outlet", label: "Outlet" },
      { key: "amount", label: "Amount", type: "money" },
      { key: "paid", label: "Paid", type: "money" },
      { key: "outstanding", label: "Outstanding", type: "money" },
    ],
    rows,
    summary: [{ label: "Outstanding wages", value: sum(rows, "outstanding"), type: "money" }],
  };
}

/** 7. Advances still to be recovered, and those given in the period. */
async function advances(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const given = await prisma.labourPayment.findMany({ where: { ...scoped(scope), kind: "ADVANCE", voidedAt: null, ...(f.workerId ? { workerId: f.workerId } : {}) }, include: { worker: { select: { id: true, code: true, name: true } } }, orderBy: { paidAt: "asc" } });
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const p of given) {
    if (seen.has(p.workerId)) continue;
    seen.add(p.workerId);
    for (const a of await openAdvances(p.workerId)) rows.push({ id: a.id, href: `/labour/workers/${p.workerId}`, worker: `${p.worker.name} (${p.worker.code})`, number: a.number, date: a.date, amount: a.amount, recovered: a.recovered, outstanding: a.outstanding });
  }
  const inPeriod = given.filter((p) => fromDbDate(p.paidAt) >= f.from && fromDbDate(p.paidAt) <= f.to).reduce((s, p) => s.plus(dec(p.amount.toString())), new D(0));
  return {
    columns: [
      { key: "worker", label: "Worker", type: "link" },
      { key: "number", label: "Advance" },
      { key: "date", label: "Given on", type: "date" },
      { key: "amount", label: "Amount", type: "money" },
      { key: "recovered", label: "Recovered", type: "money" },
      { key: "outstanding", label: "To recover", type: "money" },
    ],
    rows,
    summary: [
      { label: "Advances to recover", value: sum(rows, "outstanding"), type: "money" },
      { label: "Given in period", value: inPeriod.toFixed(2), type: "money" },
    ],
  };
}

const jobWhere = (f: Filters, scope: OutletScope): Prisma.LabourJobWhereInput => ({
  ...scoped(scope),
  date: range(f),
  ...(f.jobStatus ? { status: f.jobStatus as "COMPLETED" } : { status: { not: "CANCELLED" } }),
  ...(f.workerId ? { workers: { some: { workerId: f.workerId } } } : {}),
});

/** 8. Occasional jobs: cost, paid and pending per job. */
async function jobs(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const list = await prisma.labourJob.findMany({
    where: jobWhere(f, scope),
    include: { outlet: { select: { name: true } }, customer: { select: { name: true } }, workers: { include: { allocations: { where: { payment: { voidedAt: null } }, select: { amount: true } } } } },
    orderBy: [{ date: "asc" }, { number: "asc" }],
    take: LIMIT,
  });
  const rows: Row[] = list.map((j) => {
    const total = j.workers.reduce((s, w) => s.plus(dec(w.amount.toString())), new D(0));
    const paid = j.workers.reduce((s, w) => s.plus(w.allocations.reduce((t, a) => t.plus(dec(a.amount.toString())), new D(0))), new D(0));
    return {
      id: j.id,
      href: `/labour/jobs/${j.id}`,
      date: fromDbDate(j.date),
      number: j.number,
      title: j.title,
      customer: j.customer?.name ?? "",
      outlet: j.outlet.name,
      workers: j.workers.length,
      status: LABOUR_JOB_STATUS_LABEL[j.status],
      wages: total.toFixed(2),
      extra: j.extraExpenses.toFixed(2),
      cost: total.plus(dec(j.extraExpenses.toString())).toFixed(2),
      paid: paid.toFixed(2),
      pending: j.status === "COMPLETED" ? total.minus(paid).toFixed(2) : "0.00",
    };
  });
  return {
    columns: [
      { key: "date", label: "Date", type: "date" },
      { key: "number", label: "Job", type: "link" },
      { key: "title", label: "Work" },
      { key: "customer", label: "Customer" },
      { key: "outlet", label: "Outlet" },
      { key: "workers", label: "Workers", type: "count" },
      { key: "status", label: "Status", type: "status" },
      { key: "wages", label: "Wages", type: "money" },
      { key: "extra", label: "Other costs", type: "money" },
      { key: "cost", label: "Job cost", type: "money" },
      { key: "paid", label: "Paid", type: "money" },
      { key: "pending", label: "Pending", type: "money" },
    ],
    rows,
    summary: [
      { label: "Jobs", value: String(rows.length), type: "count" },
      { label: "Job cost", value: sum(rows, "cost"), type: "money" },
      { label: "Pending", value: sum(rows, "pending"), type: "money" },
    ],
  };
}

/** 9. Labour cost per outlet: attendance wages (by the day's outlet) and completed jobs. */
async function outletCost(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const [att, jobRows, outlets] = await Promise.all([
    prisma.labourAttendance.groupBy({ by: ["outletId"], where: { ...scoped(scope), date: range(f) }, _sum: { wageAmount: true } }),
    prisma.$queryRaw<Array<{ outletId: string; amount: Prisma.Decimal }>>`
      SELECT j."outletId", SUM(w."amount") AS amount FROM "LabourJobWorker" w JOIN "LabourJob" j ON j."id" = w."jobId"
      WHERE j."status" = 'COMPLETED' AND j."date" BETWEEN ${toDbDate(f.from)} AND ${toDbDate(f.to)} ${scope ? Prisma.sql`AND j."outletId" = ANY(${scope})` : Prisma.empty}
      GROUP BY j."outletId"`,
    prisma.outlet.findMany({ where: scope ? { id: { in: scope } } : {}, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const rows: Row[] = outlets
    .map((o) => {
      const a = dec(att.find((x) => x.outletId === o.id)?._sum.wageAmount?.toString());
      const j = dec(jobRows.find((x) => x.outletId === o.id)?.amount?.toString());
      return { id: o.id, outlet: o.name, attendance: a.toFixed(2), jobs: j.toFixed(2), total: a.plus(j).toFixed(2) };
    })
    .filter((r) => !dec(r.total).isZero());
  return {
    columns: [
      { key: "outlet", label: "Outlet" },
      { key: "attendance", label: "Regular wages", type: "money" },
      { key: "jobs", label: "Occasional jobs", type: "money" },
      { key: "total", label: "Labour cost", type: "money" },
    ],
    rows,
    summary: [{ label: "Labour cost", value: sum(rows, "total"), type: "money" }],
  };
}

/** 10. Labour cost by customer (jobs linked to a customer). */
async function customerCost(f: Filters, scope: OutletScope): Promise<LabourReport> {
  const list = await prisma.labourJob.findMany({ where: { ...jobWhere(f, scope), customerId: { not: null } }, include: { customer: { select: { id: true, name: true } }, workers: { select: { amount: true } } } });
  const by = new Map<string, Row>();
  for (const j of list) {
    const r = by.get(j.customerId!) ?? { id: j.customerId!, href: `/customers/${j.customerId}`, customer: j.customer!.name, jobs: 0, wages: "0.00", extra: "0.00", cost: "0.00" };
    const wages = j.workers.reduce((s, w) => s.plus(dec(w.amount.toString())), new D(0));
    r.jobs = Number(r.jobs) + 1;
    r.wages = dec(String(r.wages)).plus(wages).toFixed(2);
    r.extra = dec(String(r.extra)).plus(dec(j.extraExpenses.toString())).toFixed(2);
    r.cost = dec(String(r.wages)).plus(dec(String(r.extra))).toFixed(2);
    by.set(j.customerId!, r);
  }
  const rows = [...by.values()].sort((a, b) => dec(String(b.cost)).comparedTo(dec(String(a.cost))));
  return {
    columns: [
      { key: "customer", label: "Customer", type: "link" },
      { key: "jobs", label: "Jobs", type: "count" },
      { key: "wages", label: "Labour", type: "money" },
      { key: "extra", label: "Other costs", type: "money" },
      { key: "cost", label: "Total", type: "money" },
    ],
    rows,
    summary: [{ label: "Labour on customer jobs", value: sum(rows, "cost"), type: "money" }],
  };
}
